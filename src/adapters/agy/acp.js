import { errorKind, hasText, instanceId } from './common.js'

const sessionMethods = [
  'session/new', 'session/load', 'session/resume', 'session/fork', 'session/close', 'session/prompt',
]

function requestId(id) {
  return Number.isSafeInteger(id) || hasText(id)
}

function forget(instance, ...maps) {
  for (const map of maps) {
    for (const [id, item] of map) {
      if (item.instance === instance) map.delete(id)
    }
  }
}

function subagentState(state) {
  if (state?.state === 'running') return { primary_state: 'working', reason: 'running' }
  if (state?.state === 'requires_action') return { primary_state: 'waiting_input', reason: 'unknown' }
  if (state?.state !== 'idle') return
  switch (state.stopReason) {
    case 'error': return { primary_state: 'error', reason: errorKind(state.error?.message) }
    case 'cancelled': return { primary_state: 'idle', reason: 'user_interrupted' }
    case 'end_turn': return { primary_state: 'finished', reason: 'turn_completed' }
    default: return { primary_state: 'idle', reason: 'unknown' }
  }
}

function permissionResult(options, { outcome, optionId }) {
  if (outcome === 'cancelled') return 'dismissed'
  if (outcome !== 'selected') return 'unknown'
  const kind = options.get(optionId)
  if (['allow_once', 'allow_always'].includes(kind)) return 'approved'
  if (['reject_once', 'reject_always'].includes(kind)) return 'denied'
  return 'unknown'
}

