import { hash, randomUUID } from 'node:crypto'
import { failure, instance, internal, text, threadDetails, timestamp, turnFields, turnState } from './common.js'

const question = 'waitingOnUserInput'
const approval = 'waitingOnApproval'
const approvals = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval'
])

function requestKind(method, params) {
  if (approvals.has(method)) return 'permission_approval'
  if (method === 'item/tool/requestUserInput' && typeof params.isBlocking === 'boolean') {
    return params.isBlocking ? 'user_question' : 'optional'
  }
  if (method === 'mcpServer/elicitation/request') {
    if (params.mode === 'url' || params.mode === 'openai/userVerification') return 'auth_or_trust'
    if (params._meta?.codex_approval_kind) return 'permission_approval'
    if (['form', 'openai/form', 'openaiForm'].includes(params.mode)) return 'user_question'
  }
}

function requestKey(id, method, params) {
  if (typeof id === 'string' || Number.isSafeInteger(id)) return JSON.stringify(id)
  if (id == null && method) {
    return JSON.stringify([method, text(params.turnId), text(params.itemId) ?? text(params.elicitationId)])
  }
}

function finalAnswer(item) {
  if (item?.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer')) {
    return text(item.text)
  }
}

function resetTurn(entry) {
  entry.requests.clear()
  delete entry.flags
  delete entry.answer
}

