import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { fingerprintAsync } from '../../process.js'
import { openReadOnlyDatabase } from '../database.js'
import { profileDirectory } from '../shared.js'
import { instance, internal, threadDetails, timestamp, turnState } from './common.js'

const runCommand = promisify(execFile)
const DARWIN_LSOF_CANDIDATES = ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof']
const DARWIN_FHASLOCK = 0x4000

export function parseLsofWriters(stdout, realLocksDir, validLockFiles) {
  const active = new Map()
  let currentPid = 0
  let currentAccess = ''
  let currentLock = ''
  let currentFlags = null

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const tag = rawLine[0]
    const value = rawLine.slice(1)
    switch (tag) {
      case 'p':
        currentPid = Number.parseInt(value, 10)
        currentAccess = ''
        currentLock = ''
        currentFlags = null
        break
      case 'f':
        currentAccess = ''
        currentLock = ''
        currentFlags = null
        break
      case 'a':
        currentAccess = value
        break
      case 'l':
        currentLock = value
        break
      case 'G': {
        const parsed = Number.parseInt(value.split(';')[0], 16)
        currentFlags = Number.isFinite(parsed) ? parsed : null
        break
      }
      case 'n': {
        if (!Number.isSafeInteger(currentPid) || currentPid < 1) break
        const hasWriteLock = /^[WwXx]$/.test(currentLock)
        const hasAdvisoryLock = currentFlags === null || (currentFlags & DARWIN_FHASLOCK) !== 0
        const hasWriteAccess = currentAccess === 'w' || currentAccess === 'u'
        if (!hasWriteLock && !(hasWriteAccess && hasAdvisoryLock)) break
        if (dirname(value) !== realLocksDir) break
        const name = basename(value)
        if (!validLockFiles.has(name)) break
        const threadId = name.slice(0, -5)
        if (!active.has(threadId)) active.set(threadId, currentPid)
        break
      }
    }
  }
  return active
}

async function listDarwinWritersWithLsof(realLocksDir, validLockFiles, signal) {
  const pathEnv = [process.env.PATH, '/usr/sbin', '/usr/bin', '/bin'].filter(Boolean).join(':')
  let lastError
  for (const lsofBin of DARWIN_LSOF_CANDIDATES) {
    if (lsofBin.startsWith('/') && !existsSync(lsofBin)) continue
    try {
      const { stdout } = await runCommand(
        lsofBin,
        ['-w', '-F', 'pafnlG', '+d', realLocksDir],
        {
          env: { ...process.env, PATH: pathEnv, LC_ALL: 'C' },
          signal,
          timeout: 5000,
          maxBuffer: 8 * 1024 * 1024,
        },
      )
      return parseLsofWriters(stdout, realLocksDir, validLockFiles)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        lastError = error
        continue
      }
      // Darwin `lsof` exits with status 1 when unowned processes or closed files exist while still emitting matches on stdout.
      if (error?.code === 1 && !error.killed && typeof error.stdout === 'string') {
        return parseLsofWriters(error.stdout, realLocksDir, validLockFiles)
      }
      throw error
    }
  }
  throw lastError ?? new Error('Codex scan requires lsof on Darwin')
}

export function parseLinuxProcLocks(rawLocks) {
  const owners = new Map()
  for (const line of rawLocks.split(/\r?\n/)) {
    if (!line) continue
    const parts = line.trim().split(/\s+/)
    if (parts[1] !== 'FLOCK' || parts[3] !== 'WRITE' || !parts[4] || !parts[5]) continue
    const [majorHex, minorHex, inoDec] = parts[5].split(':')
    const major = Number.parseInt(majorHex, 16)
    const minor = Number.parseInt(minorHex, 16)
    const pid = Number.parseInt(parts[4], 10)
    if (!Number.isSafeInteger(major) || major < 0 || !Number.isSafeInteger(minor) || minor < 0 || !/^\d+$/.test(inoDec ?? '') || !(pid > 0)) {
      continue
    }
    const majorBig = BigInt(major)
    const minorBig = BigInt(minor)
    const dev = ((majorBig & 0xfffn) << 8n)
      | ((majorBig & 0xfffff000n) << 32n)
      | (minorBig & 0xffn)
      | ((minorBig & 0xffffff00n) << 12n)
    owners.set(`${dev}:${BigInt(inoDec)}`, pid)
  }
  return owners
}

