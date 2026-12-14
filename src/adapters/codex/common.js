import { pickText, prefixed, text } from '../text.js'

export { text }

const INTERNAL_SUBAGENTS = new Set(['guardian', 'review', 'compact', 'memory_consolidation'])
const QUOTA_ERRORS = new Set([
  'usageLimitExceeded', 'sessionBudgetExceeded', 'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded', 'organizationSpendLimitExceeded',
])
const API_ERRORS = new Set([
  'rateLimitExceeded', 'contextWindowExceeded', 'serverOverloaded', 'modelNotFound',
  'httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected',
  'responseTooManyFailedAttempts', 'internalServerError', 'unauthorized', 'badRequest',
])
const RUNTIME_ERRORS = new Set(['sandboxError', 'threadRollbackFailed'])
const MAX_ISO_MS = 253402300800000

export function instance(id) {
  return prefixed('codex:', id)
}

export function internal(source, threadSource) {
  const sub = source?.subAgent ?? source?.subagent
  return threadSource === 'guardian_review' || INTERNAL_SUBAGENTS.has(sub?.other ?? sub)
}

export function turnFields(id) {
  return text(id, 128) ? { turn_id: id } : {}
}

export function metadata(input) {
  const data = pickText({ cwd: input.cwd, model: input.model, harness_version: input.cliVersion })
  return Object.keys(data).length ? { metadata: data } : {}
}

export function childTopology(id, parent, session, role) {
  const topology = { participation: 'participant' }
  const parentId = id !== parent ? instance(parent) : undefined
  const sessionId = id !== session ? instance(session) : undefined
  if (parentId) {
    topology.parent_instance_id = parentId
    topology.link_confidence = 'explicit'
  } else if (sessionId) {
    topology.session_hint = sessionId
  }
  if (text(role, 64)) topology.role = role
  return topology
}

export function threadDetails(thread) {
  const details = metadata(thread)
  const spawn = (thread.source?.subAgent ?? thread.source?.subagent)?.thread_spawn
  const parent = thread.parentThreadId ?? spawn?.parent_thread_id
  if (parent || spawn || thread.threadSource === 'subagent') {
    details.topology = childTopology(thread.id, parent, thread.sessionId, thread.agentRole ?? spawn?.agent_role)
  } else {
    const forkedFrom = instance(thread.forkedFromId)
    if (forkedFrom) details.topology = { forked_from: forkedFrom }
  }
  return details
}

export function timestamp(time) {
  if (typeof time !== 'number' && typeof time !== 'string') return
  const ms = typeof time === 'number' ? time * 1000 : Date.parse(time)
  if (Number.isFinite(ms) && ms >= 0 && ms < MAX_ISO_MS) return new Date(ms).toISOString()
}

export function turnState(turn) {
  switch (turn?.status) {
    case 'inProgress': return { primary_state: 'working' }
    case 'completed': return { primary_state: 'finished', reason: 'turn_completed' }
    case 'interrupted': return { primary_state: 'idle', reason: 'unknown' }
    case 'failed': {
      const { kind, ...code } = failure(turn.error)
      return { primary_state: 'error', reason: kind, ...code }
    }
  }
}

export function failure(error) {
  const info = error?.codexErrorInfo ?? error?.codex_error_info
  const code = typeof info === 'object' && info ? Object.keys(info)[0] : info
  const name = text(code, 128)?.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
  let kind = 'unknown'
  if (QUOTA_ERRORS.has(name)) kind = 'quota_exhausted'
  else if (API_ERRORS.has(name)) kind = 'api_error'
  else if (RUNTIME_ERRORS.has(name)) kind = 'runtime_error'
  return kind === 'unknown' ? { kind } : { kind, error_code: name }
}
