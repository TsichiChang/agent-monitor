export const toIso = time => new Date(time).toISOString()

export function sameProcess(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.started_at === b.started_at)
}

const REASONS = {
  idle: new Set(['initialized', 'user_interrupted', 'waiting_subagent', 'waiting_peer']),
  working: new Set(['running', 'retrying', 'compacting', 'waiting_subagent', 'waiting_background', 'classifying']),
  waiting_input: new Set(['permission_approval', 'user_question', 'auth_or_trust', 'awaiting_reply']),
  finished: new Set(['turn_completed']),
  error: new Set(['api_error', 'quota_exhausted', 'runtime_error']),
  stale: new Set(['heartbeat_timeout', 'adapter_disconnected', 'process_lost']),
}

const STRONG_SOURCES = new Set(['daemon', 'extension', 'acp'])
const ACTIVE_SUBSTATES = new Set(['waiting_background', 'waiting_subagent', 'retrying', 'compacting'])
const ERROR_PERMITTED_EVENTS = new Set([
  'turn.activity',
  'turn.interrupted',
  'hitl.requested',
  'error.occurred',
  'background_wait.started',
  'background_wait.ended',
])
const BLOCKER_CLEARING_EVENTS = new Set([
  'instance.started',
  'turn.ended',
  'turn.interrupted',
  'error.occurred',
  'instance.ended',
])
const PAYLOAD_VIEW_FIELDS = ['activity_summary', 'tool_name', 'error_code', 'error_message']

function resolveBlocker(blockers, { blocker_id, kind, clear_all }) {
  if (clear_all) return []
  let index = blockers.findIndex(blocker => blocker.blocker_id === blocker_id)
  if (index < 0 && !blocker_id && kind) {
    index = blockers.findIndex(blocker => blocker.kind === kind)
  }
  if (index >= 0) blockers.splice(index, 1)
  return blockers
}

function setBackgroundTasks(view, payload = {}) {
  view.background_tasks = payload.background_tasks ?? []
  view.background_task_count = payload.background_task_count ?? view.background_tasks.length
}

// Missing intermediate events are diagnostic only. They never gate the transition.
function isExpectedTransition(view, type) {
  const { primary_state: state, reason, lifecycle } = view
  switch (type) {
    case 'instance.started':
      return !state || state === 'stale' || lifecycle === 'ended'
    case 'turn.started':
      return state === 'idle' || state === 'finished' || state === 'error' ||
        state === 'waiting_input' || state === 'stale'
    case 'turn.activity':
      return state === 'working' || state === 'waiting_input' || state === 'stale' || state === 'error'
    case 'retry.started':
    case 'subagent_wait.started':
    case 'turn.ended':
      return state === 'working'
    case 'retry.ended':
      return reason === 'retrying'
    case 'subagent_wait.ended':
      return state === 'working' && reason === 'waiting_subagent'
    case 'compact.started':
    case 'background_wait.started':
    case 'idle.entered':
      return state === 'working' || state === 'idle' || reason === 'turn_completed'
    case 'compact.ended':
      return reason === 'compacting'
    case 'background_wait.ended':
      return reason === 'waiting_background'
    case 'hitl.requested':
      return state === 'working' || state === 'idle' || state === 'waiting_input' || state === 'error'
    case 'hitl.resolved':
      return state === 'waiting_input'
    case 'turn.interrupted':
      return state === 'working' || state === 'waiting_input' || state === 'error'
    case 'state.snapshot':
      return true
    default:
      return Boolean(state)
  }
}

function canApplySnapshot(view, { source_kind, payload }) {
  const isStrongSource = STRONG_SOURCES.has(source_kind)
  if (view.lifecycle === 'ended' && payload.lifecycle === 'alive') {
    return isStrongSource && (payload.primary_state === 'working' || payload.primary_state === 'waiting_input')
  }
  if (view.primary_state === 'error' && payload.lifecycle === 'alive' &&
      (payload.primary_state === 'idle' || payload.primary_state === 'finished')) {
    return false
  }
  if (payload.primary_state === 'idle' && (view.reason === 'turn_completed' || view.reason === 'awaiting_reply')) {
    return isStrongSource && (
      payload.reason === 'user_interrupted' ||
      payload.reason === 'waiting_subagent' ||
      payload.reason === 'waiting_peer'
    )
  }
  return true
}

function isQuestionHint({ type, source_kind, payload }) {
  return type === 'state.snapshot' &&
    source_kind === 'hook' &&
    payload.confidence === 'inferred' &&
    payload.primary_state === 'waiting_input' &&
    payload.reason === 'user_question' &&
    !payload.pending_blockers
}

export class InstanceRecord {
  #questionHints
  #beforeCompact
  #inferredMetadata = new Set()
  #inferredProcess = false
  #since
  #completedAt
  #digestedAt
  #lastSeen
  #changedAt