async function listLinuxWritersFromProcLocks(realLocksDir, validLockFiles) {
  const owners = parseLinuxProcLocks(await readFile('/proc/locks', 'utf8'))
  const active = new Map()
  for (const name of validLockFiles) {
    const info = await stat(join(realLocksDir, name), { bigint: true })
    const pid = owners.get(`${info.dev}:${info.ino}`)
    if (pid !== undefined) active.set(name.slice(0, -5), pid)
  }
  return active
}

async function listActiveWriters(home, signal) {
  const locksDir = join(home, 'thread-writer-locks')
  try {
    const realLocksDir = await realpath(locksDir)
    const entries = await readdir(realLocksDir, { withFileTypes: true })
    const validLockFiles = new Set()
    for (const entry of entries) {
      if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.lock')) {
        validLockFiles.add(entry.name)
      }
    }
    if (validLockFiles.size === 0) return new Map()
    if (process.platform === 'darwin') {
      return await listDarwinWritersWithLsof(realLocksDir, validLockFiles, signal)
    }
    if (process.platform === 'linux') {
      return await listLinuxWritersFromProcLocks(realLocksDir, validLockFiles)
    }
    throw new Error(`Unsupported Codex lock probe platform: ${process.platform}`)
  } catch {
    throw new Error(`Cannot read Codex writer locks in ${locksDir}`)
  }
}

function parseJsonRecord(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    // A parser diagnostic may quote part of a prompt or a tool response.
    throw new Error('Incomplete Codex history record')
  }
}

