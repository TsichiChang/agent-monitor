import { execFile } from 'node:child_process'
import { open, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { fingerprint as identifyProcess } from '../../process.js'
import { profileDirectory } from '../profile.js'
import { identifier, internalAgent, pickText, prefixed, text } from './fields.js'

const runCommand = promisify(execFile)
const VALID_STATUSES = new Set(['busy', 'idle', 'waiting'])
const VALID_BG_STATES = new Set(['working', 'blocked', 'done', 'failed', 'stopped'])
const SCAN_BLIND_SPOTS = ['approval_state', 'subagent_topology', 'transient_retry', 'turn_boundary', 'background_tasks']
const CHILD_BLIND_SPOTS = ['approval_state', 'user_question', 'transient_retry', 'background_tasks']
const TAIL_BYTES = 64 * 1024

function mapObservedState({ status, state, waitingFor }) {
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

function isValidAgentRow(row) {
  if (!row || (row.sessionId != null && !prefixed('claude:', row.sessionId))) return false
  if (row.status != null && !VALID_STATUSES.has(row.status)) return false
  if (row.kind === 'interactive') return Boolean(row.status)
  return row.kind === 'background' && VALID_BG_STATES.has(row.state)
}

function parseTimestamp(value) {
  if (typeof value === 'number' || text(value)) {
    const iso = new Date(value).toJSON()
    if (iso?.length === 24) return iso
  }
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function readHostRegistration(row, configDir, fingerprint) {
  if (!Number.isSafeInteger(row.pid) || row.pid < 1) return {}
  const host = fingerprint(row.pid)
  const entry = await readOptionalJson(join(configDir, 'sessions', `${row.pid}.json`))
  if (!entry) return { host }
  if (entry.pid !== row.pid || entry.sessionId !== row.sessionId) return {}

  // Claude's ps-style procStart is UTC without a timezone marker on macOS.
  if (host && text(entry.procStart) && Date.parse(`${entry.procStart} UTC`) !== Date.parse(host.started_at)) {
    return {}
  }

  const sameStatus = entry.status === row.status && entry.waitingFor === row.waitingFor
  return {
    host,
    version: text(entry.version),
    updatedAt: sameStatus ? entry.statusUpdatedAt : undefined,
  }
}

async function loadTeamTopology(configDir) {
  const teamsDir = join(configDir, 'teams')
  const entries = await readdir(teamsDir, { withFileTypes: true }).catch(() => [])
  const topologyBySession = new Map()

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const config = await readOptionalJson(join(teamsDir, entry.name, 'config.json'))
    const group_id = prefixed('claude:team:', config?.leadSessionId, 128)
    if (!group_id || !Array.isArray(config.members)) continue

    const group = { group_id, link_confidence: 'explicit' }
    topologyBySession.set(config.leadSessionId, { ...group, role: 'lead' })
    for (const member of config.members) {
      if (!text(member?.sessionId)) continue
      const role = member.sessionId === config.leadSessionId ? 'lead' : 'teammate'
      topologyBySession.set(member.sessionId, { ...group, role, member_name: identifier(member.name) })
    }
  }
  return topologyBySession
}

function parseSessionRecords(tail, sessionId) {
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

async function readRecentTranscript(file, sessionId) {
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return []
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length)
    return parseSessionRecords(buffer.toString('utf8', 0, bytesRead), sessionId)
  } catch {
    return []
  } finally {
    await handle.close()
  }
}

function collectPendingAgentCalls(records, since, agentId) {
  const pendingCalls = new Map()
  for (const record of records) {
    if (agentId && record.agentId !== agentId) continue
    if (!Array.isArray(record.message?.content)) continue

    const at = parseTimestamp(record.timestamp) ?? since
    if (at < since) continue

    for (const block of record.message.content) {
      if (record.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Agent' && text(block.id)) {
        pendingCalls.set(block.id, at)
      }
      if (block?.type === 'tool_result' && record.toolUseResult?.status === 'completed') {
        pendingCalls.delete(block.tool_use_id)
      }
    }
  }
  return pendingCalls
}

function findCurrentTurnAgentCalls(records, startedAt) {
  const turnStartIndex = records.findLastIndex(record => record.type === 'user' && record.turnOrigin && !record.toolUseResult)
  const turnStartIso = parseTimestamp(records[turnStartIndex]?.timestamp)
  if (!turnStartIso || Date.parse(turnStartIso) < startedAt) return new Map()
  return collectPendingAgentCalls(records.slice(turnStartIndex), turnStartIso)
}

async function groupSubagentsByParent(folder, files) {
  const children = []
  for (const file of files) {
    const id = /^agent-([\w-]+)\.meta\.json$/.exec(file)?.[1]
    if (!id) continue
    const meta = await readOptionalJson(join(folder, file))
    if (!text(meta?.toolUseId) || internalAgent(meta.agentType)) continue
    children.push({ id, meta })
  }
  return Map.groupBy(children, child => child.meta.parentAgentId ?? null)
}

async function buildChildSnapshot(root, sessionId, folder, { id, meta }, startedAt) {
  const instance_id = prefixed(`${root.instance_id}:`, id)
  if (!instance_id) return

  const parentId = meta.parentAgentId ? `${root.instance_id}:${meta.parentAgentId}` : root.instance_id
  let occurred_at = startedAt
  let state = { primary_state: 'working', lifecycle: 'alive', reason: undefined }

  // Keep a finished child only when its final reply confirms a failure in this call.
  if (meta.finished) {
    const records = await readRecentTranscript(join(folder, `agent-${id}.jsonl`), sessionId)
    const finalReply = records.findLast(record => record.type === 'assistant' && record.agentId === id)
    occurred_at = parseTimestamp(finalReply?.timestamp)
    if (finalReply?.isApiErrorMessage !== true || !occurred_at || occurred_at < startedAt) return
    state = { primary_state: 'error', lifecycle: 'ended', reason: 'api_error' }
  }

  return {
    type: 'state.snapshot',
    instance_id,
    occurred_at,
    payload: {
      ...state,
      confidence: 'inferred',
      process: { ...root.payload.process, shared: true },
      topology: { parent_instance_id: parentId, link_confidence: 'explicit' },
      blind_spots: [...CHILD_BLIND_SPOTS],
    },
  }
}

async function discoverActiveSubagents(parent, row, configDir) {
  const snapshots = [parent]
  if (parent.payload.primary_state !== 'working' || !parent.payload.process) return snapshots
  if (typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || !/^[\w-]+$/.test(row.sessionId)) return snapshots

  const projectDir = join(configDir, 'projects', row.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const subagentsDir = join(projectDir, row.sessionId, 'subagents')
  const files = await readdir(subagentsDir).catch(() => [])
  if (!files.length) return snapshots

  const rootRecords = await readRecentTranscript(join(projectDir, `${row.sessionId}.jsonl`), row.sessionId)
  const lastRecord = rootRecords.at(-1)
  if (lastRecord?.subtype === 'turn_duration' && lastRecord.pendingBackgroundAgentCount === 0) return snapshots

  const rootCalls = findCurrentTurnAgentCalls(rootRecords, row.startedAt)
  if (!rootCalls.size) return snapshots

  // Walk nested subagent transcripts breadth-first starting from the root session's open Agent calls.
  const childrenByParent = await groupSubagentsByParent(subagentsDir, files)
  let activeDirectCount = 0
  const queue = [{ agentId: null, calls: rootCalls }]

  for (const caller of queue) {
    for (const child of childrenByParent.get(caller.agentId) ?? []) {
      const startedAt = caller.calls.get(child.meta.toolUseId)
      if (!startedAt) continue

      const childSnapshot = await buildChildSnapshot(parent, row.sessionId, subagentsDir, child, startedAt)
      if (!childSnapshot) continue
      snapshots.push(childSnapshot)

      if (childSnapshot.payload.lifecycle !== 'alive') continue
      if (caller.agentId === null) activeDirectCount++
      if (!childrenByParent.has(child.id)) continue

      // Nested transcripts have no turnOrigin. The parent's live Agent call sets the boundary.
      const childRecords = await readRecentTranscript(join(subagentsDir, `agent-${child.id}.jsonl`), row.sessionId)
      queue.push({ agentId: child.id, calls: collectPendingAgentCalls(childRecords, startedAt, child.id) })
    }
  }

  if (activeDirectCount &&
      lastRecord?.subtype === 'turn_duration' &&
      lastRecord.pendingBackgroundAgentCount === activeDirectCount) {
    parent.occurred_at = parseTimestamp(lastRecord.timestamp) ?? parent.occurred_at
    parent.payload.primary_state = 'idle'
    parent.payload.reason = 'waiting_subagent'
    parent.payload.confidence = 'inferred'
  }

  return snapshots
}

// --all includes terminal history. Only report exits witnessed across complete scans.
let previousScan

export async function scan({
  command = 'claude',
  signal,
  now = Date.now,
  fingerprint = identifyProcess,
  configDir = profileDirectory('claude'),
} = {}) {
  const startedAt = now()
  let rowsList
  try {
    const { stdout } = await runCommand(command, ['agents', '--json', '--all'], {
      signal,
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    })
    rowsList = JSON.parse(stdout)
  } catch {
    throw new Error('Cannot read claude agents --json --all')
  }
  if (!Array.isArray(rowsList) || !rowsList.every(isValidAgentRow)) {
    throw new Error('Incomplete Claude session list')
  }

  const activeSessions = new Set()
  const visibleRows = new Map()
  const previouslyActive = previousScan?.configDir === configDir ? previousScan.active : new Set()

  for (const row of rowsList) {
    const { sessionId, status, state } = row
    if (!sessionId) continue
    if (status || state === 'working' || state === 'blocked') activeSessions.add(sessionId)
    else if (!previouslyActive.has(sessionId) || activeSessions.has(sessionId)) continue
    visibleRows.set(sessionId, row)
  }

  const teamTopology = await loadTeamTopology(configDir)
  const groups = await Promise.all([...visibleRows.values()].map(async row => {
    const { host, version, updatedAt } = await readHostRegistration(row, configDir, fingerprint)
    const blind_spots = [...SCAN_BLIND_SPOTS]
    if (!host) blind_spots.push('process_liveness')

    const parent = {
      type: 'state.snapshot',
      instance_id: `claude:${row.sessionId}`,
      occurred_at: parseTimestamp(row.statusUpdatedAt) ?? parseTimestamp(updatedAt) ?? parseTimestamp(startedAt),
      payload: {
        lifecycle: activeSessions.has(row.sessionId) ? 'alive' : 'ended',
        confidence: 'authoritative',
        ...mapObservedState(row),
        process: host,
        blind_spots,
        topology: teamTopology.get(row.sessionId),
        metadata: pickText({ cwd: row.cwd, title: row.name, harness_version: version }),
      },
    }
    return discoverActiveSubagents(parent, row, configDir)
  }))

  previousScan = { configDir, active: activeSessions }
  return groups.flat()
}