  constructor({ instance_id, harness }) {
    this.view = {
      instance_id,
      harness,
      turn_generation: 0,
      pending_blockers: [],
      background_task_count: 0,
      background_tasks: [],
      confidence: 'authoritative',
      blind_spots: [],
      process: null,
      metadata: {},
    }
  }

  get id() {
    return this.view.instance_id
  }

  get since() {
    return this.#since
  }

  get completedAt() {
    return this.#completedAt
  }

  get digestedAt() {
    return this.#digestedAt
  }

  get lastSeen() {
    return this.#lastSeen
  }

  get changedAt() {
    return this.#changedAt
  }

  get hasState() {
    return Boolean(this.view.primary_state)
  }

  get isActive() {
    return this.view.lifecycle === 'alive' && this.view.primary_state !== 'stale'
  }

  get isStale() {
    return this.view.primary_state === 'stale'
  }

  markSeen(now) {
    this.#lastSeen = now
    this.view.last_seen_at = toIso(now)
  }

  recordChange(now) {
    this.#changedAt = now
  }

  appendBlindSpots(spots) {
    if (!spots.length) return
    this.view.blind_spots = [...new Set([...this.view.blind_spots, ...spots])]
  }

  clearProcess() {
    this.view.process = null
    this.#inferredProcess = false
  }

  mergeMetadata(payload, { isBackfill = false, ignoreProcess = false } = {}) {
    const isInferred = payload.confidence === 'inferred'

    for (const [key, value] of Object.entries(payload.metadata ?? {})) {
      const upgradesInferred = !isInferred && this.#inferredMetadata.has(key)
      if (isBackfill && this.view.metadata[key] != null && !upgradesInferred) continue
      this.view.metadata[key] = value
      if (isInferred) this.#inferredMetadata.add(key)
      else this.#inferredMetadata.delete(key)
    }

    const { process } = payload
    if (!process || ignoreProcess) return false

    const previous = this.view.process
    const upgradesInferred = !isInferred && this.#inferredProcess
    if (isBackfill && previous != null && !upgradesInferred) return false

    this.view.process = process
    this.#inferredProcess = isInferred
    return !sameProcess(previous, process) || previous.shared !== process.shared
  }

  canApply(frame) {
    const { type, payload } = frame
    const { view } = this
    if (type === 'state.snapshot') return canApplySnapshot(view, frame)
    if (type === 'turn.started' || type === 'instance.ended') return true
    if (view.lifecycle === 'ended') return type === 'instance.started' || payload.fatal === true
    if (view.primary_state !== 'error') return true
    return ERROR_PERMITTED_EVENTS.has(type)
  }

