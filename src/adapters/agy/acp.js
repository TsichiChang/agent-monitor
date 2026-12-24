import { randomUUID } from 'node:crypto'
import { errorKind, instanceId } from '../agy.js'
import { text } from '../shared.js'

const SESSION_METHODS = new Set([
  'session/new',
  'session/load',
  'session/resume',
  'session/fork',
  'session/close',
  'session/prompt',
])

function isValidRequestId(id) {
  return Number.isSafeInteger(id) || Boolean(text(id))
}

function clearInstanceEntries(instanceId, ...maps) {
  for (const map of maps) {
    for (const [key, item] of map) {
      if (item.instance === instanceId) map.delete(key)
    }
  }
}

function parseSubagentState(state) {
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

function resolvePermissionOutcome(options, { outcome, optionId }) {
  if (outcome === 'cancelled') return 'dismissed'
  if (outcome !== 'selected') return 'unknown'
  const kind = options.get(optionId)
  if (kind === 'allow_once' || kind === 'allow_always') return 'approved'
  if (kind === 'reject_once' || kind === 'reject_always') return 'denied'
  return 'unknown'
}

export function createAcpObserver({ scope, complete = true, onCoverageLost, childIndex } = {}) {
  function toInstanceId(rawSessionId) {
    if (text(rawSessionId)) return instanceId(scope ? `acp:${scope}:${rawSessionId}` : rawSessionId)
  }

  // JSON-RPC IDs are typed and independent in each direction.
  const pendingClientCalls = new Map()      // client -> agent calls (session/*)
  const pendingAgentRequests = new Map()    // agent -> client requests (permission / elicitation)
  const pendingUrlElicitations = new Map()  // accepted URL elicitations awaiting elicitation/complete

  const latestSnapshots = new Map()
  const knownTopology = new Map()
  const nativeTrackedChildren = new Set()
  const activeSwarmWaits = new Map()

  const blindSpots = new Set(['background_tasks', 'process_liveness', 'transient_retry'])
  if (!complete) {
    blindSpots.add('approval_state')
    blindSpots.add('user_question')
    blindSpots.add('subagent_topology')
  }

  function pendingBlockersFor(instance) {
    return [...pendingAgentRequests.values(), ...pendingUrlElicitations.values()]
      .filter(item => item.instance === instance)
      .map(item => item.blocker)
  }

  function recordAndEmit(instance_id, primary_state, reason, type, payload = {}) {
    const occurred_at = new Date().toISOString()
    const pending = pendingBlockersFor(instance_id)
    const state = { primary_state, reason, lifecycle: 'alive' }

    if (knownTopology.has(instance_id)) state.topology = knownTopology.get(instance_id)
    if (type === 'state.snapshot') Object.assign(state, payload)
    state.blind_spots = [...blindSpots, ...(state.blind_spots ?? [])]

    // requires_action can arrive before the corresponding client request.
    if (complete && (primary_state !== 'waiting_input' || pending.length)) {
      state.pending_blockers = pending
    }
    if (pending.length) {
      state.primary_state = 'waiting_input'
      state.reason = pending[0].kind
    }

    const snapshot = { type: 'state.snapshot', instance_id, occurred_at, payload: state }
    latestSnapshots.set(instance_id, snapshot)
    return type === 'state.snapshot'
      ? [snapshot]
      : [{ type, instance_id, occurred_at, payload }]
  }

  function observePermissionRequest(id, instance, params) {
    if (pendingAgentRequests.has(id)) return []
    const blocker = { kind: 'permission_approval', blocker_id: randomUUID() }
    if (text(params.toolCall?.name)) blocker.tool_name = params.toolCall.name

    const options = new Map()
    for (const option of Array.isArray(params.options) ? params.options : []) {
      if (text(option?.optionId)) options.set(option.optionId, option.kind)
    }

    pendingAgentRequests.set(id, { instance, blocker, options })
    return recordAndEmit(instance, 'working', 'running', 'hitl.requested', blocker)
  }

  function observeElicitationRequest(id, instance, { mode, elicitationId }) {
    if (pendingAgentRequests.has(id) || (mode !== 'form' && mode !== 'url')) return []
    if (mode === 'url' && !text(elicitationId)) return []

    const kind = mode === 'url' ? 'auth_or_trust' : 'user_question'
    const blocker = { kind, blocker_id: randomUUID() }
    pendingAgentRequests.set(id, {
      instance,
      blocker,
      elicitationId: mode === 'url' ? elicitationId : undefined,
    })
    return recordAndEmit(instance, 'working', 'running', 'hitl.requested', blocker)
  }

  function emitBlockerResolved(request, resolution) {
    return recordAndEmit(request.instance, 'working', 'running', 'hitl.resolved', {
      blocker_id: request.blocker.blocker_id,
      resolution,
    })
  }

  function observePromptResult(instance, result, error) {
    activeSwarmWaits.delete(instance)
    if (error || result.stopReason === 'end_turn' || result.stopReason === 'cancelled') {
      clearInstanceEntries(instance, pendingAgentRequests, pendingUrlElicitations)
    }

    if (error) {
      const kind = errorKind(error.message)
      const payload = { kind, fatal: false }
      if (Number.isSafeInteger(error.code)) payload.error_code = String(error.code)
      return recordAndEmit(instance, 'error', kind, 'error.occurred', payload)
    }

    switch (result.stopReason) {
      case 'end_turn':
        return recordAndEmit(instance, 'finished', 'turn_completed', 'turn.ended', { skip_classifier: true })
      case 'cancelled':
        return recordAndEmit(instance, 'idle', 'user_interrupted', 'turn.interrupted')
      default:
        return recordAndEmit(instance, 'idle', 'unknown', 'state.snapshot', {
          confidence: 'inferred',
          blind_spots: ['turn_boundary'],
        })
    }
  }

  function observeSubagentUpdate(parent, { sessionId: rawChildId, state }) {
    const child = toInstanceId(rawChildId)
    if (!child || child === parent) return []

    const isNewLink = knownTopology.get(child)?.parent_instance_id !== parent
    const link = {
      parent_instance_id: parent,
      link_confidence: 'explicit',
      participation: 'participant',
    }
    knownTopology.set(child, link)

    const parsed = parseSubagentState(state)
    if (parsed) {
      nativeTrackedChildren.add(child)
      return recordAndEmit(child, parsed.primary_state, parsed.reason, 'state.snapshot')
    }

    const isUnknownState = state === null || state?.state === 'unknown'
    if (isUnknownState && !pendingBlockersFor(child).length && latestSnapshots.delete(child)) {
      onCoverageLost?.()
    }
    if (!isNewLink) return []

    if (latestSnapshots.has(child)) latestSnapshots.get(child).payload.topology = link
    return [{ type: 'topology.linked', instance_id: child, payload: link }]
  }

  function refresh() {
    const changes = []
    for (const snapshot of childIndex.read()) {
      const { instance_id: child, payload } = snapshot
      if (nativeTrackedChildren.has(child)) continue

      const previous = latestSnapshots.get(child)?.payload
      const alreadyLinked = knownTopology.get(child)?.parent_instance_id === payload.topology.parent_instance_id
      knownTopology.set(child, payload.topology)

      if (pendingBlockersFor(child).length) {
        previous.topology = payload.topology
        if (!alreadyLinked) {
          changes.push({ type: 'topology.linked', instance_id: child, payload: payload.topology })
        }
        continue
      }

      const unchanged = alreadyLinked &&
        previous?.primary_state === payload.primary_state &&
        previous.reason === payload.reason &&
        previous.lifecycle === payload.lifecycle
      if (unchanged) continue

      latestSnapshots.set(child, snapshot)
      changes.push(snapshot)
    }
    return changes
  }

  function observeToolUpdate(instance, { name, status, toolCallId }) {
    // The call name and status can arrive in separate updates.
    if (name === 'swarm_wait' && text(toolCallId)) activeSwarmWaits.set(instance, toolCallId)
    const isSwarmWait = Boolean(text(toolCallId)) && activeSwarmWaits.get(instance) === toolCallId
    if (isSwarmWait && (status === 'completed' || status === 'failed')) activeSwarmWaits.delete(instance)

    if (isSwarmWait && status === 'in_progress' && latestSnapshots.get(instance)?.payload.primary_state !== 'waiting_input') {
      return recordAndEmit(instance, 'idle', 'waiting_peer', 'idle.entered', { reason: 'waiting_peer' })
    }
    return recordAndEmit(instance, 'working', 'running', 'turn.activity', text(name) ? { tool_name: name } : {})
  }

  function observeSessionUpdate(instance, update) {
    // session/load replays historical messages before returning its response.
    for (const call of pendingClientCalls.values()) {
      if (call.method === 'session/load' && call.instance === instance) return []
    }

    switch (update?.sessionUpdate) {
      case 'subagent_update':
        return observeSubagentUpdate(instance, update)
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
      case 'plan':
      case 'plan_update':
        return recordAndEmit(instance, 'working', 'running', 'turn.activity')
      case 'tool_call':
      case 'tool_call_update':
        return observeToolUpdate(instance, update)
      case 'compaction_update':
        if (update.status === 'in_progress') return recordAndEmit(instance, 'working', 'compacting', 'compact.started')
        if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled') {
          return recordAndEmit(instance, 'working', 'running', 'compact.ended')
        }
    }
    return []
  }

  function observeSessionCallResult({ instance, method, rawSessionId }, result, error) {
    if (method === 'session/prompt') {
      const endEvents = observePromptResult(instance, result, error)
      if (!childIndex || scope) return endEvents
      childIndex.finish(rawSessionId)
      return [...refresh(), ...endEvents]
    }

    if (error) return []
    if (method === 'session/load') {
      return recordAndEmit(instance, 'idle', 'unknown', 'state.snapshot', {
        confidence: 'inferred',
        blind_spots: ['turn_boundary'],
      })
    }

    if (method === 'session/close') {
      if (!scope) childIndex?.finish(rawSessionId)
      clearInstanceEntries(instance, pendingAgentRequests, pendingUrlElicitations, pendingClientCalls)
      latestSnapshots.delete(instance)
      knownTopology.delete(instance)
      nativeTrackedChildren.delete(instance)
      activeSwarmWaits.delete(instance)
      return [{ type: 'instance.ended', instance_id: instance, payload: { reason: 'exited' } }]
    }

    if (method === 'session/new' || method === 'session/fork') {
      const created = toInstanceId(result?.sessionId)
      if (!created) return []
      if (method === 'session/fork') knownTopology.set(created, { forked_from: instance })
      instance = created
    }

    const payload = { blind_spots: [...blindSpots] }
    if (knownTopology.has(instance)) payload.topology = knownTopology.get(instance)
    return recordAndEmit(instance, 'idle', 'initialized', 'instance.started', payload)
  }

  function observeResponse(id, result, error) {
    const agentRequest = pendingAgentRequests.get(id)
    const clientCall = pendingClientCalls.get(id)

    if (agentRequest && error) {
      // A mirrored error carries no method. Avoid guessing between two directions.
      if (clientCall) return []
      pendingAgentRequests.delete(id)
      return emitBlockerResolved(agentRequest, 'unknown')
    }

    if (agentRequest && !agentRequest.options && text(result?.action)) {
      pendingAgentRequests.delete(id)
      switch (result.action) {
        case 'decline': return emitBlockerResolved(agentRequest, 'denied')
        case 'cancel': return emitBlockerResolved(agentRequest, 'dismissed')
        case 'accept':
          if (!agentRequest.elicitationId) return emitBlockerResolved(agentRequest, 'answered')
          pendingUrlElicitations.set(agentRequest.elicitationId, agentRequest)
          return []
        default: return emitBlockerResolved(agentRequest, 'unknown')
      }
    }

    if (agentRequest?.options && result?.outcome) {
      pendingAgentRequests.delete(id)
      return emitBlockerResolved(agentRequest, resolvePermissionOutcome(agentRequest.options, result.outcome))
    }

    if (!clientCall || (!result && !error)) return []
    if (clientCall.method === 'session/prompt' && !error && !text(result.stopReason)) return []
    pendingClientCalls.delete(id)
    return observeSessionCallResult(clientCall, result, error)
  }

  function observe(input) {
    const { method, id, params } = input ?? {}
    const instance = toInstanceId(params?.sessionId)

    if (method === 'initialize') {
      if (!params?.clientCapabilities?.elicitation?.form) blindSpots.add('user_question')
      if (!params?.clientCapabilities?.subagents) blindSpots.add('subagent_topology')
      return []
    }
    if (method === 'session/update' && instance) return observeSessionUpdate(instance, params.update)
    if (method === 'elicitation/complete') {
      const pending = pendingUrlElicitations.get(params?.elicitationId)
      if (!pending) return []
      pendingUrlElicitations.delete(params.elicitationId)
      return emitBlockerResolved(pending, 'answered')
    }

    if (!isValidRequestId(id)) return []
    if (method === 'elicitation/create' && instance) return observeElicitationRequest(id, instance, params)
    if (method === 'session/request_permission' && instance) return observePermissionRequest(id, instance, params)

    if (SESSION_METHODS.has(method)) {
      if ((!instance && method !== 'session/new') || pendingClientCalls.has(id)) return []
      pendingClientCalls.set(id, { method, instance, rawSessionId: params?.sessionId })
      if (method === 'session/prompt' && !scope) childIndex?.begin(params.sessionId)
      return method === 'session/prompt' ? recordAndEmit(instance, 'working', 'running', 'turn.started') : []
    }

    return method ? [] : observeResponse(id, input.result, input.error)
  }

  return {
    observe,
    snapshots: () => [...latestSnapshots.values()],
    refresh: childIndex && refresh,
  }
}
