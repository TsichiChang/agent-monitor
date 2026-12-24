// DSH Web and Desktop Cordis plugin. Subscribe only to notifications, never to
// the approval or question waterfalls (where returning a value is a decision).
import { createPersistent } from '../transport.js'
import { isMonitorDisabled, prefixed, text } from './shared.js'
import catalog from '../harnesses.json' with { type: 'json' }

export const name = 'agent-monitor-dsh'
export const inject = ['agents', 'typertGateway', 'profileContext']

const requests = new Map([
  ['approval/request', 'permission_approval'],
  ['user-questions/request', 'user_question'],
])
const now = () => new Date().toISOString()

function topology(header, idOf, instanceId) {
  const source = idOf(header?.parentSession)
  const parent = source !== instanceId ? source : undefined
  // A subagent can inherit history too. Only this relationship groups work.
  if (header?.origin === 'subagent') {
    return parent ? { parent_instance_id: parent, link_confidence: 'explicit' } : undefined
  }
  // Current forks omit parentSession. Older headers can identify the source.
  if (parent) return { forked_from: parent, link_confidence: 'explicit' }
  if (header?.isSeeded === true) return { role: 'fork' }
}

function track(agent, idOf) {
  const { id, header } = agent.session
  const instance_id = idOf(id)
  if (!instance_id) return
  const identity = {
    metadata: { cwd: text(header?.cwd), completion_read: false },
    topology: topology(header, idOf, instance_id),
  }
  return {
    instance_id, identity, session: agent.session, occurred_at: now(), blockers: new Map(),
    state: agent.status === 'running' ? 'working' : 'idle',
    reason: agent.status === 'running' ? 'running' : 'initialized',
  }
}

// Retain only the latest facts for reattachment, including the original event
// time so restarting the monitor cannot create a fresh completion reminder.
function snapshot(row) {
  const pending = [...row.blockers.values()]
  return {
    type: 'state.snapshot', instance_id: row.instance_id, occurred_at: row.occurred_at,
    payload: {
      ...row.identity, lifecycle: 'alive', pending_blockers: pending,
      primary_state: pending.length ? 'waiting_input' : row.state,
      reason: pending[0]?.kind ?? row.reason,
    },
  }
}

