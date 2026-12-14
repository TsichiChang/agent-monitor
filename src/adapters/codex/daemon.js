import { hash, randomUUID } from 'node:crypto'
import { failure, instance, internal, text, threadDetails, timestamp, turnFields, turnState } from './common.js'

const QUESTION_FLAG = 'waitingOnUserInput'
const APPROVAL_FLAG = 'waitingOnApproval'
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
])
const ELICIT_FORM_MODES = new Set(['form', 'openai/form', 'openaiForm'])
const TERMINAL_TURN_STATUSES = new Set(['completed', 'interrupted', 'failed'])
const DIRECT_TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'webSearch'])
const NAMED_TOOL_ITEMS = new Set(['collabAgentToolCall', 'mcpToolCall', 'dynamicToolCall'])

function classifyRequestKind(method, params) {
  if (APPROVAL_METHODS.has(method)) return 'permission_approval'
  if (method === 'item/tool/requestUserInput' && typeof params.isBlocking === 'boolean') {
    return params.isBlocking ? 'user_question' : 'optional'
  }
  if (method === 'mcpServer/elicitation/request') {
    if (params.mode === 'url' || params.mode === 'openai/userVerification') return 'auth_or_trust'
    if (params._meta?.codex_approval_kind) return 'permission_approval'
    if (ELICIT_FORM_MODES.has(params.mode)) return 'user_question'
  }
}

function buildRequestKey(id, method, params) {
  if (typeof id === 'string' || Number.isSafeInteger(id)) return JSON.stringify(id)
  if (id == null && method) {
    return JSON.stringify([method, text(params.turnId), text(params.itemId) ?? text(params.elicitationId)])
  }
}

function extractFinalAnswer(item) {
  if (item?.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer')) {
    return text(item.text)
  }
}

function resetTurnState(entry) {
  entry.requests.clear()
  delete entry.flags
  delete entry.answer
}