  transition(time, primary_state, reason, lifecycle = 'alive') {
    const { view } = this
    if (view.primary_state === primary_state && view.reason === reason && view.lifecycle === lifecycle) {
      return false
    }
    if (primary_state !== 'waiting_input') this.#questionHints = undefined

    this.#since = Math.max(time, this.#since ?? -Infinity)
    if (primary_state === 'finished' && reason === 'turn_completed') {
      this.#completedAt = this.#since
      this.#digestedAt = this.#since
    }

    Object.assign(view, { primary_state, reason, lifecycle, state_since: toIso(this.#since) })
    return true
  }

  reduce(frame, { orderTime, sourceBlindSpots = [], shouldClassify = false, isClassifying = false } = {}) {
    const { type, adapter_id, payload } = frame
    const { view } = this
    const blindSpots = [...new Set([...sourceBlindSpots, ...(payload.blind_spots ?? [])])]

    // Each Hook source can retract its own inference. Confirmed blockers take precedence.
    if (isQuestionHint(frame)) {
      this.#questionHints ??= new Map()
      this.#questionHints.set(adapter_id, blindSpots)
      if (view.primary_state === 'waiting_input' && view.pending_blockers.length) {
        return { target: undefined, cancelClassification: false }
      }
    }

    view.confidence = payload.confidence ?? 'authoritative'
    view.blind_spots = blindSpots
    const cancelClassification = this.#syncTurnFields(frame, {
      orderTime,
      shouldClassify,
      isClassifying,
    })

    // Retry, compaction and background updates can arrive during a human wait.
    const canChangeWait = type.startsWith('hitl.') || type.startsWith('turn.') || type === 'state.snapshot'
    if (view.primary_state === 'waiting_input' && view.pending_blockers.length && !canChangeWait) {
      return { target: undefined, cancelClassification }
    }

    return { target: this.#reduceTarget(frame, shouldClassify), cancelClassification }
  }

  #resumeAfterBlocker() {
    const [nextBlocker] = this.view.pending_blockers
    if (nextBlocker) return ['waiting_input', nextBlocker.kind]

    if (!this.#questionHints?.size) return ['working', 'running']
    this.view.confidence = 'inferred'
    this.view.blind_spots = this.#questionHints.values().next().value
    return ['waiting_input', 'user_question']
  }

  #reduceSnapshot(payload) {
    const { view } = this
    const { primary_state, lifecycle, reason, pending_blockers } = payload
    setBackgroundTasks(view, payload)

    if (pending_blockers) {
      this.#questionHints = undefined
      const byId = new Map(pending_blockers.map(blocker => [blocker.blocker_id, blocker]))
      view.pending_blockers = [...byId.values()]
    }

    const isAliveResumable = lifecycle === 'alive' &&
      (primary_state === 'working' || primary_state === 'idle' || primary_state === 'finished')
    if (isAliveResumable) {
      // Only a complete list replaces named requests.
      if (!pending_blockers) {
        view.pending_blockers = view.pending_blockers.filter(blocker => blocker.blocker_id)
      }
      const keepQuestionHint = primary_state === 'working' && this.#questionHints?.size
      if (view.pending_blockers.length || keepQuestionHint) return this.#resumeAfterBlocker()
    }

    const validReason = primary_state === 'finished' && lifecycle === 'ended'
      ? (reason === 'exited' || reason === 'cancelled')
      : REASONS[primary_state].has(reason)
    if (validReason) return [primary_state, reason, lifecycle]

    // An interrupted classifier has no pending result to restore.
    const keepExistingReason = primary_state === view.primary_state &&
      lifecycle === 'alive' &&
      view.lifecycle === 'alive' &&
      view.reason !== 'classifying'
    return [primary_state, keepExistingReason ? view.reason : 'unknown', lifecycle]
  }

  #syncTurnFields({ type, payload }, { orderTime, shouldClassify, isClassifying }) {
    const { view } = this
    if (type === 'turn.started' || type === 'turn.interrupted') this.#digestedAt = orderTime

    if (!isExpectedTransition(view, type)) view.diagnostics = { skipped_intermediate: true }
    else if (type !== 'turn.activity' || view.primary_state !== 'waiting_input') delete view.diagnostics

    if (view.primary_state === 'stale' || BLOCKER_CLEARING_EVENTS.has(type)) {
      view.pending_blockers = []
    }

    const isRecoveringFromError = view.primary_state === 'error' &&
      type !== 'error.occurred' &&
      !type.startsWith('background_wait.') &&
      payload.primary_state !== 'error'
    if (isRecoveringFromError || type === 'instance.started' || type === 'turn.started' || type === 'retry.ended') {
      delete view.error_message
      delete view.error_code
    }

    if (type === 'turn.started' || shouldClassify || isClassifying) {
      view.turn_generation++
    }

    for (const key of PAYLOAD_VIEW_FIELDS) {
      if (key in payload) view[key] = payload[key]
    }
    if (type.startsWith('background_wait.')) setBackgroundTasks(view, payload)

    return isClassifying
  }

  #reduceTarget({ type, adapter_id, payload }, shouldClassify) {
    const { view } = this
    switch (type) {
      case 'state.snapshot':
        return this.#reduceSnapshot(payload)
      case 'instance.started':
        return ['idle', payload.initial_reason ?? 'initialized']
      case 'turn.started':
        this.#questionHints = undefined
        view.pending_blockers = view.pending_blockers.filter(blocker => blocker.blocker_id)
        return this.#resumeAfterBlocker()
      case 'turn.activity':
        this.#questionHints?.delete(adapter_id)
        if (view.pending_blockers.some(blocker => blocker.blocker_id)) return
        view.pending_blockers = []
        if (view.primary_state === 'working' && ACTIVE_SUBSTATES.has(view.reason)) return
        return this.#resumeAfterBlocker()
      case 'retry.started':
        return ['working', 'retrying']
      case 'retry.ended':
      case 'subagent_wait.ended':
        return ['working', 'running']
      case 'subagent_wait.started':
        return ['working', 'waiting_subagent']
      case 'compact.started':
        if (view.reason !== 'compacting') {
          this.#beforeCompact = view.primary_state === 'idle' || view.primary_state === 'finished'
            ? [view.primary_state, view.reason]
            : null
        }
        return ['working', 'compacting']
      case 'compact.ended':
        if (view.reason === 'compacting' && this.#beforeCompact) return this.#beforeCompact
        return ['working', 'running']
      case 'idle.entered':
        return ['idle', payload.reason]
      case 'hitl.requested': {
        // Omit process fingerprint from stored blocker entries.
        const { process: _process, ...blocker } = payload
        const index = view.pending_blockers.findIndex(item => item.blocker_id === blocker.blocker_id)
        if (index < 0) view.pending_blockers.push(blocker)
        else view.pending_blockers[index] = blocker
        return ['waiting_input', payload.kind]
      }
      case 'hitl.resolved':
        view.pending_blockers = resolveBlocker(view.pending_blockers, payload)
        return this.#resumeAfterBlocker()
      case 'turn.ended':
        return shouldClassify ? ['working', 'classifying'] : ['finished', 'turn_completed']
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
        setBackgroundTasks(view)
        return payload.reason === 'crashed'
          ? ['error', 'runtime_error', 'ended']
          : ['finished', payload.reason, 'ended']
    }
  }
}
