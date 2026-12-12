import { createHash, randomUUID } from 'node:crypto'
import { matchedCrash, relationship, terminalState } from './host.js'

function text(value) {
  return typeof value === 'string' && value.length ? value : undefined
}

function utcTime(value) {
  if (text(value)?.endsWith('Z') && Number.isFinite(Date.parse(value))) return new Date(value).toISOString()
}

function key(prefix, id, limit = 128) {
  if (Buffer.byteLength(prefix + id) <= limit) return prefix + id
  return prefix + 'sha256:' + createHash('sha256').update(id).digest('hex')
}

function reply(message) {
  if (!Array.isArray(message?.content)) return
  return message.content.filter(part => part?.type === 'text' && text(part.text))
    .map(part => part.text).join('\n')
}

function dialogKind(method) {
  if (method === 'confirm') return 'permission_approval'
  if (['select', 'input', 'editor'].includes(method)) return 'user_question'
}

function backgroundTasks(tasks) {
  const awaited = new Map()
  for (const task of tasks) {
    if (task?.finite !== true || task.awaited !== true || task.agent === true) continue
    if (!text(task.id)) return
    const id = key('', task.id)
    awaited.set(id, { id, label: text(task.label), started_at: utcTime(task.startedAt) })
  }
  return { background_task_count: awaited.size, background_tasks: [...awaited.values()] }
}

const humanKinds = ['user_question', 'auth_or_trust', 'permission_approval']

function rpcRequest(event) {
  const kind = dialogKind(event?.method)
  if (!kind || !text(event.id)) return
  const known = humanKinds.includes(event.purpose)
  return { blocker_id: key('rpc:', event.id), kind: known ? event.purpose : kind }
}

