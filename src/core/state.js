export const iso = time => new Date(time).toISOString()

export function createInstance({ instance_id, harness }) {
  return {
    sources: new Map(),
    inferred: new Set(),
    view: {
      instance_id, harness, session_id: instance_id,
      turn_generation: 0, pending_blockers: [],
      background_task_count: 0, background_tasks: [],
      confidence: 'authoritative', blind_spots: [],
      participation: 'participant', parent_instance_id: null,
      group_id: null, parent_lost: false, process: null, metadata: {},
    },
  }
}

export function transition(node, time, primary_state, reason, lifecycle = 'alive') {
  const { view } = node
  if (view.primary_state === primary_state && view.reason === reason && view.lifecycle === lifecycle) return false
  if (primary_state !== 'waiting_input') node.questionHints = undefined
  node.since = Math.max(time, node.since ?? -Infinity)
  if (primary_state === 'finished' && reason === 'turn_completed') {
    node.completedAt = node.since
    node.digestedAt = node.since
  }
  Object.assign(view, { primary_state, reason, lifecycle, state_since: iso(node.since) })
  return true
}

function resolve(blockers, { blocker_id, kind, clear_all }) {
  if (clear_all) return []
  let index = blockers.findIndex(b => b.blocker_id === blocker_id)
  if (index < 0 && !blocker_id && kind) index = blockers.findIndex(b => b.kind === kind)
  if (index >= 0) blockers.splice(index, 1)
  return blockers
}

function resume(node) {
  const [pending] = node.view.pending_blockers
  if (pending) return ['waiting_input', pending.kind]
  if (!node.questionHints?.size) return ['working', 'running']
  node.view.confidence = 'inferred'
  node.view.blind_spots = node.questionHints.values().next().value
  return ['waiting_input', 'user_question']
}

function background(view, payload = {}) {
  view.background_tasks = payload.background_tasks ?? []
  view.background_task_count = payload.background_task_count ?? view.background_tasks.length
}

const reasons = {
  idle: ['initialized', 'user_interrupted', 'waiting_subagent', 'waiting_peer'],
  working: ['running', 'retrying', 'compacting', 'waiting_subagent', 'waiting_background', 'classifying'],
  waiting_input: ['permission_approval', 'user_question', 'auth_or_trust', 'awaiting_reply'],
  finished: ['turn_completed'],
  error: ['api_error', 'quota_exhausted', 'runtime_error'],
  stale: ['heartbeat_timeout', 'adapter_disconnected', 'process_lost'],
}

function snapshotTarget(node, payload) {
  const { view } = node
  const { primary_state, lifecycle, reason, pending_blockers } = payload
  background(view, payload)
  if (pending_blockers) {
    node.questionHints = undefined
    const blockers = new Map(pending_blockers.map(b => [b.blocker_id, b]))
    view.pending_blockers = [...blockers.values()]
  }
  if (lifecycle === 'alive' && ['working', 'idle', 'finished'].includes(primary_state)) {
    // Only a complete list replaces named requests.
    if (!pending_blockers) view.pending_blockers = view.pending_blockers.filter(b => b.blocker_id)
    const keepHint = primary_state === 'working' && node.questionHints?.size
    if (view.pending_blockers.length || keepHint) return resume(node)
  }
  const allowed = primary_state === 'finished' && lifecycle === 'ended' ? ['exited', 'cancelled'] : reasons[primary_state]
  if (allowed.includes(reason)) return [primary_state, reason, lifecycle]
  // An interrupted classifier has no pending result to restore.
  const keep = primary_state === view.primary_state && lifecycle === 'alive' && view.lifecycle === 'alive' &&
    view.reason !== 'classifying'
  return [primary_state, keep ? view.reason : 'unknown', lifecycle]
}

// Missing intermediate events are diagnostic only. They never gate the transition.
function ordinary(view, type) {
  const { primary_state: state, reason, lifecycle } = view
  switch (type) {
    case 'instance.started': return !state || state === 'stale' || lifecycle === 'ended'
    case 'turn.started': return ['idle', 'finished', 'error', 'waiting_input', 'stale'].includes(state)
    case 'turn.activity': return ['working', 'waiting_input', 'stale', 'error'].includes(state)
    case 'retry.started':
    case 'subagent_wait.started':
    case 'turn.ended': return state === 'working'
    case 'retry.ended': return reason === 'retrying'
    case 'subagent_wait.ended': return state === 'working' && reason === 'waiting_subagent'
    case 'compact.started':
    case 'background_wait.started':
    case 'idle.entered': return state === 'working' || state === 'idle' || reason === 'turn_completed'
    case 'compact.ended': return reason === 'compacting'
    case 'background_wait.ended': return reason === 'waiting_background'
    case 'hitl.requested': return ['working', 'idle', 'waiting_input', 'error'].includes(state)
    case 'hitl.resolved': return state === 'waiting_input'
    case 'turn.interrupted': return ['working', 'waiting_input', 'error'].includes(state)
    case 'state.snapshot': return true
    default: return Boolean(state)
  }
}

function permitsSnapshot(view, { source_kind, payload }) {
  const strong = ['daemon', 'extension', 'acp'].includes(source_kind)
  if (view.lifecycle === 'ended' && payload.lifecycle === 'alive') {
    return strong && ['working', 'waiting_input'].includes(payload.primary_state)
  }
  if (view.primary_state === 'error' && payload.lifecycle === 'alive' &&
      ['idle', 'finished'].includes(payload.primary_state)) return false
  if (payload.primary_state === 'idle' && ['turn_completed', 'awaiting_reply'].includes(view.reason)) {
    return strong && ['user_interrupted', 'waiting_subagent', 'waiting_peer'].includes(payload.reason)
  }
  return true
}

