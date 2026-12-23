import { execFile } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openReadOnlyDatabase } from '../database.js'
import { profileDirectory } from '../profile.js'
import { errorKind, instanceId } from './common.js'

const runCommand = promisify(execFile)
const TAIL_BYTES = 64 * 1024
const DEFAULT_DATA_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide']
const SCAN_BLIND_SPOTS = [
  'approval_state',
  'user_question',
  'transient_retry',
  'background_tasks',
  'turn_boundary',
  'process_liveness',
]
const SUMMARY_COLUMNS = `conversation_id, parent_conversation_id, status, not_fully_idle, killed,
  last_modified_time, last_user_input_time, last_user_input_step_index, step_count`

async function listActiveConversationIds(home, executable, signal) {
  let stdout
  try {
    const result = await runCommand(executable, ['conversations', 'list', '--limit', '0'], {
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
      signal,
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    })
    stdout = result.stdout
  } catch {
    throw new Error('Could not list agy conversations')
  }

  if (stdout.trim() === 'No saved conversations found.') return []
  const [summary, header, ...rows] = stdout.trim().split(/\r?\n/).filter(line => line.trim())
  const count = Number(summary?.match(/^Saved conversations: (\d+)\b/)?.[1])
  if (!/^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE$/.test(header) || !(count > 0) || rows.length < count) {
    throw new Error('Incomplete agy conversation listing')
  }

  const activeIds = []
  const seenIds = new Set()
  // Anchor the status before TITLE, which may itself contain the word "active".
  for (const line of rows.slice(0, count)) {
    const match = /^([\w-]+)\s+[\d.]+\s+[A-Z]+\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(active|idle)\b/.exec(line)
    if (!match || seenIds.has(match[1]) || !instanceId(match[1])) {
      throw new Error('Invalid agy conversation row')
    }
    seenIds.add(match[1])
    if (match[2] === 'active') activeIds.push(match[1])
  }
  return activeIds
}

// Earlier RUNNING rows never get overwritten when a background command finishes.
function readLatestTurnStep(root, row) {
  const file = join(root, 'brain', row.conversation_id, '.system_generated', 'logs', 'transcript.jsonl')
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat?.size) return

  const bytes = Buffer.alloc(Math.min(stat.size, TAIL_BYTES))
  const offset = stat.size - bytes.length
  const fd = openSync(file, 'r')
  try {
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) {
      throw new Error('Incomplete agy transcript')
    }
  } finally {
    closeSync(fd)
  }

  const tail = bytes.toString().trimEnd()
  const lineStart = tail.lastIndexOf('\n') + 1
  if (!tail || (offset && !lineStart)) return

  let step
  try {
    step = JSON.parse(tail.slice(lineStart))
  } catch {
    throw new Error('Invalid agy transcript step')
  }
  if (!Number.isSafeInteger(step?.step_index) || typeof step.type !== 'string') {
    throw new Error('Missing agy transcript step fields')
  }

  // agy writes whole seconds to JSONL and fractional seconds to SQLite.
  const turnStartMs = Math.floor(Date.parse(row.last_user_input_time) / 1000) * 1000
  const matchesActiveTurn = step.step_index === row.step_count - 1 &&
    step.step_index > row.last_user_input_step_index &&
    Date.parse(step.created_at) >= turnStartMs
  return matchesActiveTurn ? step : undefined
}

function buildConversationSnapshot(root, row, fallbackTime) {
  let modifiedMs = Date.parse(row.last_modified_time)
  const payload = {
    lifecycle: 'alive',
    confidence: 'inferred',
    blind_spots: [...SCAN_BLIND_SPOTS],
  }

  const parent = instanceId(row.parent_conversation_id)
  if (parent) {
    payload.topology = {
      parent_instance_id: parent,
      link_confidence: 'explicit',
      participation: 'participant',
    }
  }

  if (row.killed === 1) {
    payload.primary_state = 'finished'
    payload.reason = 'cancelled'
    payload.lifecycle = 'ended'
    payload.confidence = 'authoritative'
  } else if (row.status === 'CASCADE_RUN_STATUS_RUNNING') {
    payload.primary_state = 'working'
    payload.reason = 'running'
  } else if (row.status === 'CASCADE_RUN_STATUS_IDLE') {
    payload.primary_state = 'idle'
    payload.reason = 'unknown'

    const step = readLatestTurnStep(root, row)
    if (step && !Number.isFinite(modifiedMs)) modifiedMs = Date.parse(step.created_at)
    if (step?.type === 'ERROR_MESSAGE' && step.status === 'ERROR') {
      payload.primary_state = 'error'
      payload.reason = errorKind(step.error ?? step.content)
    } else if (!row.not_fully_idle &&
        step?.type === 'PLANNER_RESPONSE' &&
        step.status === 'DONE' &&
        !step.tool_calls?.length) {
      payload.primary_state = 'finished'
      payload.reason = 'turn_completed'
    }
  } else {
    throw new Error('Unknown agy conversation status')
  }

  return {
    type: 'state.snapshot',
    instance_id: instanceId(row.conversation_id),
    occurred_at: Number.isFinite(modifiedMs) ? new Date(modifiedMs).toISOString() : fallbackTime,
    payload,
  }
}

