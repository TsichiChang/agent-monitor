import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fingerprint } from '../../process.js'
import { openReadOnlyDatabase } from '../database.js'
import { profileDirectory } from '../profile.js'
import { instance, internal, threadDetails, timestamp, turnState } from './common.js'

// Use Python's fcntl binding to inspect all writers with read-only kernel queries.
// On Darwin F_GETLK also reports flock(2) conflicts, with pid -1. Linux separates the two.
const lockProbe = `
import fcntl, json, os, struct, sys
owners = {}
if sys.platform == 'linux':
  with open('/proc/locks') as locks:
    for line in locks:
      parts = line.split()
      if parts[1] == 'FLOCK' and parts[3] == 'WRITE':
        major, minor, ino = parts[5].split(':')
        owners[(os.makedev(int(major, 16), int(minor, 16)), int(ino))] = int(parts[4])
elif sys.platform != 'darwin':
  raise OSError('Unsupported Codex lock probe')

active = []
for file in os.scandir(sys.argv[1]):
  if not file.name.endswith('.lock') or file.name.startswith('.') or not file.is_file(follow_symlinks=False):
    continue
  if sys.platform == 'linux':
    stat = file.stat()
    pid = owners.get((stat.st_dev, stat.st_ino))
    if pid is None:
      continue
  else:
    with open(file, 'rb') as f:
      lock = struct.pack('qqihh', 0, 0, 0, fcntl.F_RDLCK, 0)
      _, _, pid, kind, _ = struct.unpack('qqihh', fcntl.fcntl(f, fcntl.F_GETLK, lock))
      if kind != fcntl.F_WRLCK:
        continue
  active.append([file.name[:-5], pid])
print(json.dumps(active))
`

async function activeWriters(home) {
  const locks = join(home, 'thread-writer-locks')
  try {
    const { stdout } = await promisify(execFile)('python3', ['-I', '-S', '-c', lockProbe, locks], { timeout: 5000 })
    return new Map(JSON.parse(stdout))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Codex scan requires python3 on PATH')
    throw new Error('Cannot read Codex writer locks in ' + locks)
  }
}

function parseRecord(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    // A parser diagnostic may quote part of a prompt or a tool response.
    throw new Error('Incomplete Codex history record')
  }
}

