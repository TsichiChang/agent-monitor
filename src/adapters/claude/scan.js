import { execFile } from 'node:child_process'
import { open, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { fingerprint as identifyProcess } from '../../process.js'
import { profileDirectory } from '../profile.js'
import { identifier, internalAgent, text } from './fields.js'

function observedState({ status, state, waitingFor }) {
  if (status === 'waiting' || state === 'blocked') {
    let reason = 'unknown'
    if (waitingFor === 'permission prompt' || waitingFor === 'sandbox request') reason = 'permission_approval'
    if (waitingFor === 'input needed') reason = 'user_question'
    return { primary_state: 'waiting_input', reason }
  }
  if (state === 'failed') return { primary_state: 'error' }
  if (state === 'done') return { primary_state: 'finished', reason: status ? 'turn_completed' : 'exited' }
  if (state === 'stopped') return { primary_state: 'finished' }
  if (status === 'idle') return { primary_state: 'idle' }
  return { primary_state: 'working', confidence: status === 'busy' ? 'authoritative' : 'inferred' }
}

function validRow(row) {
  if (!row || (row.sessionId != null && !identifier(row.sessionId, 249))) return false
  if (row.status != null && !['busy', 'idle', 'waiting'].includes(row.status)) return false
  if (row.kind === 'interactive') return !!row.status
  return row.kind === 'background' && ['working', 'blocked', 'done', 'failed', 'stopped'].includes(row.state)
}

function timestamp(value) {
  if (typeof value === 'number' || text(value)) {
    const iso = new Date(value).toJSON()
    if (iso?.length === 24) return iso
  }
}

async function optionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function registration(row, configDir, fingerprint) {
  if (!Number.isSafeInteger(row.pid) || row.pid < 1) return {}
  const host = fingerprint(row.pid)
  const entry = await optionalJson(join(configDir, 'sessions', row.pid + '.json'))
  if (!entry) return { host }
  if (entry.pid !== row.pid || entry.sessionId !== row.sessionId) return {}
  // Claude's ps-style procStart is UTC without a timezone marker on macOS.
  if (host && text(entry.procStart) && Date.parse(entry.procStart + ' UTC') !== Date.parse(host.started_at)) return {}
  const sameStatus = entry.status === row.status && entry.waitingFor === row.waitingFor
  return { host, version: text(entry.version), updated: sameStatus ? entry.statusUpdatedAt : undefined }
}

async function teamMembers(configDir) {
  const base = join(configDir, 'teams')
  const teams = await readdir(base, { withFileTypes: true }).catch(() => [])
  const members = new Map()
  for (const team of teams) {
    if (!team.isDirectory()) continue
    const config = await optionalJson(join(base, team.name, 'config.json'))
    if (!identifier(config?.leadSessionId, 116) || !Array.isArray(config.members)) continue
    const group = { group_id: 'claude:team:' + config.leadSessionId, link_confidence: 'explicit' }
    members.set(config.leadSessionId, { ...group, role: 'lead' })
    for (const member of config.members) {
      if (!text(member?.sessionId)) continue
      const role = member.sessionId === config.leadSessionId ? 'lead' : 'teammate'
      members.set(member.sessionId, { ...group, role, member_name: identifier(member.name) })
    }
  }
  return members
}

function sessionRecords(tail, sessionId) {
  const records = []
  for (const line of tail.split('\n')) {
    try {
      const entry = JSON.parse(line)
      if (entry?.sessionId === sessionId) records.push(entry)
    } catch {
      // The tail can start or end partway through a record.
      continue
    }
  }
  return records
}

async function recentRecords(file, sessionId) {
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return []
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length)
    return sessionRecords(buffer.toString('utf8', 0, bytesRead), sessionId)
  } catch {
    return []
  } finally {
    await handle.close()
  }
}

function currentCalls(records, startedAt) {
  const calls = new Map()
  const start = records.findLastIndex(r => r.type === 'user' && r.turnOrigin && !r.toolUseResult)
  const turn = timestamp(records[start]?.timestamp)
  if (!turn || Date.parse(turn) < startedAt) return calls
  for (const record of records.slice(start)) {
    if (!Array.isArray(record.message?.content)) continue
    for (const block of record.message.content) {
      if (record.type === 'assistant' && block?.type === 'tool_use' &&
          block.name === 'Agent' && text(block.id)) {
        calls.set(block.id, timestamp(record.timestamp) ?? turn)
      }
      if (block?.type === 'tool_result' && record.toolUseResult?.status === 'completed') {
        calls.delete(block.tool_use_id)
      }
    }
  }
  return calls
}

