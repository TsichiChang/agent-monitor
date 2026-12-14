import { randomUUID } from 'node:crypto'
import { matchedCrash, relationship, scopedId, terminalState, text } from './host.js'
import { Prompts } from './prompts.js'

function utcTime(value) {
  if (text(value)?.endsWith('Z') && Number.isFinite(Date.parse(value))) return new Date(value).toISOString()
}

function reply(message) {
  if (!Array.isArray(message?.content)) return
  return message.content.filter(part => part?.type === 'text' && text(part.text))
    .map(part => part.text).join('\n')
}

function backgroundTasks(tasks) {
  const awaited = new Map()
  for (const task of tasks) {
    if (task?.finite !== true || task.awaited !== true || task.agent === true) continue
    if (!text(task.id)) return
    const id = scopedId('', task.id)
    awaited.set(id, { id, label: text(task.label), started_at: utcTime(task.startedAt) })
  }
  return { background_task_count: awaited.size, background_tasks: [...awaited.values()] }
}

function newTurn() {
  return { id: randomUUID(), tools: new Map() }
}

const inferredIdle = { primary_state: 'idle', reason: 'unknown', confidence: 'inferred' }

// Keep the facts needed to reconstruct one pi session on reconnect. The
// monitor owns canonical state, ordering, liveness and turn classification.
export function createPiObserver({
  pid, sessionId, process: host, cwd, model, title, mode, hasUI, sourceKind = 'extension', topology: initial,
}) {
  if (!Number.isSafeInteger(pid) || pid < 1 || !text(sessionId)) return
  const instance_id = scopedId(`pi:${pid}:`, sessionId, 256)
  const daemon = sourceKind === 'daemon'
  let sourceName = daemon ? 'host' : 'ext'
  if (mode === 'terminal') sourceName = 'osc'
  const source = {
    adapter_id: scopedId(`pi-${sourceName}:${pid}:`, sessionId),
    harness: 'pi', source_kind: daemon ? 'daemon' : 'extension',
  }
  const metadata = { cwd: text(cwd), model: text(model?.id), title: text(title) }
  let topology = relationship(initial)
  let metadataChanged = false
  const started_at = utcTime(host?.started_at)
  const process = host?.pid === pid && started_at ? { pid, started_at, shared: host.shared === true } : undefined
  let updated
  let turn
  const childWaits = new Set()
  let background
  let closed = false
  let compacting = false
  let resting = { primary_state: 'idle', reason: 'initialized' }
  const prompts = new Prompts(mode, hasUI)

  function blindSpots() {
    const gaps = []
    if (!prompts.hasHostList) gaps.push('approval_state', 'user_question')
    if (!daemon || !['json', 'rpc'].includes(mode)) gaps.push('transient_retry')
    if (!topology?.parent_instance_id && !topology?.group_id) gaps.push('subagent_topology')
    if (!background) gaps.push('background_tasks')
    if (!process || process.shared) gaps.push('process_liveness')
    if (mode === 'terminal') gaps.push('turn_boundary')
    return gaps
  }

  function identity() {
    return { process: process && { ...process }, metadata: { ...metadata }, topology, blind_spots: blindSpots() }
  }

  function message(type, payload) {
    if (type !== 'state.snapshot') updated = new Date().toISOString()
    if (metadataChanged && ['turn.started', 'turn.activity', 'turn.ended'].includes(type)) {
      payload.metadata = { ...metadata }
      metadataChanged = false
    }
    return { type, instance_id, occurred_at: updated, payload }
  }

  function current() {
    const reason = prompts.firstPending?.kind
    if (reason) return { primary_state: 'waiting_input', reason }
    if (compacting) return { primary_state: 'working', reason: 'compacting' }
    if (childWaits.size) return { primary_state: 'working', reason: 'waiting_subagent' }
    if (background?.background_task_count) return { primary_state: 'working', reason: 'waiting_background' }
    if (turn) return { primary_state: 'working', reason: turn.retrying ? 'retrying' : 'running' }
    return resting
  }

  function snapshots() {
    if (!updated || closed) return []
    const state = current()
    const info = identity()
    if (state.confidence === 'inferred' && mode !== 'terminal') info.blind_spots = [...info.blind_spots, 'turn_boundary']
    return [message('state.snapshot', {
      ...info, lifecycle: 'alive', ...state, ...background,
      pending_blockers: prompts.blockers,
      confidence: state.confidence ?? 'authoritative',
    })]
  }

  function closePrompt(event) {
    const resolved = prompts.close(event)
    if (!resolved) return []
    const messages = [message('hitl.resolved', resolved)]
    if (prompts.firstPending) return messages
    if (!turn) messages.push(...snapshots())
    else if (turn.pendingCompletion) messages.push(...settle(false))
    return messages
  }

  function rememberAssistant(result) {
    if (!['stop', 'error', 'aborted', 'length', 'toolUse', 'deferred'].includes(result.stopReason)) return
    turn.cancelledRetry = false
    turn.error = result.stopReason === 'error' ? 'api_error' : undefined
    if (result.stopReason === 'aborted' || (mode === 'print' && result.stopReason === 'length')) turn.error = 'unknown'
    turn.excerpt = turn.error ? undefined : reply(result)
  }

  function failure(kind, fatal = false) {
    resting = { primary_state: 'error', reason: kind }
    closed = fatal
    return message('error.occurred', { kind, fatal })
  }

  function settle(aborted) {
    const { id, excerpt, error, waiting, fatal } = turn
    const waitingForWork = prompts.firstPending || childWaits.size || background?.background_task_count
    if (!aborted && !error && waitingForWork) {
      turn.pendingCompletion = true
      return []
    }
    turn = undefined
    prompts.clear()
    childWaits.clear()
    if (background) background = backgroundTasks([])
    if (aborted) {
      resting = { primary_state: 'idle', reason: 'user_interrupted' }
      return [message('turn.interrupted', { turn_id: id })]
    }
    if (error) return [failure(error, fatal)]
    if (waiting) {
      resting = { primary_state: 'idle', reason: waiting }
      return [message('idle.entered', { reason: waiting })]
    }
    resting = { primary_state: 'finished', reason: 'turn_completed' }
    const payload = { turn_id: id }
    if (excerpt) payload.last_assistant_excerpt = excerpt
    else payload.skip_classifier = true
    return [message('turn.ended', payload)]
  }

  function finishCompaction(event) {
    const messages = compacting ? [message('compact.ended', {})] : []
    compacting = false
    const failed = !event.aborted && (event.type === 'session_compact_failed' || text(event.errorMessage))
    if (turn && failed) turn.error = 'runtime_error'
    if (turn) return messages
    if (failed) messages.push(failure('runtime_error'))
    else if (messages.length) messages.push(...snapshots())
    return messages
  }

  function retry(event) {
    const attempt = Number.isSafeInteger(event.attempt) && event.attempt > 0 ? event.attempt : undefined
    turn.retrying = event.type === 'auto_retry_start'
    if (turn.retrying) {
      const backoff_ms = Number.isSafeInteger(event.delayMs) && event.delayMs >= 0 ? event.delayMs : undefined
      return [message('retry.started', { attempt, backoff_ms })]
    }
    const succeeded = typeof event.success === 'boolean' ? event.success : undefined
    if (succeeded === false) {
      // pi 1.10 abortRetry() emits this even with agent_settled.aborted=false.
      turn.cancelledRetry = event.finalError === 'Retry cancelled'
      turn.error = 'api_error'
    } else if (succeeded) turn.error = undefined
    return [message('retry.ended', { attempt, succeeded })]
  }

  function waitForTasks(tasks) {
    const previous = background?.background_task_count ?? 0
    const next = backgroundTasks(tasks)
    if (!next) return []
    background = next
    const count = next.background_task_count
    if (!count && !previous) return []
    const update = message(count < previous ? 'background_wait.ended' : 'background_wait.started', next)
    return !count && turn.pendingCompletion ? [update, ...settle(false)] : [update]
  }

  function activity(event) {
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
    if (type.endsWith('_update') && Date.now() - turn.progress < 250) return []
    turn.progress = Date.now()
    return [message('turn.activity', { turn_id: turn.id, tool_name })]
  }

  function startChildWait({ toolCallId, childInstanceIds }) {
    if (!text(toolCallId) || childWaits.has(toolCallId)) return []
    childWaits.add(toolCallId)
    const ids = Array.isArray(childInstanceIds) ? childInstanceIds : []
    const valid = ids.filter(id => text(id) && Buffer.byteLength(id) <= 256)
    const child_instance_ids = valid.length ? [...new Set(valid)] : undefined
    return [message('subagent_wait.started', { child_instance_ids })]
  }

  function endChildWait(event) {
    // pi may report the end of a wait through the original tool call.
    if (!childWaits.delete(event.toolCallId)) {
      return event.type === 'tool_execution_end' ? activity(event) : []
    }
    turn.tools.delete(event.toolCallId)
    if (childWaits.size) return []
    const end = message('subagent_wait.ended', {})
    return turn.pendingCompletion ? [end, ...settle(false)] : [end]
  }

  function runResult({ outcome, kind, fatal }) {
    if (!['completed', 'aborted', 'error'].includes(outcome)) return []
    turn.error = undefined
    if (outcome === 'error') {
      turn.error = ['api_error', 'runtime_error', 'quota_exhausted'].includes(kind) ? kind : 'unknown'
    }
    turn.fatal = fatal === true
    return settle(outcome === 'aborted')
  }

  function observeTurn(event) {
    switch (event.type) {
      case 'run_result':
        return runResult(event)
      case 'agent_settled':
        if (typeof event.aborted !== 'boolean') return []
        return settle(event.aborted || turn.cancelledRetry)
      case 'agent_end': {
        // agent_end can be followed by a retry or another queued input.
        if (!Array.isArray(event.messages)) return []
        const last = event.messages.findLast(item => item?.role === 'assistant')
        if (last) rememberAssistant(last)
        return []
      }
      case 'collaboration_wait':
        if (['waiting_peer', 'waiting_subagent'].includes(event.reason)) turn.waiting = event.reason
        return []
      case 'background_tasks':
        return Array.isArray(event.tasks) ? waitForTasks(event.tasks) : []
      case 'subagent_wait_start':
        return startChildWait(event)
      case 'subagent_wait_end':
      case 'tool_execution_end':
        return endChildWait(event)
      case 'auto_retry_start':
      case 'auto_retry_end':
        return retry(event)
      case 'message_end':
      case 'turn_end':
        if (event.message?.role === 'assistant') rememberAssistant(event.message)
        return activity(event)
      case 'turn_start':
      case 'message_start':
      case 'message_update':
      case 'tool_execution_start':
      case 'tool_execution_update':
        return activity(event)
      default:
        return []
    }
  }

  function rpcState(state) {
    if (state?.sessionId !== sessionId || typeof state.isStreaming !== 'boolean') return []
    if (text(state.model?.id)) metadata.model = state.model.id
    if (text(state.sessionName)) metadata.title = state.sessionName
    compacting = state.isCompacting === true
    if (state.isStreaming) turn ??= newTurn()
    else if (!updated || (turn && !turn.pendingCompletion && !prompts.firstPending)) {
      turn = undefined
      resting = inferredIdle
    }
    updated = new Date().toISOString()
    return snapshots()
  }

  function start(event) {
    if (updated) return snapshots()
    if (event.reason !== 'reload' && event.isIdle !== false && !event.hasPendingMessages) {
      return [message('instance.started', identity())]
    }
    updated = new Date().toISOString()
    if (event.isIdle === false) turn = newTurn()
    else if (event.previous?.instance_id === instance_id &&
        ['finished', 'error', 'idle'].includes(event.previous.payload?.primary_state)) {
      const { primary_state, reason, confidence } = event.previous.payload
      resting = { primary_state, reason, confidence }
      updated = utcTime(event.previous.occurred_at) ?? updated
    } else resting = inferredIdle
    return snapshots()
  }

  function shutdown(event) {
    if (event.type === 'crash_log') {
      if (!daemon) return []
      const occurred_at = matchedCrash(event)
      if (!occurred_at) return []
      closed = true
      return [{ type: 'instance.ended', instance_id, occurred_at, payload: { reason: 'crashed' } }]
    }
    if (event.type === 'session_cancelled') {
      closed = true
      return [message('instance.ended', { reason: 'cancelled' })]
    }
    const reason = event.type === 'session_disposed' ? 'quit' : event.reason
    if (!['new', 'fork', 'resume', 'quit'].includes(reason)) return []
    closed = true
    const oneShot = mode === 'print' || mode === 'json'
    if (reason === 'quit' && oneShot && resting.primary_state === 'error' && !turn) {
      updated = new Date().toISOString()
      return [message('state.snapshot', { ...identity(), ...resting, lifecycle: 'ended' })]
    }
    return [message('instance.ended', { reason: 'exited' })]
  }

  function observe(event) {
    if (closed || !text(event?.type)) return []
    if (mode === 'terminal') {
      const state = terminalState(event)
      if (!state) return []
      resting = state
      updated = new Date().toISOString()
      return snapshots()
    }
    if (event.type === 'session' && mode === 'json' && event.id === sessionId && !updated) {
      metadata.cwd = text(event.cwd) ?? metadata.cwd
      return [message('instance.started', identity())]
    }
    if (event.type === 'response' && event.command === 'get_state' && event.success === true) {
      return rpcState(event.data)
    }
    if (event.type === 'session_start') return start(event)
    if (!updated) return []
    if (event.type === 'topology') {
      const link = relationship(event)
      if (!link) return []
      topology = { ...topology, ...link }
      return [message('topology.linked', link)]
    }
    if (event.type === 'process_shared' && process && typeof event.shared === 'boolean') {
      process.shared = event.shared
      return snapshots()
    }
    if (event.type === 'session_info_changed') {
      metadata.title = text(event.name) ?? ''
      metadataChanged = true
      return []
    }
    if (event.type === 'model_select' && text(event.model?.id)) {
      metadata.model = event.model.id
      metadataChanged = true
      return []
    }
    if (event.type === 'pending_ui_requests') {
      if (!prompts.replace(event.requests)) return []
      updated = new Date().toISOString()
      if (!prompts.firstPending && turn?.pendingCompletion) return settle(false)
      return snapshots()
    }
    if (['ui_prompt_start', 'human_prompt', 'extension_ui_request'].includes(event.type)) {
      const blocker = prompts.open(event)
      return blocker ? [message('hitl.requested', blocker)] : []
    }
    if (['ui_prompt_end', 'human_prompt_end', 'extension_ui_response', 'extension_ui_closed'].includes(event.type)) {
      return closePrompt(event)
    }
    if (event.type === 'session_before_compact' || event.type === 'compaction_start') {
      if (compacting) return []
      compacting = true
      return [message('compact.started', {})]
    }
    if (['session_compact', 'session_compact_failed', 'compaction_end'].includes(event.type)) {
      return finishCompaction(event)
    }
    if (['session_shutdown', 'session_disposed', 'session_cancelled', 'crash_log'].includes(event.type)) {
      return shutdown(event)
    }
    if (event.type === 'agent_start') {
      if (turn) return [message('turn.activity', { turn_id: turn.id })]
      turn = newTurn()
      return [message('turn.started', { turn_id: turn.id })]
    }
    return turn ? observeTurn(event) : []
  }

  return { source, observe, snapshots, defaultBlindSpots: blindSpots() }
}