function prepareLatestTurnQuery(historyDb) {
  const hasProjectionTable = historyDb.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_history_projection_state'
  `).get()

  // Read the projected turn and cursor together so a writer cannot advance one between queries.
  return historyDb.prepare(`
    SELECT turn_id, status, error_json, started_at, completed_at
      ${hasProjectionTable ? ', next_rollout_byte_offset AS cursor' : ''}
    FROM thread_turns
      ${hasProjectionTable ? 'LEFT JOIN thread_history_projection_state USING (thread_id)' : ''}
    WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
  `)
}

function applyRolloutLine(turn, threadId, line) {
  if (!line.trimEnd().endsWith('}')) throw new Error('Incomplete Codex Rollout')
  if (!line.includes('"session_meta"') && !line.includes('"event_msg"')) return turn

  const { type, timestamp: at, payload } = parseJsonRecord(line)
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
      status: payload.error ? 'failed' : 'completed',
      at,
      error: payload.error,
      started_at: payload.started_at,
      completed_at: payload.completed_at,
    }
  }
  if (event === 'turn_aborted') {
    return { status: 'interrupted', at, interrupted: payload.reason === 'interrupted' }
  }
  return turn
}

async function readLatestTurn(row, latestTurnQuery) {
  let turn = row.history_mode !== 'legacy' ? latestTurnQuery?.get(row.id) : undefined
  if (turn?.error_json) turn.error = parseJsonRecord(turn.error_json)
  if (!row.rollout_path) return turn
  if (!row.rollout_path.endsWith('.jsonl')) throw new Error('Expected an active Codex Rollout')

  const file = await open(row.rollout_path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Invalid Codex Rollout')

    const { size } = stat
    const startOffset = turn?.cursor > 0 && turn.cursor <= size ? turn.cursor : 0
    if (startOffset === size) return turn

    for await (const line of file.readLines({ start: startOffset, end: size - 1 })) {
      turn = applyRolloutLine(turn, row.id, line)
    }
  } finally {
    await file.close()
  }
  return turn
}

function buildDiskSnapshot(row, turn, processInfo, scannedAt, lifecycle = 'alive') {
  const state = turn?.status === 'initialized'
    ? { primary_state: 'idle', reason: 'initialized' }
    : turnState(turn)
  if (!state) throw new Error('Missing Codex turn history')
  if (turn.interrupted) state.reason = 'user_interrupted'

  const details = threadDetails(row)
  const blind_spots = ['background_tasks']
  if (details.topology?.participation && !details.topology.parent_instance_id) {
    blind_spots.push('subagent_topology')
  }

  const isWorking = state.primary_state === 'working'
  if (isWorking) blind_spots.push('approval_state', 'user_question', 'transient_retry')
  if (!processInfo && lifecycle === 'alive') blind_spots.push('process_liveness')

  return {
    type: 'state.snapshot',
    instance_id: instance(row.id),
    occurred_at: timestamp(turn.at ?? turn.completed_at ?? turn.started_at ?? row.updated_at) ?? scannedAt,
    payload: {
      ...state,
      lifecycle,
      confidence: isWorking ? 'inferred' : 'authoritative',
      ...details,
      blind_spots,
      ...(processInfo && { process: processInfo }),
    },
  }
}

function readThreadRow(threadQuery, threadId) {
  const row = threadQuery.get(threadId)
  if (!row || !instance(threadId)) throw new Error('Unindexed Codex writer')
  if (row.source?.startsWith('{')) row.source = parseJsonRecord(row.source)
  return internal(row.source, row.threadSource) ? undefined : row
}

function degradeSnapshot(previous) {
  if (!previous || previous.payload?.lifecycle !== 'alive') return
  if (previous.payload.blind_spots?.includes('turn_boundary')) return
  const blind_spots = [...new Set([...(previous.payload.blind_spots ?? []), 'turn_boundary'])]
  return {
    ...previous,
    payload: { ...previous.payload, confidence: 'inferred', blind_spots },
  }
}

async function scanWriters(writers, stateDb, historyDb, scannedAt, previousSnapshots) {
  const threadQuery = stateDb.prepare(`
    SELECT t.id, t.rollout_path, t.source, t.thread_source AS threadSource, t.cwd, t.model,
      t.cli_version AS cliVersion, t.updated_at, t.history_mode, e.parent_thread_id AS parentThreadId
    FROM threads t LEFT JOIN thread_spawn_edges e ON t.id = e.child_thread_id WHERE t.id = ?
  `)
  const closedChildrenQuery = stateDb.prepare(`
    SELECT child_thread_id FROM thread_spawn_edges JOIN threads ON child_thread_id = id
    WHERE parent_thread_id = ? AND status = 'closed' AND updated_at >= ?
  `)
  const latestTurnQuery = historyDb && prepareLatestTurnQuery(historyDb)
  const previousById = new Map((previousSnapshots ?? []).map(snapshot => [snapshot.instance_id, snapshot]))

  const snapshots = []
  let hasIncomplete = false
  let firstFailure
  for (const [threadId, pid] of writers) {
    let turn
    try {
      const row = readThreadRow(threadQuery, threadId)
      if (!row) continue
      turn = await readLatestTurn(row, latestTurnQuery)
      const processInfo = await fingerprintAsync(pid, true)
      snapshots.push(buildDiskSnapshot(row, turn, processInfo, scannedAt))
    } catch (error) {
      // A process may hold locks for transient threads that never enter the
      // index, or a rollout may be mid-write. Keep readable writers and
      // degrade a previously live unreadable turn once until recovery.
      hasIncomplete = true
      firstFailure ??= error
      const degraded = degradeSnapshot(previousById.get(instance(threadId)))
      if (degraded) snapshots.push(degraded)
      continue
    }

    // A closed child contributes only errors that occurred during the parent's current turn.
    if ((turn.status !== 'inProgress' && turn.status !== 'failed') || !turn.started_at) continue
    for (const { child_thread_id } of closedChildrenQuery.all(threadId, turn.started_at)) {
      if (writers.has(child_thread_id)) continue
      const child = readThreadRow(threadQuery, child_thread_id)
      if (!child) continue

      const failedTurn = latestTurnQuery?.get(child.id)
      if (failedTurn?.status !== 'failed' || !(failedTurn.completed_at > turn.started_at)) continue
      if (failedTurn.error_json) failedTurn.error = parseJsonRecord(failedTurn.error_json)
      snapshots.push(buildDiskSnapshot(child, failedTurn, undefined, scannedAt, 'ended'))
    }
  }
  // A completely unreadable scan must never look like a successful empty one.
  if (firstFailure && !snapshots.length) throw firstFailure
  return { snapshots, scope: hasIncomplete ? 'partial' : 'full' }
}

export async function scan({ home = profileDirectory('codex'), signal, previousSnapshots, listWriters = listActiveWriters } = {}) {
  const scannedAt = new Date().toISOString()
  const writers = await listWriters(home, signal)
  const statePath = join(home, 'state_5.sqlite')
  if (writers.size === 0 && existsSync(statePath)) return { snapshots: [], scope: 'full' }
  const stateDb = openReadOnlyDatabase(statePath)
  let historyDb
  try {
    const historyPath = join(home, 'thread_history_1.sqlite')
    if (existsSync(historyPath)) historyDb = openReadOnlyDatabase(historyPath)
    return await scanWriters(writers, stateDb, historyDb, scannedAt, previousSnapshots)
  } finally {
    stateDb.close()
    historyDb?.close()
  }
}