function queryDescendants(root, parentId) {
  const path = join(root, 'conversation_summaries.db')
  if (!existsSync(path)) return []
  const db = openReadOnlyDatabase(path)
  try {
    return db.prepare(`
      WITH RECURSIVE family(id) AS (
        SELECT ?
        UNION
        SELECT conversation_id FROM conversation_summaries JOIN family ON parent_conversation_id = family.id
      )
      SELECT ${SUMMARY_COLUMNS} FROM family JOIN conversation_summaries ON conversation_id = family.id
      WHERE conversation_id != ?
    `).all(parentId, parentId)
  } finally {
    db.close()
  }
}

function readChangedChildren(root, parentId, baselineRows) {
  const observedAt = new Date().toISOString()
  const children = []
  for (const row of queryDescendants(root, parentId)) {
    const id = row.conversation_id
    if (!/^[\w-]+$/.test(id) || !instanceId(id) || !instanceId(row.parent_conversation_id)) continue
    if (baselineRows.get(id) === JSON.stringify(row)) continue
    baselineRows.delete(id)

    // A status change need not advance the timestamp of the last recorded step.
    const snapshot = buildConversationSnapshot(root, row, observedAt)
    snapshot.occurred_at = observedAt
    children.push(snapshot)
  }
  return children
}

// A new agy child can run with a zero last_modified_time until its first reply.
// Compare rows at prompt start so old siblings, including abandoned RUNNING rows, stay out.
export function createChildIndex(
  root = process.env.AGENT_MONITOR_AGY_DATA_DIR ||
    join(profileDirectory('agy'), '.gemini', 'antigravity-cli'),
) {
  const families = new Map()

  function begin(parentId) {
    const active = families.get(parentId)
    if (active) {
      active.open = true
      return
    }
    try {
      const baseline = new Map(
        queryDescendants(root, parentId).map(row => [row.conversation_id, JSON.stringify(row)])
      )
      families.set(parentId, { baseline, open: true })
    } catch {
      // Without a baseline we can still observe native ACP updates.
    }
  }

  function finish(parentId) {
    const family = families.get(parentId)
    if (family) family.open = false
  }

  function read() {
    const snapshots = []
    for (const [parentId, family] of families) {
      try {
        const children = readChangedChildren(root, parentId, family.baseline)
        snapshots.push(...children)
        const hasRunningChild = children.some(child => child.payload.primary_state === 'working')
        if (!family.open && !hasRunningChild) families.delete(parentId)
      } catch {
        // agy may be committing a WAL or transcript. Retry on the next poll.
      }
    }
    return snapshots
  }

  return { begin, finish, read }
}

// The host can establish liveness independently of the CLI listing. Both
// paths use the same native turn evidence and never read titles or previews.
export function readConversationSnapshots(root, ids, scannedAt, onIncomplete) {
  const db = openReadOnlyDatabase(join(root, 'conversation_summaries.db'))
  const found = new Map()
  try {
    const query = db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM conversation_summaries WHERE conversation_id = ?`)
    for (const id of ids) {
      const row = query.get(id)
      if (!row) continue
      try {
        found.set(id, buildConversationSnapshot(root, row, scannedAt))
      } catch (error) {
        if (!onIncomplete) throw error
        onIncomplete(instanceId(id))
      }
    }
  } finally {
    db.close()
  }
  return found
}

export async function scanActive({ home = profileDirectory('agy'), executable = 'agy', dataDirs, signal } = {}) {
  const scannedAt = new Date().toISOString()
  const activeIds = await listActiveConversationIds(home, executable, signal)
  if (!activeIds.length) return []

  const roots = dataDirs ?? DEFAULT_DATA_DIRS.map(name => join(home, '.gemini', name))
  const found = new Map()

  for (const root of new Set(roots)) {
    const path = join(root, 'conversation_summaries.db')
    if (!dataDirs && !existsSync(path)) continue

    for (const [id, snapshot] of readConversationSnapshots(root, activeIds, scannedAt)) {
      if (found.has(id)) throw new Error('Ambiguous agy conversation index')
      found.set(id, snapshot)
    }
  }

  if (found.size !== activeIds.length) throw new Error('Incomplete agy conversation index')
  return activeIds.map(id => found.get(id))
}