function resolution(event) {
  if (event.cancelled === true) return 'dismissed'
  if (typeof event.confirmed === 'boolean') return event.confirmed ? 'approved' : 'denied'
  if (typeof event.value === 'string') return 'answered'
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
  const instance_id = key(`pi:${pid}:`, sessionId, 256)
  const daemon = sourceKind === 'daemon'
  const sourceName = mode === 'terminal' ? 'osc' : daemon ? 'host' : 'ext'
  const source = {
    adapter_id: key(`pi-${sourceName}:${pid}:`, sessionId),
    harness: 'pi', source_kind: daemon ? 'daemon' : 'extension',
  }
  const metadata = { cwd: text(cwd), model: text(model?.id), title: text(title) }
  let topology = relationship(initial)
  let changed = false
  const started_at = utcTime(host?.started_at)
  const process = host?.pid === pid && started_at ? { pid, started_at, shared: host.shared === true } : undefined
  let updated
  let turn
  const children = new Set()
  let background
  let closed = false
  let compacting = false
  let resting = { primary_state: 'idle', reason: 'initialized' }
  const generation = randomUUID()
  const requests = new Map()
  let promptNumber = 0
  let prompt
  let hostRequests = false
  let visiblePrompt = false

  function blindSpots() {
    const gaps = []
    if (!hostRequests) gaps.push('approval_state', 'user_question')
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
    if (changed && ['turn.started', 'turn.activity', 'turn.ended'].includes(type)) {
      payload.metadata = { ...metadata }
      changed = false
    }
    return { type, instance_id, occurred_at: updated, payload }
  }

  function current() {
    if (requests.size) return { primary_state: 'waiting_input', reason: requests.values().next().value.kind }
    if (compacting) return { primary_state: 'working', reason: 'compacting' }
    if (children.size) return { primary_state: 'working', reason: 'waiting_subagent' }
    if (background?.background_task_count) return { primary_state: 'working', reason: 'waiting_background' }
    if (turn) return { primary_state: 'working', reason: turn.retrying ? 'retrying' : 'running' }
    return resting
  }

  function snapshots() {
    if (!updated || closed) return []
    const blockers = Array.from(requests.values())
    const state = current()
    const info = identity()
    if (state.confidence === 'inferred' && mode !== 'terminal') info.blind_spots = [...info.blind_spots, 'turn_boundary']
    return [message('state.snapshot', {
      ...info, lifecycle: 'alive', ...state, ...background,
      pending_blockers: hostRequests || visiblePrompt ? blockers : undefined,
      confidence: state.confidence ?? 'authoritative',
    })]
  }

  function request(blocker_id, kind) {
    if (requests.has(blocker_id)) return []
    const blocker = { blocker_id, kind }
    requests.set(blocker_id, blocker)
    return [message('hitl.requested', blocker)]
  }

  function resolve(blocker_id, resolution) {
    if (!requests.delete(blocker_id)) return []
    const messages = [message('hitl.resolved', { blocker_id, resolution })]
    if (!requests.size) {
      if (!turn) messages.push(...snapshots())
      else if (turn.settled) messages.push(...settle(false))
    }
    return messages
  }

  function observePrompt(event) {
    if (event.type === 'pending_ui_requests' && Array.isArray(event.requests)) {
      const pending = event.requests.map(rpcRequest)
      if (pending.some(item => !item)) return []
      hostRequests = true
      prompt = undefined
      requests.clear()
      for (const item of pending) requests.set(item.blocker_id, item)
      updated = new Date().toISOString()
      if (!requests.size && turn?.settled) return settle(false)
      return snapshots()
    }
    if (event.type === 'human_prompt' && text(event.id) && humanKinds.includes(event.kind)) {
      visiblePrompt = false
      return request(key('host:', event.id), event.kind)
    }
    if (event.type === 'human_prompt_end' && text(event.id)) {
      const known = ['approved', 'denied', 'answered', 'dismissed'].includes(event.resolution)
      return resolve(key('host:', event.id), known ? event.resolution : 'unknown')
    }
    if (event.type === 'extension_ui_request' && event.human === true) {
      const item = rpcRequest(event)
      if (item) {
        visiblePrompt = false
        return request(item.blocker_id, item.kind)
      }
    }
    if (event.type === 'extension_ui_response' || event.type === 'extension_ui_closed') {
      const outcome = event.type === 'extension_ui_closed' ? 'unknown' : resolution(event)
      if (text(event.id) && outcome) return resolve(key('rpc:', event.id), outcome)
    }
    if (event.type === 'ui_prompt_start' && !hostRequests && !prompt && hasUI && ['tui', 'rpc'].includes(mode)) {
      const kind = dialogKind(event.kind)
      visiblePrompt = Boolean(kind && !requests.size)
      if (!kind) return []
      prompt = `${generation}-q${++promptNumber}`
      return request(prompt, kind)
    }
    if (event.type === 'ui_prompt_end' && prompt) {
      const id = prompt
      prompt = undefined
      return resolve(id, 'unknown')
    }
    return []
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
    if (!aborted && !error && (requests.size || children.size || background?.background_task_count)) {
      turn.settled = true
      return []
    }
    turn = undefined
    prompt = undefined
    requests.clear()
    children.clear()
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
    return [message('turn.ended', {
      turn_id: id, ...(excerpt ? { last_assistant_excerpt: excerpt } : { skip_classifier: true }),
    })]
  }

  function finishCompaction(event) {
    const messages = compacting ? [message('compact.ended', {})] : []
    compacting = false
    const failed = !event.aborted && (event.type === 'session_compact_failed' || text(event.errorMessage))
    if (turn) {
      if (failed) turn.error = 'runtime_error'
    } else if (failed) messages.push(failure('runtime_error'))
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
    return !count && turn.settled ? [update, ...settle(false)] : [update]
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

  function observeTurn(event) {
    if (event.type === 'run_result' && ['completed', 'aborted', 'error'].includes(event.outcome)) {
      const known = ['api_error', 'runtime_error', 'quota_exhausted'].includes(event.kind)
      turn.error = event.outcome === 'error' ? (known ? event.kind : 'unknown') : undefined
      turn.fatal = event.fatal === true
      return settle(event.outcome === 'aborted')
    }
    if (event.type === 'collaboration_wait' && ['waiting_peer', 'waiting_subagent'].includes(event.reason)) {
      turn.waiting = event.reason
      return []
    }
    if (event.type === 'background_tasks' && Array.isArray(event.tasks)) return waitForTasks(event.tasks)
    if (event.type === 'subagent_wait_start' && text(event.toolCallId)) {
      if (children.has(event.toolCallId)) return []
      children.add(event.toolCallId)
      const ids = Array.isArray(event.childInstanceIds)
        ? event.childInstanceIds.filter(id => text(id) && Buffer.byteLength(id) <= 256) : []
      return [message('subagent_wait.started', { child_instance_ids: ids.length ? [...new Set(ids)] : undefined })]
    }
    if (['subagent_wait_end', 'tool_execution_end'].includes(event.type) && children.delete(event.toolCallId)) {
      turn.tools.delete(event.toolCallId)
      if (children.size) return []
      const end = message('subagent_wait.ended', {})
      return turn.settled ? [end, ...settle(false)] : [end]
    }
    if (event.type === 'auto_retry_start' || event.type === 'auto_retry_end') return retry(event)
    if (['message_end', 'turn_end'].includes(event.type) && event.message?.role === 'assistant') {
      rememberAssistant(event.message)
    }
    if (['turn_start', 'turn_end', 'message_start', 'message_update', 'message_end',
      'tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type)) {
      return activity(event)
    }
    if (event.type === 'agent_end' && Array.isArray(event.messages)) {
      const last = event.messages.findLast(item => item?.role === 'assistant')
      if (last) rememberAssistant(last)
    }
    if (event.type === 'agent_settled' && typeof event.aborted === 'boolean') {
      return settle(event.aborted || turn.cancelledRetry)
    }
    return []
  }

  function rpcState(state) {
    if (state?.sessionId !== sessionId || typeof state.isStreaming !== 'boolean') return []
    if (text(state.model?.id)) metadata.model = state.model.id
    if (text(state.sessionName)) metadata.title = state.sessionName
    compacting = state.isCompacting === true
    if (state.isStreaming) turn ??= newTurn()
    else if (!updated || (turn && !turn.settled && !requests.size)) {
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
    if (event.type === 'session_disposed') return observe({ type: 'session_shutdown', reason: 'quit' })
    if (event.type === 'crash_log' && daemon) {
      const occurred_at = matchedCrash(event)
      if (!occurred_at) return []
      closed = true
      return [{ type: 'instance.ended', instance_id, occurred_at, payload: { reason: 'crashed' } }]
    }
    if (event.type === 'session_cancelled') {
      closed = true
      return [message('instance.ended', { reason: 'cancelled' })]
    }
    if (event.type === 'session_shutdown' && ['new', 'fork', 'resume', 'quit'].includes(event.reason)) {
      closed = true
      if (event.reason === 'quit' && ['print', 'json'].includes(mode) && resting.primary_state === 'error' && !turn) {
        updated = new Date().toISOString()
        return [message('state.snapshot', { ...identity(), ...resting, lifecycle: 'ended' })]
      }
      return [message('instance.ended', { reason: 'exited' })]
    }
    return []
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
      changed = true
    }
    if (event.type === 'model_select' && text(event.model?.id)) {
      metadata.model = event.model.id
      changed = true
    }
    if (['pending_ui_requests', 'human_prompt', 'human_prompt_end', 'extension_ui_request', 'extension_ui_response',
      'extension_ui_closed', 'ui_prompt_start', 'ui_prompt_end'].includes(event.type)) {
      return observePrompt(event)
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