// One observer per mirrored app-server. It only retains evidence needed for replay.
export function createDaemonObserver({ complete = true, onCoverageLost } = {}) {
  const epoch = randomUUID()
  const gaps = ['background_tasks', 'process_liveness']
  if (!complete) gaps.push('approval_state', 'user_question')
  const threads = new Map()
  const ignored = new Set()
  const queries = new Map()

  function cached(id) {
    return threads.get(id) ?? { id, instance_id: instance(id), requests: new Map(), details: {} }
  }

  function snapshot(entry) {
    const blind_spots = [...gaps]
    if (!entry.turn) blind_spots.push('turn_boundary', 'transient_retry')
    if (entry.details?.topology?.participation && !entry.details.topology.parent_instance_id) {
      blind_spots.push('subagent_topology')
    }
    const payload = {
      lifecycle: 'alive', confidence: 'authoritative', ...entry.details, ...entry.state, blind_spots
    }
    // Each activeFlags category can stand for several concurrent requests.
    const requests = [...entry.requests.values()]
    const blockers = requests.map(r => r.blocker).filter(Boolean)
    const missing = flag => entry.flags?.has(flag) && (!complete || !requests.some(r => r.flag === flag))
    const unknownApproval = missing(approval)
    const unknownQuestion = missing(question)
    if (complete && unknownApproval) blind_spots.push('approval_state')
    if (complete && unknownQuestion) blind_spots.push('user_question')
    if (blockers.length) {
      payload.primary_state = 'waiting_input'
      payload.reason = blockers.at(-1).kind
    } else if (unknownApproval) {
      payload.primary_state = 'waiting_input'
      payload.reason = 'unknown'
    } else if (unknownQuestion) {
      payload.primary_state = 'waiting_input'
      payload.reason = 'user_question'
      payload.confidence = 'inferred'
    }
    if (complete && !unknownApproval && !unknownQuestion && (entry.flags || blockers.length)) {
      payload.pending_blockers = blockers
    }
    return {
      type: 'state.snapshot', instance_id: entry.instance_id, occurred_at: entry.at,
      payload
    }
  }

  function save(entry, at) {
    entry.at = at ?? new Date().toISOString()
    threads.set(entry.id, entry)
  }

  function emit(entry, type, payload) {
    save(entry)
    return [{ type, instance_id: entry.instance_id, payload }]
  }

  function observeStatus(entry, thread, status, start, updatedAt) {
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
      resetTurn(entry)
      if (entry.state?.primary_state !== 'error') entry.state = { primary_state: 'error', reason: 'unknown' }
    } else if (status?.type === 'idle' || start) {
      if (!start && (entry.settled || entry.state?.primary_state === 'error')) return []
      const latest = Array.isArray(thread?.turns) && thread.turns.at(-1)
      // The status broadcast can precede turn/completed on the host's subscription.
      if (start || latest) {
        resetTurn(entry)
        entry.turn = text(latest?.id, 128)
        entry.settled = !!entry.turn && latest.status !== 'inProgress'
      }
      delete entry.flags
      entry.state = turnState(latest) ?? { primary_state: 'idle' }
    } else {
      return []
    }
    save(entry, updatedAt)
    if (!start) return [snapshot(entry)]
    const payload = { ...entry.details, blind_spots: [...gaps] }
    const messages = [{ type: 'instance.started', instance_id: entry.instance_id, occurred_at: entry.at, payload }]
    if (entry.state.primary_state !== 'idle') messages.push(snapshot(entry))
    return messages
  }

  function failed(entry, error) {
    resetTurn(entry)
    const { kind, ...code } = failure(error)
    entry.state = { primary_state: 'error', reason: kind, ...code }
    return emit(entry, 'error.occurred', { kind, ...code, fatal: false })
  }

  function observeTurn(entry, { method, params }) {
    if (method === 'error') {
      if (typeof params.willRetry !== 'boolean') return []
      if (entry.turn && entry.turn !== params.turnId) return []
      if (!params.willRetry) return failed(entry, params.error)
      const { kind, ...code } = failure(params.error)
      entry.state = { primary_state: 'working', reason: 'retrying' }
      return emit(entry, 'retry.started', code)
    }
    const turn = params.turn
    if (!text(turn?.id, 128)) return []
    const payload = turnFields(turn.id)
    if (method === 'turn/started') {
      if (entry.turn === turn.id) return []
      resetTurn(entry)
      entry.turn = turn.id
      entry.settled = false
      entry.state = { primary_state: 'working', reason: 'running' }
      return emit(entry, 'turn.started', payload)
    }
    if (entry.turn && (entry.turn !== turn.id || entry.settled)) return []
    if (!['completed', 'interrupted', 'failed'].includes(turn.status)) return []
    const last = Array.isArray(turn.items) && turn.items.findLast(finalAnswer)
    const answer = finalAnswer(last) ?? entry.answer
    entry.turn = turn.id
    entry.settled = true
    if (turn.status === 'failed') return failed(entry, turn.error)
    resetTurn(entry)
    if (turn.status === 'interrupted') {
      entry.state = { primary_state: 'idle', reason: 'user_interrupted' }
      return emit(entry, 'turn.interrupted', payload)
    }
    entry.state = { primary_state: 'finished', reason: 'turn_completed' }
    if (answer) payload.last_assistant_excerpt = answer
    return emit(entry, 'turn.ended', payload)
  }

  function updateChildren(parent, tool, receivers) {
    const messages = []
    for (const child of receivers) {
      const instance_id = instance(child)
      if (tool === 'spawnAgent') {
        const target = cached(child)
        if (target.details.topology?.parent_instance_id) continue
        const link = { parent_instance_id: parent, link_confidence: 'explicit' }
        target.details.topology = { ...target.details.topology, ...link }
        threads.set(child, target)
        messages.push({ type: 'topology.linked', instance_id, payload: link })
      } else if (tool === 'closeAgent') {
        threads.delete(child)
        messages.push({ type: 'instance.ended', instance_id, payload: { reason: 'exited' } })
      }
    }
    return messages
  }

  function observeItem(entry, { method, params }) {
    const { instance_id } = entry
    const { turnId } = params
    const item = method === 'thread/compacted' ? { type: 'contextCompaction' } : params.item
    if (!text(item?.type) || entry.settled || (entry.turn && entry.turn !== turnId)) return []
    const retrying = entry.state?.reason === 'retrying'
    if (retrying || entry.state?.primary_state !== 'working') entry.state = { primary_state: 'working' }
    const started = method === 'item/started'
    const collab = item.type === 'collabAgentToolCall'
    if (item.type === 'contextCompaction') {
      entry.state = { primary_state: 'working', reason: started ? 'compacting' : 'running' }
      return emit(entry, started ? 'compact.started' : 'compact.ended', {})
    }
    const isChild = id => instance(id) && id !== entry.id && !ignored.has(id)
    const receivers = collab && Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds.filter(isChild) : []
    if (collab && item.tool === 'wait') {
      entry.state = { primary_state: 'working', reason: started ? 'waiting_subagent' : 'running' }
      const payload = receivers.length ? { child_instance_ids: receivers.map(instance) } : {}
      return emit(entry, started ? 'subagent_wait.started' : 'subagent_wait.ended', payload)
    }
    if (!started && finalAnswer(item)) entry.answer = item.text
    const payload = turnFields(turnId)
    if (['commandExecution', 'fileChange', 'webSearch'].includes(item.type)) payload.tool_name = item.type
    if (['collabAgentToolCall', 'mcpToolCall', 'dynamicToolCall'].includes(item.type) && text(item.tool)) {
      payload.tool_name = item.tool
    }
    const messages = emit(entry, 'turn.activity', payload)
    if (retrying) messages.unshift({ type: 'retry.ended', instance_id, payload: {} })
    // V2 emits both item phases for a single successful spawn. The kind identifies it.
    if (item.type === 'subAgentActivity' && item.kind === 'started' && isChild(item.agentThreadId)) {
      messages.push(...updateChildren(instance_id, 'spawnAgent', [item.agentThreadId]))
    }
    if (collab && !started && item.status === 'completed') {
      messages.push(...updateChildren(instance_id, item.tool, receivers))
    }
    return messages
  }

  function observeRequest(entry, { id, method, params }) {
    const kind = requestKind(method, params)
    if (!kind) return []
    const key = requestKey(id, method, params)
    if (!key || entry.requests.has(key)) return []
    const flag = method === 'item/tool/requestUserInput' ? question : approval
    if (kind === 'optional') {
      entry.requests.set(key, { flag })
      save(entry)
      return entry.flags?.has(question) ? [snapshot(entry)] : []
    }
    const blocker_id = 'codex:' + hash('sha256', JSON.stringify([epoch, entry.id, key]))
    const blocker = { kind, blocker_id }
    entry.state ??= { primary_state: 'working' }
    entry.requests.set(key, { flag, blocker })
    return emit(entry, 'hitl.requested', blocker)
  }

  function resolveRequest(entry, requestId) {
    const key = requestKey(requestId)
    const pending = entry.requests.get(key)
    if (!pending) return []
    entry.requests.delete(key)
    entry.flags?.delete(pending.flag)
    if (!pending.blocker) {
      save(entry)
      return []
    }
    return emit(entry, 'hitl.resolved', { blocker_id: pending.blocker.blocker_id, resolution: 'unknown' })
  }

  // A delayed thread/read can still supply missing metadata or an explicit parent.
  function backfill(entry, thread) {
    const { metadata, topology } = threadDetails(thread)
    const addedParent = topology?.parent_instance_id && !entry.details.topology?.parent_instance_id
    if (metadata) entry.details.metadata = { ...metadata, ...entry.details.metadata }
    if (topology) entry.details.topology = { ...topology, ...entry.details.topology }
    if (addedParent) return [{ type: 'topology.linked', instance_id: entry.instance_id, payload: topology }]
    return []
  }

  function latestTurn(entry, result) {
    if (entry.state?.primary_state !== 'idle' || !Array.isArray(result?.data)) return []
    const [latest] = result.data
    if (!text(latest?.id, 128) || (entry.turn && entry.turn !== latest.id)) return []
    const state = turnState(latest)
    if (!state) return []
    entry.turn = latest.id
    entry.state = state
    entry.settled = latest.status !== 'inProgress'
    save(entry, timestamp(latest.completedAt ?? latest.startedAt))
    return [snapshot(entry)]
  }

  function observe(input) {
    const method = input?.method
    const params = input?.params
    if (method === 'thread/turns/list') {
      if (requestKey(input.id) && threads.has(params?.threadId) && !params.cursor && params.sortDirection !== 'asc') {
        queries.set(input.id, params.threadId)
      }
      return []
    }
    const queryThread = method ? undefined : queries.get(input?.id)
    if (queryThread) queries.delete(input.id)
    const result = method ? undefined : input?.result
    const thread = method === 'thread/started' ? params?.thread : result?.thread
    const id = thread?.id ?? params?.threadId ?? queryThread
    const instance_id = instance(id)
    if (!instance_id) return []
    if (thread && internal(thread.source, thread.threadSource)) {
      ignored.add(id)
      threads.delete(id)
    }
    if (ignored.has(id)) return []
    const entry = cached(id)
    const updatedAt = timestamp(thread?.updatedAt)
    if (result && entry.state && updatedAt && updatedAt < entry.at) return backfill(entry, thread)
    if (method === 'thread/closed') {
      threads.delete(id)
      return [{ type: 'instance.ended', instance_id, payload: { reason: 'exited' } }]
    }
    const status = thread?.status ?? (method === 'thread/status/changed' && params?.status)
    if (status?.type === 'notLoaded') {
      if (threads.delete(id)) onCoverageLost?.()
      return []
    }

    if (queryThread) return latestTurn(entry, result)
    if (thread || status) return observeStatus(entry, thread, status, method === 'thread/started', updatedAt)
    if (method === 'turn/started' || method === 'turn/completed' || method === 'error') {
      return observeTurn(entry, input)
    }
    if (method === 'item/started' || method === 'item/completed' || method === 'thread/compacted') {
      return observeItem(entry, input)
    }
    if (method === 'serverRequest/resolved') return resolveRequest(entry, params.requestId)
    return observeRequest(entry, input)
  }

  return { observe, snapshots: () => [...threads.values()].filter(entry => entry.state).map(snapshot) }
}
