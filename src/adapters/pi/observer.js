import { randomUUID } from 'node:crypto'
import { matchedCrash, relationship, scopedId, terminalState, text } from './host.js'
import { Prompts } from './prompts.js'

const PROGRESS_COALESCE_MS = 250
const ASSISTANT_STOP_REASONS = new Set(['stop', 'error', 'aborted', 'length', 'toolUse', 'deferred'])
const SHUTDOWN_REASONS = new Set(['new', 'fork', 'resume', 'quit'])
const INFERRED_IDLE = { primary_state: 'idle', reason: 'unknown', confidence: 'inferred' }

function utcTime(value) {
  if (text(value)?.endsWith('Z') && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString()
  }
}

function extractAssistantText(message) {
  if (!Array.isArray(message?.content)) return
  return message.content
    .filter(part => part?.type === 'text' && text(part.text))
    .map(part => part.text)
    .join('\n')
}

function collectBackgroundTasks(tasks) {
  const awaited = new Map()
  for (const task of tasks) {
    if (task?.finite !== true || task.awaited !== true || task.agent === true) continue
    if (!text(task.id)) return
    const id = scopedId('', task.id)
    awaited.set(id, { id, label: text(task.label), started_at: utcTime(task.startedAt) })
  }
  return { background_task_count: awaited.size, background_tasks: [...awaited.values()] }
}

function createTurn() {
  return { id: randomUUID(), tools: new Map(), lastProgressAt: 0 }
}