function latestTurnQuery(history) {
  const projected = history.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_history_projection_state'
  `).get()
  // Read the projected turn and cursor together so a writer cannot advance one between queries.
  return history.prepare(`
    SELECT turn_id, status, error_json, started_at, completed_at
      ${projected ? ', next_rollout_byte_offset AS cursor' : ''}
    FROM thread_turns
      ${projected ? 'LEFT JOIN thread_history_projection_state USING (thread_id)' : ''}
    WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
  `)
}

function applyRolloutLine(turn, threadId, line) {
  if (!line.trimEnd().endsWith('}')) throw new Error('Incomplete Codex Rollout')
  if (!line.includes('"session_meta"') && !line.includes('"event_msg"')) return turn
  const { type, timestamp: at, payload } = parseRecord(line)
  if (type === 'session_meta') {
    if (payload?.id !== threadId) throw new Error('Mismatched Codex Rollout')
    return turn ?? { status: 'initialized', at }
  }
  if (type !== 'event_msg') return turn
  const event = payload?.type
  if (event === 'task_started' || event === 'turn_started') {
    return { status: 'inProgress', turn_id: payload.turn_id, at, started_at: payload.started_at }
  }
  if (turn?.status === 'inProgress' && turn.turn_id && payload.turn_id && turn.turn_id !== payload.turn_id) {
    return turn
  }
  if (event === 'task_complete' || event === 'turn_complete') {
    return {
      status: payload.error ? 'failed' : 'completed', at, error: payload.error,
      started_at: payload.started_at, completed_at: payload.completed_at,
    }
  }
  if (event === 'turn_aborted') {
    return { status: 'interrupted', at, interrupted: payload.reason === 'interrupted' }
  }
  return turn
}

async function latestTurn(row, query) {
  let turn = row.history_mode !== 'legacy' ? query?.get(row.id) : undefined
  if (turn?.error_json) turn.error = parseRecord(turn.error_json)
  if (!row.rollout_path) return turn
  if (!row.rollout_path.endsWith('.jsonl')) throw new Error('Expected an active Codex Rollout')
  const file = await open(row.rollout_path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Invalid Codex Rollout')
    const { size } = stat
    const start = turn?.cursor > 0 && turn.cursor <= size ? turn.cursor : 0
    if (start === size) return turn
    for await (const line of file.readLines({ start, end: size - 1 })) {
      turn = applyRolloutLine(turn, row.id, line)
    }
  } finally {
    await file.close()
  }
  return turn
}

function diskSnapshot(row, turn, pid, scannedAt, lifecycle = 'alive') {
  const state = turn?.status === 'initialized'
    ? { primary_state: 'idle', reason: 'initialized' } : turnState(turn)
  if (!state) throw new Error('Missing Codex turn history')
  if (turn.interrupted) state.reason = 'user_interrupted'
  const process = fingerprint(pid, true)
  const details = threadDetails(row)
  const blind_spots = ['background_tasks']
  if (details.topology?.participation && !details.topology.parent_instance_id) blind_spots.push('subagent_topology')
  const working = state.primary_state === 'working'
  if (working) blind_spots.push('approval_state', 'user_question', 'transient_retry')
  if (!process && lifecycle === 'alive') blind_spots.push('process_liveness')
  return {
    type: 'state.snapshot', instance_id: instance(row.id),
    occurred_at: timestamp(turn.at ?? turn.completed_at ?? turn.started_at ?? row.updated_at) ?? scannedAt,
    payload: {
      ...state, lifecycle, confidence: working ? 'inferred' : 'authoritative',
      ...details, blind_spots, ...(process && { process })
    }
  }
}

function readThread(query, id) {
  const row = query.get(id)
  if (!row || !instance(id)) throw new Error('Unindexed Codex writer')
  if (row.source?.startsWith('{')) row.source = parseRecord(row.source)
  return internal(row.source, row.threadSource) ? undefined : row
}

async function scanWriters(writers, state, history, scannedAt) {
  const thread = state.prepare(`
    SELECT t.id, t.rollout_path, t.source, t.thread_source AS threadSource, t.cwd, t.model,
      t.cli_version AS cliVersion, t.updated_at, t.history_mode, e.parent_thread_id AS parentThreadId
    FROM threads t LEFT JOIN thread_spawn_edges e ON t.id = e.child_thread_id WHERE t.id = ?
  `)
  const latest = history && latestTurnQuery(history)
  const children = state.prepare(`
    SELECT child_thread_id FROM thread_spawn_edges JOIN threads ON child_thread_id = id
    WHERE parent_thread_id = ? AND status = 'closed' AND updated_at >= ?
  `)
  const messages = []
  for (const [id, pid] of writers) {
    const row = readThread(thread, id)
    if (!row) continue
    let turn
    try {
      turn = await latestTurn(row, latest)
      messages.push(diskSnapshot(row, turn, pid, scannedAt))
    } catch (error) {
      error.unreadableTurn = instance(id)
      throw error
    }
    // A closed edge contributes only errors still relevant to this turn.
    if (!['inProgress', 'failed'].includes(turn.status) || !turn.started_at) continue
    for (const { child_thread_id } of children.all(id, turn.started_at)) {
      if (writers.has(child_thread_id)) continue
      const child = readThread(thread, child_thread_id)
      if (!child) continue
      const failed = latest?.get(child.id)
      if (failed?.status !== 'failed' || !(failed.completed_at > turn.started_at)) continue
      if (failed.error_json) failed.error = parseRecord(failed.error_json)
      messages.push(diskSnapshot(child, failed, undefined, scannedAt, 'ended'))
    }
  }
  return messages
}

export async function scan({ home = profileDirectory('codex') } = {}) {
  const scannedAt = new Date().toISOString()
  const writers = await activeWriters(home)
  const state = openReadOnlyDatabase(join(home, 'state_5.sqlite'))
  let history
  try {
    const path = join(home, 'thread_history_1.sqlite')
    if (existsSync(path)) history = openReadOnlyDatabase(path)
    return await scanWriters(writers, state, history, scannedAt)
  } finally {
    state.close()
    history?.close()
  }
}