export function createAcpObserver({ scope, complete = true, onCoverageLost, childIndex } = {}) {
  function sessionId(raw) {
    if (hasText(raw)) return instanceId(scope ? `acp:${scope}:${raw}` : raw)
  }

  // JSON-RPC IDs are typed and independent in each direction.
  const calls = new Map()
  const requests = new Map()
  const external = new Map()
  const latest = new Map()
  const topology = new Map()
  const nativeChildren = new Set()
  const swarmWait = new Map()
  const gaps = new Set(['background_tasks', 'process_liveness', 'transient_retry'])
  if (!complete) {
    gaps.add('approval_state')
    gaps.add('user_question')
    gaps.add('subagent_topology')
  }

  function pendingFor(instance) {
    return [...requests.values(), ...external.values()]
      .filter(item => item.instance === instance).map(item => item.blocker)
  }

  function report(instance_id, primary_state, reason, type, payload = {}) {
    const occurred_at = new Date().toISOString()
    const pending = pendingFor(instance_id)
    const state = { primary_state, reason, lifecycle: 'alive' }
    if (topology.has(instance_id)) state.topology = topology.get(instance_id)
    if (type === 'state.snapshot') Object.assign(state, payload)
    state.blind_spots = [...gaps, ...(state.blind_spots ?? [])]
    // requires_action can arrive before the corresponding client request.
    if (complete && (primary_state !== 'waiting_input' || pending.length)) state.pending_blockers = pending
    if (pending.length) {
      state.primary_state = 'waiting_input'
      state.reason = pending[0].kind
    }
    const snapshot = { type: 'state.snapshot', instance_id, occurred_at, payload: state }
    latest.set(instance_id, snapshot)
    if (type === 'state.snapshot') return [snapshot]
    return [{ type, instance_id, occurred_at, payload }]
  }

  function permission(id, instance, params) {
    if (requests.has(id)) return []
    const blocker = { kind: 'permission_approval', blocker_id: crypto.randomUUID() }
    if (hasText(params.toolCall?.name)) blocker.tool_name = params.toolCall.name
    const options = new Map()
    const choices = Array.isArray(params.options) ? params.options : []
    for (const option of choices) {
      if (hasText(option?.optionId)) options.set(option.optionId, option.kind)
    }
    requests.set(id, { instance, blocker, options })
    return report(instance, 'working', 'running', 'hitl.requested', blocker)
  }

  function elicit(id, instance, { mode, elicitationId }) {
    if (requests.has(id) || !['form', 'url'].includes(mode)) return []
    if (mode === 'url' && !hasText(elicitationId)) return []
    const kind = mode === 'url' ? 'auth_or_trust' : 'user_question'
    const blocker = { kind, blocker_id: crypto.randomUUID() }
    requests.set(id, { instance, blocker, elicitationId: mode === 'url' ? elicitationId : undefined })
    return report(instance, 'working', 'running', 'hitl.requested', blocker)
  }

  function resolve(request, resolution) {
    return report(request.instance, 'working', 'running', 'hitl.resolved', {
      blocker_id: request.blocker.blocker_id, resolution,
    })
  }

  function promptResult(instance, result, error) {
    swarmWait.delete(instance)
    if (error || ['end_turn', 'cancelled'].includes(result.stopReason)) forget(instance, requests, external)
    if (error) {
      const kind = errorKind(error.message)
      const payload = { kind, fatal: false }
      if (Number.isSafeInteger(error.code)) payload.error_code = String(error.code)
      return report(instance, 'error', kind, 'error.occurred', payload)
    }
    switch (result.stopReason) {
      case 'end_turn':
        return report(instance, 'finished', 'turn_completed', 'turn.ended', { skip_classifier: true })
      case 'cancelled':
        return report(instance, 'idle', 'user_interrupted', 'turn.interrupted')
      default:
        return report(instance, 'idle', 'unknown', 'state.snapshot', {
          confidence: 'inferred', blind_spots: ['turn_boundary'],
        })
    }
  }

  function subagent(parent, { sessionId: raw, state }) {
    const child = sessionId(raw)
    if (!child || child === parent) return []
    const newLink = topology.get(child)?.parent_instance_id !== parent
    const link = {
      parent_instance_id: parent, link_confidence: 'explicit', participation: 'participant',
    }
    topology.set(child, link)
    const status = subagentState(state)
    if (status) {
      nativeChildren.add(child)
      return report(child, status.primary_state, status.reason, 'state.snapshot')
    }

    const unknown = state === null || state?.state === 'unknown'
    if (unknown && !pendingFor(child).length && latest.delete(child)) onCoverageLost?.()
    if (!newLink) return []
    if (latest.has(child)) latest.get(child).payload.topology = link
    return [{ type: 'topology.linked', instance_id: child, payload: link }]
  }

  function refresh() {
    const changes = []
    for (const snapshot of childIndex.read()) {
      const { instance_id: child, payload } = snapshot
      if (nativeChildren.has(child)) continue
      const previous = latest.get(child)?.payload
      const linked = topology.get(child)?.parent_instance_id === payload.topology.parent_instance_id
      topology.set(child, payload.topology)
      if (pendingFor(child).length) {
        previous.topology = payload.topology
        if (!linked) changes.push({ type: 'topology.linked', instance_id: child, payload: payload.topology })
        continue
      }
      if (linked && previous?.primary_state === payload.primary_state && previous.reason === payload.reason &&
          previous.lifecycle === payload.lifecycle) continue
      latest.set(child, snapshot)
      changes.push(snapshot)
    }
    return changes
  }

  function toolUpdate(instance, { name, status, toolCallId }) {
    // The call name and status can arrive in separate updates.
    if (name === 'swarm_wait' && hasText(toolCallId)) swarmWait.set(instance, toolCallId)
    const waiting = hasText(toolCallId) && swarmWait.get(instance) === toolCallId
    if (waiting && (status === 'completed' || status === 'failed')) swarmWait.delete(instance)
    if (waiting && status === 'in_progress' && latest.get(instance)?.payload.primary_state !== 'waiting_input') {
      return report(instance, 'idle', 'waiting_peer', 'idle.entered', { reason: 'waiting_peer' })
    }
    return report(instance, 'working', 'running', 'turn.activity', hasText(name) ? { tool_name: name } : {})
  }

  function updateSession(instance, update) {
    // session/load replays historical messages before returning its response.
    for (const call of calls.values()) {
      if (call.method === 'session/load' && call.instance === instance) return []
    }
    switch (update?.sessionUpdate) {
      case 'subagent_update':
        return subagent(instance, update)
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
      case 'plan':
      case 'plan_update':
        return report(instance, 'working', 'running', 'turn.activity')
      case 'tool_call':
      case 'tool_call_update':
        return toolUpdate(instance, update)
      case 'compaction_update':
        if (update.status === 'in_progress') return report(instance, 'working', 'compacting', 'compact.started')
        if (['completed', 'failed', 'cancelled'].includes(update.status)) {
          return report(instance, 'working', 'running', 'compact.ended')
        }
    }
    return []
  }

  function sessionResult({ instance, method, rawSessionId }, result, error) {
    if (method === 'session/prompt') {
      const end = promptResult(instance, result, error)
      if (!childIndex || scope) return end
      childIndex.finish(rawSessionId)
      return [...refresh(), ...end]
    }
    if (error) return []
    if (method === 'session/load') {
      return report(instance, 'idle', 'unknown', 'state.snapshot', {
        confidence: 'inferred', blind_spots: ['turn_boundary'],
      })
    }
    if (method === 'session/close') {
      if (!scope) childIndex?.finish(rawSessionId)
      forget(instance, requests, external, calls)
      latest.delete(instance)
      topology.delete(instance)
      nativeChildren.delete(instance)
      swarmWait.delete(instance)
      return [{ type: 'instance.ended', instance_id: instance, payload: { reason: 'exited' } }]
    }
    if (method === 'session/new' || method === 'session/fork') {
      const created = sessionId(result?.sessionId)
      if (!created) return []
      if (method === 'session/fork') topology.set(created, { forked_from: instance })
      instance = created
    }
    const payload = { blind_spots: [...gaps] }
    if (topology.has(instance)) payload.topology = topology.get(instance)
    return report(instance, 'idle', 'initialized', 'instance.started', payload)
  }

  function observe(input) {
    const { method, id, params } = input ?? {}
    const instance = sessionId(params?.sessionId)
    if (method === 'initialize') {
      if (!params?.clientCapabilities?.elicitation?.form) gaps.add('user_question')
      if (!params?.clientCapabilities?.subagents) gaps.add('subagent_topology')
      return []
    }
    if (method === 'session/update' && instance) return updateSession(instance, params.update)
    if (method === 'elicitation/complete') {
      const request = external.get(params?.elicitationId)
      if (!request) return []
      external.delete(params.elicitationId)
      return resolve(request, 'answered')
    }
    if (!requestId(id)) return []
    if (method === 'elicitation/create' && instance) return elicit(id, instance, params)
    if (method === 'session/request_permission' && instance) return permission(id, instance, params)
    if (sessionMethods.includes(method)) {
      if ((!instance && method !== 'session/new') || calls.has(id)) return []
      calls.set(id, { method, instance, rawSessionId: params?.sessionId })
      if (method === 'session/prompt' && !scope) childIndex?.begin(params.sessionId)
      return method === 'session/prompt' ? report(instance, 'working', 'running', 'turn.started') : []
    }
    return method ? [] : response(id, input.result, input.error)
  }

  function response(id, result, error) {
    const request = requests.get(id)
    const call = calls.get(id)
    if (request && error) {
      // A mirrored error carries no method. Avoid guessing between two directions.
      if (call) return []
      requests.delete(id)
      return resolve(request, 'unknown')
    }
    if (request && !request.options && hasText(result?.action)) {
      requests.delete(id)
      if (result.action === 'decline') return resolve(request, 'denied')
      if (result.action === 'cancel') return resolve(request, 'dismissed')
      if (result.action !== 'accept') return resolve(request, 'unknown')
      if (!request.elicitationId) return resolve(request, 'answered')
      external.set(request.elicitationId, request)
      return []
    }
    if (request?.options && result?.outcome) {
      requests.delete(id)
      return resolve(request, permissionResult(request.options, result.outcome))
    }
    if (!call || (!result && !error)) return []
    if (call.method === 'session/prompt' && !error && !hasText(result.stopReason)) return []
    calls.delete(id)
    return sessionResult(call, result, error)
  }

  return { observe, snapshots: () => [...latest.values()], refresh: childIndex && refresh }
}