async function childSnapshot(parent, sessionId, folder, file, calls) {
  const id = /^agent-([\w-]+)\.meta\.json$/.exec(file)?.[1]
  if (!id) return
  const instance_id = parent.instance_id + ':' + id
  if (Buffer.byteLength(instance_id) > 256) return
  const meta = await optionalJson(join(folder, file))
  const started = calls.get(meta?.toolUseId)
  if (!started || internalAgent(meta.agentType)) return

  let occurred_at = started
  let state = { primary_state: 'working', lifecycle: 'alive', reason: undefined }
  // Keep a finished child only when its final reply confirms a failure in this call.
  if (meta.finished) {
    const records = await recentRecords(join(folder, 'agent-' + id + '.jsonl'), sessionId)
    const reply = records.findLast(r => r.type === 'assistant' && r.agentId === id)
    occurred_at = timestamp(reply?.timestamp)
    if (reply?.isApiErrorMessage !== true || !occurred_at || occurred_at < started) return
    state = { primary_state: 'error', lifecycle: 'ended', reason: 'api_error' }
  }
  return {
    type: 'state.snapshot', instance_id, occurred_at,
    payload: {
      ...state, confidence: 'inferred',
      process: { ...parent.payload.process, shared: true },
      topology: { parent_instance_id: parent.instance_id, link_confidence: 'explicit' },
      blind_spots: ['approval_state', 'user_question', 'transient_retry', 'background_tasks'],
    },
  }
}

async function withChildren(parent, row, configDir) {
  const snapshots = [parent]
  if (parent.payload.primary_state !== 'working' || !parent.payload.process) return snapshots
  if (typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || !/^[\w-]+$/.test(row.sessionId)) return snapshots
  const project = join(configDir, 'projects', row.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const folder = join(project, row.sessionId, 'subagents')
  const files = await readdir(folder).catch(() => [])
  if (!files.length) return snapshots
  const records = await recentRecords(join(project, row.sessionId + '.jsonl'), row.sessionId)
  const last = records.at(-1)
  if (last?.subtype === 'turn_duration' && last.pendingBackgroundAgentCount === 0) return snapshots
  const calls = currentCalls(records, row.startedAt)
  if (!calls.size) return snapshots
  let active = 0
  for (const file of files) {
    const child = await childSnapshot(parent, row.sessionId, folder, file, calls)
    if (!child) continue
    snapshots.push(child)
    if (child.payload.lifecycle === 'alive') active++
  }
  if (active && last.subtype === 'turn_duration' && last.pendingBackgroundAgentCount === active) {
    parent.occurred_at = timestamp(last.timestamp) ?? parent.occurred_at
    parent.payload.primary_state = 'idle'
    parent.payload.reason = 'waiting_subagent'
    parent.payload.confidence = 'inferred'
  }
  return snapshots
}

// --all includes terminal history. Only report exits witnessed across complete scans.
let previous

export async function scan({
  command = 'claude', now = Date.now, fingerprint = identifyProcess,
  configDir = profileDirectory('claude'),
} = {}) {
  const started = now()
  let result
  try {
    const { stdout } = await promisify(execFile)(command, ['agents', '--json', '--all'], {
      timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    })
    result = JSON.parse(stdout)
  } catch {
    throw new Error('Cannot read claude agents --json --all')
  }
  if (!Array.isArray(result) || !result.every(validRow)) {
    throw new Error('Incomplete Claude session list')
  }
  const active = new Set()
  const rows = new Map()
  const lastActive = previous?.configDir === configDir ? previous.active : new Set()
  for (const row of result) {
    const { sessionId, status, state } = row
    if (!sessionId) continue
    if (status || state === 'working' || state === 'blocked') active.add(sessionId)
    else if (!lastActive.has(sessionId) || active.has(sessionId)) continue
    rows.set(sessionId, row)
  }
  const members = await teamMembers(configDir)
  const snapshots = await Promise.all([...rows.values()].map(async row => {
    const { host, version, updated } = await registration(row, configDir, fingerprint)
    const blind_spots = ['approval_state', 'subagent_topology', 'transient_retry', 'turn_boundary', 'background_tasks']
    if (!host) blind_spots.push('process_liveness')
    const parent = {
      type: 'state.snapshot', instance_id: 'claude:' + row.sessionId,
      occurred_at: timestamp(row.statusUpdatedAt) ?? timestamp(updated) ?? timestamp(started),
      payload: {
        lifecycle: active.has(row.sessionId) ? 'alive' : 'ended',
        confidence: 'authoritative', ...observedState(row),
        process: host, blind_spots, topology: members.get(row.sessionId),
        metadata: { cwd: text(row.cwd), title: text(row.name), harness_version: version },
      },
    }
    return withChildren(parent, row, configDir)
  }))
  previous = { configDir, active }
  return snapshots.flat()
}
