import { execFile } from 'node:child_process'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { profileDirectory } from '../profile.js'
import { errorKind, instanceId } from './common.js'

const run = promisify(execFile)

async function activeConversations(home, executable) {
  let stdout
  try {
    const result = await run(executable, ['conversations', 'list', '--limit', '0'], {
      env: { ...process.env, HOME: home, NO_COLOR: '1' }, timeout: 5000, maxBuffer: 8 * 1024 * 1024,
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
  const active = []
  const seen = new Set()
  // Anchor the status before TITLE, which may itself contain the word "active".
  for (const line of rows.slice(0, count)) {
    const row = /^([\w-]+)\s+[\d.]+\s+[A-Z]+\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(active|idle)\b/.exec(line)
    if (!row || seen.has(row[1]) || !instanceId(row[1])) throw new Error('Invalid agy conversation row')
    seen.add(row[1])
    if (row[2] === 'active') active.push(row[1])
  }
  return active
}

// Earlier RUNNING rows never get overwritten when a background command finishes.
function lastStep(root, row) {
  const file = join(root, 'brain', row.conversation_id, '.system_generated', 'logs', 'transcript.jsonl')
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat?.size) return
  const bytes = Buffer.alloc(Math.min(stat.size, 64 * 1024))
  const offset = stat.size - bytes.length
  const fd = openSync(file, 'r')
  try {
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw new Error('Incomplete agy transcript')
  } finally {
    closeSync(fd)
  }
  const tail = bytes.toString().trimEnd()
  const start = tail.lastIndexOf('\n') + 1
  if (!tail || (offset && !start)) return
  let step
  try {
    step = JSON.parse(tail.slice(start))
  } catch {
    throw new Error('Invalid agy transcript step')
  }
  if (!Number.isSafeInteger(step?.step_index) || typeof step.type !== 'string') {
    throw new Error('Missing agy transcript step fields')
  }
  // agy writes whole seconds to JSONL and fractional seconds to SQLite.
  const turnStart = Math.floor(Date.parse(row.last_user_input_time) / 1000) * 1000
  if (step.step_index === row.step_count - 1 && step.step_index > row.last_user_input_step_index &&
      Date.parse(step.created_at) >= turnStart) return step
}

function snapshot(root, row, started) {
  let modified = Date.parse(row.last_modified_time)
  const payload = {
    lifecycle: 'alive', confidence: 'inferred',
    blind_spots: [
      'approval_state', 'user_question', 'transient_retry', 'background_tasks',
      'turn_boundary', 'process_liveness',
    ],
  }
  const parent = instanceId(row.parent_conversation_id)
  if (parent) {
    payload.topology = { parent_instance_id: parent, link_confidence: 'explicit', participation: 'participant' }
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
    const step = lastStep(root, row)
    if (step && !Number.isFinite(modified)) modified = Date.parse(step.created_at)
    if (step?.type === 'ERROR_MESSAGE' && step.status === 'ERROR') {
      payload.primary_state = 'error'
      payload.reason = errorKind(step.error ?? step.content)
    } else if (!row.not_fully_idle && step?.type === 'PLANNER_RESPONSE' && step.status === 'DONE' &&
        !step.tool_calls?.length) {
      payload.primary_state = 'finished'
      payload.reason = 'turn_completed'
    }
  } else {
    throw new Error('Unknown agy conversation status')
  }
  return {
    type: 'state.snapshot', instance_id: instanceId(row.conversation_id), payload,
    occurred_at: Number.isFinite(modified) ? new Date(modified).toISOString() : started,
  }
}

export async function scanActive({ home = profileDirectory('agy'), executable = 'agy', dataDirs } = {}) {
  const started = new Date().toISOString()
  const ids = await activeConversations(home, executable)
  if (!ids.length) return []
  const roots = dataDirs ?? ['antigravity-cli', 'antigravity', 'antigravity-ide']
    .map(name => join(home, '.gemini', name))
  const found = new Map()
  for (const root of new Set(roots)) {
    const path = join(root, 'conversation_summaries.db')
    if (!dataDirs && !statSync(path, { throwIfNoEntry: false })) continue
    // Normal read-only mode includes uncheckpointed WAL updates.
    const db = new DatabaseSync(path, { readOnly: true, timeout: 500 })
    try {
      const query = db.prepare(`
        SELECT conversation_id, parent_conversation_id, status, not_fully_idle, killed, last_modified_time,
               last_user_input_time, last_user_input_step_index, step_count
        FROM conversation_summaries WHERE conversation_id = ?
      `)
      for (const id of ids) {
        const row = query.get(id)
        if (!row) continue
        if (found.has(id)) throw new Error('Ambiguous agy conversation index')
        found.set(id, snapshot(root, row, started))
      }
    } finally {
      db.close()
    }
  }
  if (found.size !== ids.length) throw new Error('Incomplete agy conversation index')
  return ids.map(id => found.get(id))
}