// One observer per mirrored app-server. It only retains evidence needed for replay.
export function createDaemonObserver({ complete = true, onCoverageLost } = {}) {
  const epoch = randomUUID()
  const baseBlindSpots = ['background_tasks', 'process_liveness']
  if (!complete) baseBlindSpots.push('approval_state', 'user_question')

  const threads = new Map()
  const ignoredThreads = new Set()
  const pendingTurnListQueries = new Map()

  function getOrCreateThread(id) {
    return threads.get(id) ?? { id, instance_id: instance(id), requests: new Map(), details: {} }
  }

  function saveThread(entry, occurredAt) {
    entry.at = occurredAt ?? new Date().toISOString()
    threads.set(entry.id, entry)
  }

  function emitEvent(entry, type, payload) {
    saveThread(entry)
    return [{ type, instance_id: entry.instance_id, payload }]
  }

  function buildSnapshot(entry) {
    const blind_spots = [...baseBlindSpots]
    if (!entry.turn) blind_spots.push('turn_boundary', 'transient_retry')
    if (entry.details?.topology?.participation && !entry.details.topology.parent_instance_id) {
      blind_spots.push('subagent_topology')
    }

    const payload = {
      lifecycle: 'alive',
      confidence: 'authoritative',
      ...entry.details,
      ...entry.state,
      blind_spots,
    }

    // Each activeFlags category can stand for several concurrent requests.
    const requests = [...entry.requests.values()]
    const blockers = requests.map(request => request.blocker).filter(Boolean)
    const isFlagUnaccounted = flag =>
      entry.flags?.has(flag) && (!complete || !requests.some(request => request.flag === flag))

    const hasUnknownApproval = isFlagUnaccounted(APPROVAL_FLAG)
    const hasUnknownQuestion = isFlagUnaccounted(QUESTION_FLAG)
    if (complete && hasUnknownApproval) blind_spots.push('approval_state')
    if (complete && hasUnknownQuestion) blind_spots.push('user_question')

    if (blockers.length) {
      payload.primary_state = 'waiting_input'
      payload.reason = blockers.at(-1).kind
    } else if (hasUnknownApproval) {
      payload.primary_state = 'waiting_input'
      payload.reason = 'unknown'
    } else if (hasUnknownQuestion) {
      payload.primary_state = 'waiting_input'
      payload.reason = 'user_question'
      payload.confidence = 'inferred'
    }

    if (complete && !hasUnknownApproval && !hasUnknownQuestion && (entry.flags || blockers.length)) {
      payload.pending_blockers = blockers
    }

    return {
      type: 'state.snapshot',
      instance_id: entry.instance_id,
      occurred_at: entry.at,
      payload,
    }
  }

  function observeThreadStatus(entry, thread, status, isThreadStart, updatedAt) {
    if (thread) {
      const details = threadDetails(thread)
      if (entry.details.topology?.parent_instance_id) {
        details.topology = { ...entry.details.topology, ...details.topology }
      }
      entry.details = details
    }

    if (status?.type === 'active') {
      if (entry.settled) {
        entry.settled = false
        delete entry.turn
      }
      if (entry.state?.primary_state !== 'working') entry.state = { primary_state: 'working' }
      entry.flags = Array.isArray(status.activeFlags) ? new Set(status.activeFlags) : undefined
      if (entry.flags && !entry.flags.size) entry.requests.clear()
    } else if (status?.type === 'systemError') {
      resetTurnState(entry)
      if (entry.state?.primary_state !== 'error') entry.state = { primary_state: 'error', reason: 'unknown' }
    } else if (status?.type === 'idle' || isThreadStart) {
      if (!isThreadStart && (entry.settled || entry.state?.primary_state === 'error')) return []
      const latestTurn = Array.isArray(thread?.turns) ? thread.turns.at(-1) : undefined
      // The status broadcast can precede turn/completed on the host's subscription.
      if (isThreadStart || latestTurn) {
        resetTurnState(entry)
        entry.turn = text(latestTurn?.id, 128)
        entry.settled = Boolean(entry.turn) && latestTurn.status !== 'inProgress'
      }
      delete entry.flags
      entry.state = turnState(latestTurn) ?? { primary_state: 'idle' }
    } else {
      return []
    }

    saveThread(entry, updatedAt)
    if (!isThreadStart) return [buildSnapshot(entry)]

    const startPayload = { ...entry.details, blind_spots: [...baseBlindSpots] }
    const messages = [{
      type: 'instance.started',
      instance_id: entry.instance_id,
      occurred_at: entry.at,
      payload: startPayload,
    }]
    if (entry.state.primary_state !== 'idle') messages.push(buildSnapshot(entry))
    return messages
  }

  function emitTurnFailure(entry, error) {
    resetTurnState(entry)
    const { kind, ...errorCode } = failure(error)
    entry.state = { primary_state: 'error', reason: kind, ...errorCode }
    return emitEvent(entry, 'error.occurred', { kind, ...errorCode, fatal: false })
  }

  function observeTurnLifecycle(entry, { method, params }) {
    if (method === 'error') {
      if (typeof params.willRetry !== 'boolean') return []
      if (entry.turn && entry.turn !== params.turnId) return []
      if (!params.willRetry) return emitTurnFailure(entry, params.error)
      const { kind: _kind, ...errorCode } = failure(params.error)
      entry.state = { primary_state: 'working', reason: 'retrying' }
      return emitEvent(entry, 'retry.started', errorCode)
    }

    const turn = params.turn
    if (!text(turn?.id, 128)) return []
    const payload = turnFields(turn.id)

    if (method === 'turn/started') {
      if (entry.turn === turn.id) return []
      resetTurnState(entry)
      entry.turn = turn.id
      entry.settled = false
      entry.state = { primary_state: 'working', reason: 'running' }
      return emitEvent(entry, 'turn.started', payload)
    }

    if (entry.turn && (entry.turn !== turn.id || entry.settled)) return []
    if (!TERMINAL_TURN_STATUSES.has(turn.status)) return []

    const lastAnswerItem = Array.isArray(turn.items) ? turn.items.findLast(extractFinalAnswer) : undefined
    const answer = extractFinalAnswer(lastAnswerItem) ?? entry.answer
    entry.turn = turn.id
    entry.settled = true

    if (turn.status === 'failed') return emitTurnFailure(entry, turn.error)
    resetTurnState(entry)

    if (turn.status === 'interrupted') {
      entry.state = { primary_state: 'idle', reason: 'user_interrupted' }
      return emitEvent(entry, 'turn.interrupted', payload)
    }

    entry.state = { primary_state: 'finished', reason: 'turn_completed' }
    if (answer) payload.last_assistant_excerpt = answer
    return emitEvent(entry, 'turn.ended', payload)
  }

  function updateChildThreads(parentInstanceId, tool, childThreadIds) {
    const messages = []
    for (const childId of childThreadIds) {
      const childInstanceId = instance(childId)
      if (tool === 'spawnAgent') {
        const child = getOrCreateThread(childId)
        if (child.details.topology?.parent_instance_id) continue
        const link = { parent_instance_id: parentInstanceId, link_confidence: 'explicit' }
        child.details.topology = { ...child.details.topology, ...link }
        threads.set(childId, child)
        messages.push({ type: 'topology.linked', instance_id: childInstanceId, payload: link })
      } else if (tool === 'closeAgent') {
        threads.delete(childId)
        messages.push({ type: 'instance.ended', instance_id: childInstanceId, payload: { reason: 'exited' } })
      }
    }
    return messages
  }

  function observeItem(entry, { method, params }) {
    const { instance_id } = entry
    const { turnId } = params
    const item = method === 'thread/compacted' ? { type: 'contextCompaction' } : params.item
    if (!text(item?.type) || entry.settled || (entry.turn && entry.turn !== turnId)) return []

    const wasRetrying = entry.state?.reason === 'retrying'
    if (wasRetrying || entry.state?.primary_state !== 'working') entry.state = { primary_state: 'working' }
    const isStarted = method === 'item/started'

    if (item.type === 'contextCompaction') {
      entry.state = { primary_state: 'working', reason: isStarted ? 'compacting' : 'running' }
      return emitEvent(entry, isStarted ? 'compact.started' : 'compact.ended', {})
    }

    const isChildThread = id => instance(id) && id !== entry.id && !ignoredThreads.has(id)
    const isCollabCall = item.type === 'collabAgentToolCall'
    const receivers = isCollabCall && Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds.filter(isChildThread)
      : []

    if (isCollabCall && item.tool === 'wait') {
      entry.state = { primary_state: 'working', reason: isStarted ? 'waiting_subagent' : 'running' }
      const payload = receivers.length ? { child_instance_ids: receivers.map(instance) } : {}
      return emitEvent(entry, isStarted ? 'subagent_wait.started' : 'subagent_wait.ended', payload)
    }

    if (!isStarted && extractFinalAnswer(item)) entry.answer = item.text
    const payload = turnFields(turnId)
    if (DIRECT_TOOL_ITEMS.has(item.type)) payload.tool_name = item.type
    if (NAMED_TOOL_ITEMS.has(item.type) && text(item.tool)) payload.tool_name = item.tool

    const messages = emitEvent(entry, 'turn.activity', payload)
    if (wasRetrying) messages.unshift({ type: 'retry.ended', instance_id, payload: {} })

    // V2 emits both item phases for a single successful spawn. The kind identifies it.
    if (item.type === 'subAgentActivity' && item.kind === 'started' && isChildThread(item.agentThreadId)) {
      messages.push(...updateChildThreads(instance_id, 'spawnAgent', [item.agentThreadId]))
    }
    if (isCollabCall && !isStarted && item.status === 'completed') {
      messages.push(...updateChildThreads(instance_id, item.tool, receivers))
    }
    return messages
  }

  function observeServerRequest(entry, { id, method, params }) {
    const kind = classifyRequestKind(method, params)
    if (!kind) return []
    const key = buildRequestKey(id, method, params)
    if (!key || entry.requests.has(key)) return []

    const flag = method === 'item/tool/requestUserInput' ? QUESTION_FLAG : APPROVAL_FLAG
    if (kind === 'optional') {
      entry.requests.set(key, { flag })
      saveThread(entry)
      return entry.flags?.has(QUESTION_FLAG) ? [buildSnapshot(entry)] : []
    }

    const blocker_id = `codex:${hash('sha256', JSON.stringify([epoch, entry.id, key]))}`
    const blocker = { kind, blocker_id }
    entry.state ??= { primary_state: 'working' }
    entry.requests.set(key, { flag, blocker })
    return emitEvent(entry, 'hitl.requested', blocker)
  }

  function resolveServerRequest(entry, requestId) {
    const key = buildRequestKey(requestId)
    const pending = entry.requests.get(key)
    if (!pending) return []

    entry.requests.delete(key)
    entry.flags?.delete(pending.flag)
    if (!pending.blocker) {
      saveThread(entry)
      return []
    }
    return emitEvent(entry, 'hitl.resolved', {
      blocker_id: pending.blocker.blocker_id,
      resolution: 'unknown',
    })
  }

  // A delayed thread/read can still supply missing metadata or an explicit parent.
  function backfillThreadDetails(entry, thread) {
    const { metadata, topology } = threadDetails(thread)
    const addedParent = topology?.parent_instance_id && !entry.details.topology?.parent_instance_id
    if (metadata) entry.details.metadata = { ...metadata, ...entry.details.metadata }
    if (topology) entry.details.topology = { ...topology, ...entry.details.topology }
    if (addedParent) return [{ type: 'topology.linked', instance_id: entry.instance_id, payload: topology }]
    return []
  }

  function applyLatestTurnFromList(entry, result) {
    if (entry.state?.primary_state !== 'idle' || !Array.isArray(result?.data)) return []
    const [latest] = result.data
    if (!text(latest?.id, 128) || (entry.turn && entry.turn !== latest.id)) return []
    const state = turnState(latest)
    if (!state) return []

    entry.turn = latest.id
    entry.state = state
    entry.settled = latest.status !== 'inProgress'
    saveThread(entry, timestamp(latest.completedAt ?? latest.startedAt))
    return [buildSnapshot(entry)]
  }

  function observe(input) {
    const method = input?.method
    const params = input?.params

    // Track descending first-page thread/turns/list queries so we can enrich idle threads.
    if (method === 'thread/turns/list') {
      if (buildRequestKey(input.id) &&
          threads.has(params?.threadId) &&
          !params.cursor &&
          params.sortDirection !== 'asc') {
        pendingTurnListQueries.set(input.id, params.threadId)
      }
      return []
    }

    const queriedThreadId = method ? undefined : pendingTurnListQueries.get(input?.id)
    if (queriedThreadId) pendingTurnListQueries.delete(input.id)

    const result = method ? undefined : input?.result
    const thread = method === 'thread/started' ? params?.thread : result?.thread
    const threadId = thread?.id ?? params?.threadId ?? queriedThreadId
    const instance_id = instance(threadId)
    if (!instance_id) return []

    if (thread && internal(thread.source, thread.threadSource)) {
      ignoredThreads.add(threadId)
      threads.delete(threadId)
    }
    if (ignoredThreads.has(threadId)) return []

    const entry = getOrCreateThread(threadId)
    const updatedAt = timestamp(thread?.updatedAt)
    if (result && entry.state && updatedAt && updatedAt < entry.at) {
      return backfillThreadDetails(entry, thread)
    }

    if (method === 'thread/closed') {
      threads.delete(threadId)
      return [{ type: 'instance.ended', instance_id, payload: { reason: 'exited' } }]
    }

    const status = thread?.status ?? (method === 'thread/status/changed' ? params?.status : undefined)
    if (status?.type === 'notLoaded') {
      if (threads.delete(threadId)) onCoverageLost?.()
      return []
    }

    if (queriedThreadId) return applyLatestTurnFromList(entry, result)
    if (thread || status) {
      return observeThreadStatus(entry, thread, status, method === 'thread/started', updatedAt)
    }
    if (method === 'turn/started' || method === 'turn/completed' || method === 'error') {
      return observeTurnLifecycle(entry, input)
    }
    if (method === 'item/started' || method === 'item/completed' || method === 'thread/compacted') {
      return observeItem(entry, input)
    }
    if (method === 'serverRequest/resolved') return resolveServerRequest(entry, params.requestId)
    return observeServerRequest(entry, input)
  }

  return {
    observe,
    snapshots: () => [...threads.values()].filter(entry => entry.state).map(buildSnapshot),
  }
}
