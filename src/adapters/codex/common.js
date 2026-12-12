export function text(value, max = Infinity) {
  return typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= max
    ? value : undefined
}

export function instance(id) {
  if (text(id, 250)) return 'codex:' + id
}

export function internal(source, threadSource) {
  const sub = source?.subAgent ?? source?.subagent
  return threadSource === 'guardian_review' ||
    ['guardian', 'review', 'compact', 'memory_consolidation'].includes(sub?.other ?? sub)
}

export function turnFields(id) {
  return text(id, 128) ? { turn_id: id } : {}
}

export function metadata(input) {
  const data = {}
  if (text(input.cwd)) data.cwd = input.cwd
  if (text(input.model)) data.model = input.model
  if (text(input.cliVersion)) data.harness_version = input.cliVersion
  return Object.keys(data).length ? { metadata: data } : {}
}

export function childTopology(id, parent, session, role) {
  const topology = { participation: 'participant' }
  if (instance(parent) && id !== parent) {
    topology.parent_instance_id = instance(parent)
    topology.link_confidence = 'explicit'
  } else if (instance(session) && id !== session) {
    topology.session_hint = instance(session)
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
  } else if (instance(thread.forkedFromId)) {
    details.topology = { forked_from: instance(thread.forkedFromId) }
  }
  return details
}

export function timestamp(time) {
  if (typeof time !== 'number' && typeof time !== 'string') return
  const ms = typeof time === 'number' ? time * 1000 : Date.parse(time)
  if (Number.isFinite(ms) && ms >= 0 && ms < 253402300800000) return new Date(ms).toISOString()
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
  if (['usageLimitExceeded', 'sessionBudgetExceeded', 'apiKeySpendLimitExceeded',
    'projectSpendLimitExceeded', 'organizationSpendLimitExceeded'].includes(name)) {
    kind = 'quota_exhausted'
  } else if (['rateLimitExceeded', 'contextWindowExceeded', 'serverOverloaded', 'modelNotFound',
    'httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected',
    'responseTooManyFailedAttempts', 'internalServerError', 'unauthorized', 'badRequest'].includes(name)) {
    kind = 'api_error'
  } else if (['sandboxError', 'threadRollbackFailed'].includes(name)) {
    kind = 'runtime_error'
  }
  return kind === 'unknown' ? { kind } : { kind, error_code: name }
}
