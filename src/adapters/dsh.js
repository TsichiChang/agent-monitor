// DSH Web and Desktop Cordis plugin. Subscribe only to notifications, never to
// the approval or question waterfalls (where returning a value is a decision).
import { createPersistent } from '../transport.js'
import { prefixed, text } from './text.js'
import catalog from '../harnesses.json' with { type: 'json' }

export const name = 'agent-monitor-dsh'
export const inject = ['agents', 'typertGateway', 'profileContext']

const requests = new Map([
  ['approval/request', 'permission_approval'],
  ['user-questions/request', 'user_question'],
])
const now = () => new Date().toISOString()

function track(agent, idOf) {
  const { id, header } = agent.session
  const instance_id = idOf(id)
  if (!instance_id) return
  const parent = header?.origin === 'subagent' && idOf(header.parentSession)
  const identity = {
    metadata: { cwd: text(header?.cwd) },
    topology: parent ? { parent_instance_id: parent, link_confidence: 'explicit' } : undefined,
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
  if (['1', 'true'].includes(process.env.AGENT_MONITOR_DISABLED)) return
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
      send(row, 'turn.ended', { turn_id: String(turn) })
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
    const { turn, reason } = event.data
    if (event.type === 'turn/start') {
      row.turn = turn
      row.state = 'working'
      row.reason = 'running'
      send(row, 'turn.started', { turn_id: String(turn) })
    } else if (reason.kind !== 'interrupted' && reason.kind !== 'forked') {
      // Recovery and fork markers close historical turns, not live work.
      settle(row, turn, reason.kind)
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
    snapshots: () => Array.from(active.values(), snapshot),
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
  ctx.on('agent/error', safely(({ agent, turn }) => {
    const row = active.get(agent.id)
    if (row?.session === agent.session) settle(row, turn, 'error')
  }))
}