export function apply(ctx) {
  if (isMonitorDisabled()) return
  // The two profiles may open the same stored session. Scope the entire
  // instance tree to its client while preserving existing Web IDs.
  const profile = ctx.profileContext?.name ?? 'web'
  const harness = catalog.find(entry => entry.dshProfile === profile)?.id ?? 'dsh'
  const idOf = id => prefixed(harness + ':', id)
  const active = new Map()
  let channel

  function send(row, type, payload = {}) {
    row.occurred_at = now()
    channel?.send({ type, instance_id: row.instance_id, occurred_at: row.occurred_at, payload })
  }

  function attach(agent) {
    const row = track(agent, idOf)
    if (!row || active.get(agent.id)?.session === agent.session) return
    active.set(agent.id, row)
    if (channel) {
      send(row, 'instance.started', row.identity)
      if (row.state === 'working') send(row, 'turn.started')
    }
  }

  function detach(agent) {
    const row = active.get(agent.id)
    if (!row || row.session !== agent.session) return
    active.delete(agent.id)
    send(row, 'instance.ended', { reason: 'exited' })
  }

  function settle(row, turn, kind) {
    if (row.turn !== undefined && turn < row.turn) return
    if (row.turn === turn && row.state !== 'working') return
    row.turn = turn
    row.blockers.clear()
    if (kind === 'completed') {
      row.state = 'finished'
      row.reason = 'turn_completed'
      send(row, 'turn.ended', { turn_id: String(turn), metadata: row.identity.metadata })
    } else if (kind === 'aborted') {
      row.state = 'idle'
      row.reason = 'user_interrupted'
      send(row, 'turn.interrupted', { turn_id: String(turn) })
    } else {
      row.state = 'error'
      row.reason = kind === 'error' ? 'runtime_error' : 'unknown'
      send(row, 'error.occurred', { kind: row.reason })
    }
  }

  function observe(session, event) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    const row = active.get(session.id)
    if (!row || row.session !== session) return
    if (event.seq < session.firstLiveSeq) return
    const { turn, reason } = event.data
    if (event.type === 'turn/start') {
      row.turn = turn
      row.state = 'working'
      row.reason = 'running'
      row.identity.metadata.completion_read = false
      send(row, 'turn.started', { turn_id: String(turn), metadata: row.identity.metadata })
    } else if (reason.kind !== 'interrupted' && reason.kind !== 'forked') {
      // Recovery and fork markers close historical turns, not live work.
      settle(row, turn, reason.kind)
    }
  }

  function confirmRead(record) {
    const row = active.get(record.sessionId)
    if (!row || row.state !== 'finished' || row.identity.metadata.completion_read) return
    if (record.failed || record.manualUnread || !row.turn ||
        record.completedTurn !== row.turn || record.readTurn !== row.turn) return
    row.identity.metadata.completion_read = true
    // Keep the original completion time and generation across acknowledgements.
    channel.send(snapshot(row))
  }

  async function followReads(status, signal) {
    for await (const frame of status.follow(signal)) {
      if (signal.aborted) return
      if (frame.type === 'baseline') frame.items.forEach(confirmRead)
      if (frame.type === 'changed') confirmRead(frame.state)
    }
  }

  // DSH exposes only agent ID and event name, with no per-request ID or change
  // notification. A blocker stays live until the last request of its kind ends.
  function sample() {
    if (!active.size) return
    const pending = new Map()
    for (const { agentId, event } of ctx.typertGateway.getPendingRemoteEvents()) {
      const kind = requests.get(event)
      const row = active.get(agentId)
      if (!kind || !row || row.state !== 'working') continue
      if (!pending.has(row)) pending.set(row, new Set())
      pending.get(row).add(kind)
    }
    for (const row of active.values()) {
      const kinds = pending.get(row)
      for (const kind of kinds ?? []) {
        if (row.blockers.has(kind)) continue
        const blocker = { blocker_id: kind, kind }
        row.blockers.set(kind, blocker)
        send(row, 'hitl.requested', blocker)
      }
      for (const kind of row.blockers.keys()) {
        if (kinds?.has(kind)) continue
        row.blockers.delete(kind)
        send(row, 'hitl.resolved', { blocker_id: kind })
      }
    }
  }

  // A synchronous throw in an agent/created listener can veto creation.
  // Contain observation failures, including a temporarily unavailable gateway.
  function safely(callback) {
    return (...args) => { try { callback(...args) } catch {} }
  }

  const attachInitial = safely(attach)
  const bootstrap = safely(() => {
    for (const agent of ctx.agents.list()) attachInitial(agent)
  })
  bootstrap()
  const refresh = safely(sample)
  refresh()
  channel = createPersistent({
    harness, source_kind: 'extension', adapter_id: harness + '-' + process.pid,
  }, {
    syncBatch: () => ({ snapshots: Array.from(active.values(), snapshot), scope: 'full' }),
    defaultBlindSpots: ['background_tasks', 'transient_retry', 'process_liveness'],
  })
  ctx.effect(() => {
    const timer = setInterval(refresh, 250).unref()
    return async () => {
      clearInterval(timer)
      for (const row of active.values()) send(row, 'instance.ended', { reason: 'exited' })
      active.clear()
      await channel.close()
    }
  }, 'agent-monitor: DSH observation')
  ctx.on('agent/created', safely(({ agent }) => attach(agent)))
  ctx.on('agent/disposed', safely(({ agent }) => detach(agent)))
  ctx.on('session/event', safely(observe))
  // Optional on older hosts. Observe the same stream as the client, never mark().
  ctx.inject?.(['sessionStatus'], scope => {
    scope.effect(() => {
      const controller = new AbortController()
      void followReads(scope.sessionStatus, controller.signal).catch(() => {})
      return () => controller.abort()
    }, 'agent-monitor: DSH read confirmations')
  })
  ctx.on('agent/error', safely(({ agent, turn }) => {
    const row = active.get(agent.id)
    if (row?.session === agent.session) settle(row, turn, 'error')
  }))
}