export function permits(view, frame) {
  const { type, payload } = frame
  if (type === 'state.snapshot') return permitsSnapshot(view, frame)
  if (type === 'turn.started' || type === 'instance.ended') return true
  if (view.lifecycle === 'ended') return type === 'instance.started' || payload.fatal === true
  if (view.primary_state !== 'error') return true
  return [
    'turn.activity', 'turn.interrupted', 'hitl.requested', 'error.occurred',
    'background_wait.started', 'background_wait.ended',
  ].includes(type)
}

function isQuestionHint({ type, source_kind, payload }) {
  return type === 'state.snapshot' && source_kind === 'hook' && payload.confidence === 'inferred' &&
    payload.primary_state === 'waiting_input' && payload.reason === 'user_question' && !payload.pending_blockers
}

function blindSpots(node, { adapter_id, payload }) {
  const defaults = node.sources.get(adapter_id)?.defaults ?? []
  const structural = node.declaration?.adapter_id === adapter_id ? node.declaration.spots : []
  return [...new Set([...defaults, ...structural, ...(payload.blind_spots ?? [])])]
}

function updateTurn(node, { type, payload }, classify) {
  const { view } = node
  if (type === 'turn.started' || type === 'turn.interrupted') node.digestedAt = node.order.time
  if (!ordinary(view, type)) view.diagnostics = { skipped_intermediate: true }
  else if (type !== 'turn.activity' || view.primary_state !== 'waiting_input') delete view.diagnostics
  if (view.primary_state === 'stale' ||
      ['instance.started', 'turn.ended', 'turn.interrupted', 'error.occurred', 'instance.ended'].includes(type)) {
    view.pending_blockers = []
  }
  const recovering = view.primary_state === 'error' && type !== 'error.occurred' &&
    !type.startsWith('background_wait.') && payload.primary_state !== 'error'
  if (recovering || ['instance.started', 'turn.started', 'retry.ended'].includes(type)) {
    delete view.error_message
    delete view.error_code
  }
  if (type === 'turn.started' || classify || node.classification) {
    view.turn_generation++
    node.classification = undefined
  }
  for (const key of ['activity_summary', 'tool_name', 'error_code', 'error_message']) {
    if (key in payload) view[key] = payload[key]
  }
  if (type.startsWith('background_wait.')) background(view, payload)
}

export function reduce(node, frame, classify) {
  const { type, adapter_id, payload } = frame
  const { view } = node
  const spots = blindSpots(node, frame)
  // Each Hook source can retract its own inference. Confirmed blockers take precedence.
  if (isQuestionHint(frame)) {
    node.questionHints ??= new Map()
    node.questionHints.set(adapter_id, spots)
    if (view.primary_state === 'waiting_input' && view.pending_blockers.length) return
  }
  view.confidence = payload.confidence ?? 'authoritative'
  view.blind_spots = spots
  updateTurn(node, frame, classify)

  // Retry, compaction and background updates can arrive during a human wait.
  const canChangeWait = type.startsWith('hitl.') || type.startsWith('turn.') || type === 'state.snapshot'
  if (view.primary_state === 'waiting_input' && view.pending_blockers.length && !canChangeWait) return

  switch (type) {
    case 'state.snapshot':
      return snapshotTarget(node, payload)
    case 'instance.started':
      return ['idle', payload.initial_reason ?? 'initialized']
    case 'turn.started':
      node.questionHints = undefined
      view.pending_blockers = view.pending_blockers.filter(b => b.blocker_id)
      return resume(node)
    case 'turn.activity':
      node.questionHints?.delete(adapter_id)
      if (view.pending_blockers.some(b => b.blocker_id)) return
      view.pending_blockers = []
      if (view.primary_state === 'working' &&
          ['waiting_background', 'waiting_subagent', 'retrying', 'compacting'].includes(view.reason)) return
      return resume(node)
    case 'retry.started':
      return ['working', 'retrying']
    case 'retry.ended':
    case 'subagent_wait.ended':
      return ['working', 'running']
    case 'subagent_wait.started':
      return ['working', 'waiting_subagent']
    case 'compact.started':
      if (view.reason !== 'compacting') {
        node.beforeCompact = ['idle', 'finished'].includes(view.primary_state) ? [view.primary_state, view.reason] : null
      }
      return ['working', 'compacting']
    case 'compact.ended':
      if (view.reason === 'compacting' && node.beforeCompact) return node.beforeCompact
      return ['working', 'running']
    case 'idle.entered':
      return ['idle', payload.reason]
    case 'hitl.requested': {
      const { process, ...blocker } = payload
      const index = view.pending_blockers.findIndex(b => b.blocker_id === blocker.blocker_id)
      if (index < 0) view.pending_blockers.push(blocker)
      else view.pending_blockers[index] = blocker
      return ['waiting_input', payload.kind]
    }
    case 'hitl.resolved':
      view.pending_blockers = resolve(view.pending_blockers, payload)
      return resume(node)
    case 'turn.ended':
      if (classify) return ['working', 'classifying']
      return ['finished', 'turn_completed']
    case 'turn.interrupted':
      return ['idle', 'user_interrupted']
    case 'background_wait.started':
    case 'background_wait.ended':
      if (view.primary_state === 'error') return
      if (type === 'background_wait.ended' && !view.background_task_count) return ['working', 'running']
      return ['working', 'waiting_background']
    case 'error.occurred':
      return ['error', payload.kind, payload.fatal ? 'ended' : 'alive']
    case 'instance.ended':
      background(view)
      return payload.reason === 'crashed'
        ? ['error', 'runtime_error', 'ended'] : ['finished', payload.reason, 'ended']
  }
}