// Keep the facts needed to reconstruct one pi session on reconnect. The
// monitor owns canonical state, ordering, liveness and turn classification.
export function createPiObserver({
  pid,
  sessionId,
  process: host,
  cwd,
  model,
  title,
  mode,
  hasUI,
  sourceKind = 'extension',
  topology: initialTopology,
}) {
  if (!Number.isSafeInteger(pid) || pid < 1 || !text(sessionId)) return

  // Static session identity
  const instance_id = scopedId(`pi:${pid}:`, sessionId, 256)
  const isDaemon = sourceKind === 'daemon'
  const sourceName = mode === 'terminal' ? 'osc' : (isDaemon ? 'host' : 'ext')
  const source = {
    adapter_id: scopedId(`pi-${sourceName}:${pid}:`, sessionId),
    harness: 'pi',
    source_kind: isDaemon ? 'daemon' : 'extension',
  }
  const hostStartedAt = utcTime(host?.started_at)
  const processInfo = host?.pid === pid && hostStartedAt
    ? { pid, started_at: hostStartedAt, shared: host.shared === true }
    : undefined

  // Mutable display metadata & topology
  const metadata = { cwd: text(cwd), model: text(model?.id), title: text(title) }
  let topology = relationship(initialTopology)
  let metadataChanged = false

  // Mutable runtime state
  const prompts = new Prompts(mode, hasUI)
  const childWaits = new Set()
  let lastOccurredAt
  let turn
  let background
  let compacting = false
  let closed = false
  let restingState = { primary_state: 'idle', reason: 'initialized' }

  function currentBlindSpots() {
    const gaps = []
    if (!prompts.hasHostList) gaps.push('approval_state', 'user_question')
    if (!isDaemon || (mode !== 'json' && mode !== 'rpc')) gaps.push('transient_retry')
    if (!topology?.parent_instance_id && !topology?.group_id) gaps.push('subagent_topology')
    if (!background) gaps.push('background_tasks')
    if (!processInfo || processInfo.shared) gaps.push('process_liveness')
    if (mode === 'terminal') gaps.push('turn_boundary')
    return gaps
  }

  function buildIdentityFields() {
    return {
      process: processInfo && { ...processInfo },
      metadata: { ...metadata },
      topology,
      blind_spots: currentBlindSpots(),
    }
  }

  function createEvent(type, payload) {
    if (type !== 'state.snapshot') lastOccurredAt = new Date().toISOString()
    if (metadataChanged && (type === 'turn.started' || type === 'turn.activity' || type === 'turn.ended')) {
      payload.metadata = { ...metadata }
      metadataChanged = false
    }
    return { type, instance_id, occurred_at: lastOccurredAt, payload }
  }

  function deriveCurrentState() {
    const waitingReason = prompts.firstPending?.kind
    if (waitingReason) return { primary_state: 'waiting_input', reason: waitingReason }
    if (compacting) return { primary_state: 'working', reason: 'compacting' }
    if (childWaits.size) return { primary_state: 'working', reason: 'waiting_subagent' }
    if (background?.background_task_count) return { primary_state: 'working', reason: 'waiting_background' }
    if (turn) return { primary_state: 'working', reason: turn.retrying ? 'retrying' : 'running' }
    return restingState
  }

  function snapshots() {
    if (!lastOccurredAt || closed) return []
    const state = deriveCurrentState()
    const info = buildIdentityFields()
    if (state.confidence === 'inferred' && mode !== 'terminal') {
      info.blind_spots = [...info.blind_spots, 'turn_boundary']
    }
    return [createEvent('state.snapshot', {
      ...info,
      lifecycle: 'alive',
      ...state,
      ...background,
      pending_blockers: prompts.blockers,
      confidence: state.confidence ?? 'authoritative',
    })]
  }

  function recordError(kind, fatal = false) {
    restingState = { primary_state: 'error', reason: kind }
    closed = fatal
    return createEvent('error.occurred', { kind, fatal })
  }

  function settleTurn(aborted) {
    const { id, excerpt, error, waiting, fatal } = turn
    const hasPendingWork = prompts.firstPending || childWaits.size || background?.background_task_count
    if (!aborted && !error && hasPendingWork) {
      turn.pendingCompletion = true
      return []
    }

    turn = undefined
    prompts.clear()
    childWaits.clear()
    if (background) background = collectBackgroundTasks([])

    if (aborted) {
      restingState = { primary_state: 'idle', reason: 'user_interrupted' }
      return [createEvent('turn.interrupted', { turn_id: id })]
    }
    if (error) return [recordError(error, fatal)]
    if (waiting) {
      restingState = { primary_state: 'idle', reason: waiting }
      return [createEvent('idle.entered', { reason: waiting })]
    }

    restingState = { primary_state: 'finished', reason: 'turn_completed' }
    const payload = { turn_id: id }
    if (excerpt) payload.last_assistant_excerpt = excerpt
    else payload.skip_classifier = true
    return [createEvent('turn.ended', payload)]
  }

  function rememberAssistant(result) {
    if (!ASSISTANT_STOP_REASONS.has(result.stopReason)) return
    turn.cancelledRetry = false
    turn.error = result.stopReason === 'error' ? 'api_error' : undefined
    if (result.stopReason === 'aborted' || (mode === 'print' && result.stopReason === 'length')) {
      turn.error = 'unknown'
    }
    turn.excerpt = turn.error ? undefined : extractAssistantText(result)
  }

  function closePrompt(event) {
    const resolved = prompts.close(event)
    if (!resolved) return []
    const messages = [createEvent('hitl.resolved', resolved)]
    if (prompts.firstPending) return messages
    if (!turn) messages.push(...snapshots())
    else if (turn.pendingCompletion) messages.push(...settleTurn(false))
    return messages
  }

  function finishCompaction(event) {
    const messages = compacting ? [createEvent('compact.ended', {})] : []
    compacting = false
    const failed = !event.aborted && (event.type === 'session_compact_failed' || text(event.errorMessage))
    if (turn && failed) turn.error = 'runtime_error'
    if (turn) return messages
    if (failed) messages.push(recordError('runtime_error'))
    else if (messages.length) messages.push(...snapshots())
    return messages
  }

  function observeRetry(event) {
    const attempt = Number.isSafeInteger(event.attempt) && event.attempt > 0 ? event.attempt : undefined
    turn.retrying = event.type === 'auto_retry_start'
    if (turn.retrying) {
      const backoff_ms = Number.isSafeInteger(event.delayMs) && event.delayMs >= 0 ? event.delayMs : undefined
      return [createEvent('retry.started', { attempt, backoff_ms })]
    }

    const succeeded = typeof event.success === 'boolean' ? event.success : undefined
    if (succeeded === false) {
      // pi 1.10 abortRetry() emits this even with agent_settled.aborted=false.
      turn.cancelledRetry = event.finalError === 'Retry cancelled'
      turn.error = 'api_error'
    } else if (succeeded) {
      turn.error = undefined
    }
    return [createEvent('retry.ended', { attempt, succeeded })]
  }

  function observeBackgroundTasks(tasks) {
    const previousCount = background?.background_task_count ?? 0
    const next = collectBackgroundTasks(tasks)
    if (!next) return []
    background = next
    const nextCount = next.background_task_count
    if (!nextCount && !previousCount) return []

    const eventType = nextCount < previousCount ? 'background_wait.ended' : 'background_wait.started'
    const update = createEvent(eventType, next)
    return !nextCount && turn.pendingCompletion ? [update, ...settleTurn(false)] : [update]
  }

  function recordActivity(event) {
    const { type, toolCallId } = event
    if (event.message?.role === 'bashExecution') return []

    let tool_name
    if (type.startsWith('tool_execution_')) {
      if (!text(toolCallId)) return []
      tool_name = text(event.toolName) ?? turn.tools.get(toolCallId)
      if (type === 'tool_execution_start' && tool_name) turn.tools.set(toolCallId, tool_name)
      if (type === 'tool_execution_end') turn.tools.delete(toolCallId)
    }

    // Collapse token and partial-tool streams without scheduling callbacks in pi.
    if (type.endsWith('_update') && Date.now() - turn.lastProgressAt < PROGRESS_COALESCE_MS) return []
    turn.lastProgressAt = Date.now()
    return [createEvent('turn.activity', { turn_id: turn.id, tool_name })]
  }

  function startChildWait({ toolCallId, childInstanceIds }) {
    if (!text(toolCallId) || childWaits.has(toolCallId)) return []
    childWaits.add(toolCallId)
    const ids = Array.isArray(childInstanceIds) ? childInstanceIds : []
    const valid = ids.filter(id => text(id) && Buffer.byteLength(id) <= 256)
    const child_instance_ids = valid.length ? [...new Set(valid)] : undefined
    return [createEvent('subagent_wait.started', { child_instance_ids })]
  }

  function endChildWait(event) {
    // pi may report the end of a wait through the original tool call.
    if (!childWaits.delete(event.toolCallId)) {
      return event.type === 'tool_execution_end' ? recordActivity(event) : []
    }
    turn.tools.delete(event.toolCallId)
    if (childWaits.size) return []
    const ended = createEvent('subagent_wait.ended', {})
    return turn.pendingCompletion ? [ended, ...settleTurn(false)] : [ended]
  }

  function observeRunResult({ outcome, kind, fatal }) {
    if (outcome !== 'completed' && outcome !== 'aborted' && outcome !== 'error') return []
    turn.error = undefined
    if (outcome === 'error') {
      turn.error = kind === 'api_error' || kind === 'runtime_error' || kind === 'quota_exhausted'
        ? kind
        : 'unknown'
    }
    turn.fatal = fatal === true
    return settleTurn(outcome === 'aborted')
  }

  function observeTurnEvent(event) {
    switch (event.type) {
      case 'run_result':
        return observeRunResult(event)
      case 'agent_settled':
        if (typeof event.aborted !== 'boolean') return []
        return settleTurn(event.aborted || turn.cancelledRetry)
      case 'agent_end': {
        // agent_end can be followed by a retry or another queued input.
        if (!Array.isArray(event.messages)) return []
        const lastAssistant = event.messages.findLast(item => item?.role === 'assistant')
        if (lastAssistant) rememberAssistant(lastAssistant)
        return []
      }
      case 'collaboration_wait':
        if (event.reason === 'waiting_peer' || event.reason === 'waiting_subagent') {
          turn.waiting = event.reason
        }
        return []
      case 'background_tasks':
        return Array.isArray(event.tasks) ? observeBackgroundTasks(event.tasks) : []
      case 'subagent_wait_start':
        return startChildWait(event)
      case 'subagent_wait_end':
      case 'tool_execution_end':
        return endChildWait(event)
      case 'auto_retry_start':
      case 'auto_retry_end':
        return observeRetry(event)
      case 'message_end':
      case 'turn_end':
        if (event.message?.role === 'assistant') rememberAssistant(event.message)
        return recordActivity(event)
      case 'turn_start':
      case 'message_start':
      case 'message_update':
      case 'tool_execution_start':
      case 'tool_execution_update':
        return recordActivity(event)
      default:
        return []
    }
  }

  function observeRpcState(state) {
    if (state?.sessionId !== sessionId || typeof state.isStreaming !== 'boolean') return []
    if (text(state.model?.id)) metadata.model = state.model.id
    if (text(state.sessionName)) metadata.title = state.sessionName
    compacting = state.isCompacting === true

    if (state.isStreaming) {
      turn ??= createTurn()
    } else if (!lastOccurredAt || (turn && !turn.pendingCompletion && !prompts.firstPending)) {
      turn = undefined
      restingState = INFERRED_IDLE
    }

    lastOccurredAt = new Date().toISOString()
    return snapshots()
  }

  function observeSessionStart(event) {
    if (lastOccurredAt) return snapshots()
    if (event.reason !== 'reload' && event.isIdle !== false && !event.hasPendingMessages) {
      return [createEvent('instance.started', buildIdentityFields())]
    }

    lastOccurredAt = new Date().toISOString()
    const previousState = event.previous?.payload?.primary_state
    const canRestorePrevious = event.previous?.instance_id === instance_id &&
      (previousState === 'finished' || previousState === 'error' || previousState === 'idle')

    if (event.isIdle === false) {
      turn = createTurn()
    } else if (canRestorePrevious) {
      const { primary_state, reason, confidence } = event.previous.payload
      restingState = { primary_state, reason, confidence }
      lastOccurredAt = utcTime(event.previous.occurred_at) ?? lastOccurredAt
    } else {
      restingState = INFERRED_IDLE
    }
    return snapshots()
  }

  function observeShutdown(event) {
    if (event.type === 'crash_log') {
      if (!isDaemon) return []
      const occurred_at = matchedCrash(event)
      if (!occurred_at) return []
      closed = true
      return [{ type: 'instance.ended', instance_id, occurred_at, payload: { reason: 'crashed' } }]
    }

    if (event.type === 'session_cancelled') {
      closed = true
      return [createEvent('instance.ended', { reason: 'cancelled' })]
    }

    const reason = event.type === 'session_disposed' ? 'quit' : event.reason
    if (!SHUTDOWN_REASONS.has(reason)) return []
    closed = true

    const isOneShot = mode === 'print' || mode === 'json'
    if (reason === 'quit' && isOneShot && restingState.primary_state === 'error' && !turn) {
      lastOccurredAt = new Date().toISOString()
      return [createEvent('state.snapshot', { ...buildIdentityFields(), ...restingState, lifecycle: 'ended' })]
    }
    return [createEvent('instance.ended', { reason: 'exited' })]
  }

  function observe(event) {
    if (closed || !text(event?.type)) return []

    // Terminal OSC mode only translates coarse program_status snapshots.
    if (mode === 'terminal') {
      const state = terminalState(event)
      if (!state) return []
      restingState = state
      lastOccurredAt = new Date().toISOString()
      return snapshots()
    }

    // Bootstrap events that can initialize an observer before session_start.
    if (event.type === 'session' && mode === 'json' && event.id === sessionId && !lastOccurredAt) {
      metadata.cwd = text(event.cwd) ?? metadata.cwd
      return [createEvent('instance.started', buildIdentityFields())]
    }
    if (event.type === 'response' && event.command === 'get_state' && event.success === true) {
      return observeRpcState(event.data)
    }
    if (event.type === 'session_start') return observeSessionStart(event)
    if (!lastOccurredAt) return []

    switch (event.type) {
      case 'topology': {
        const link = relationship(event)
        if (!link) return []
        topology = { ...topology, ...link }
        return [createEvent('topology.linked', link)]
      }
      case 'process_shared':
        if (!processInfo || typeof event.shared !== 'boolean') return []
        processInfo.shared = event.shared
        return snapshots()
      case 'session_info_changed':
        metadata.title = text(event.name) ?? ''
        metadataChanged = true
        return []
      case 'model_select':
        if (!text(event.model?.id)) return []
        metadata.model = event.model.id
        metadataChanged = true
        return []
      case 'pending_ui_requests':
        if (!prompts.replace(event.requests)) return []
        lastOccurredAt = new Date().toISOString()
        if (!prompts.firstPending && turn?.pendingCompletion) return settleTurn(false)
        return snapshots()
      case 'ui_prompt_start':
      case 'human_prompt':
      case 'extension_ui_request': {
        const blocker = prompts.open(event)
        return blocker ? [createEvent('hitl.requested', blocker)] : []
      }
      case 'ui_prompt_end':
      case 'human_prompt_end':
      case 'extension_ui_response':
      case 'extension_ui_closed':
        return closePrompt(event)
      case 'session_before_compact':
      case 'compaction_start':
        if (compacting) return []
        compacting = true
        return [createEvent('compact.started', {})]
      case 'session_compact':
      case 'session_compact_failed':
      case 'compaction_end':
        return finishCompaction(event)
      case 'session_shutdown':
      case 'session_disposed':
      case 'session_cancelled':
      case 'crash_log':
        return observeShutdown(event)
      case 'agent_start':
        if (turn) return [createEvent('turn.activity', { turn_id: turn.id })]
        turn = createTurn()
        return [createEvent('turn.started', { turn_id: turn.id })]
      default:
        return turn ? observeTurnEvent(event) : []
    }
  }

  return { source, observe, snapshots, defaultBlindSpots: currentBlindSpots() }
}
