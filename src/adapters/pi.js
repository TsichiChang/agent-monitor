import { fingerprint } from '../process.js'
import { createPersistent } from '../transport.js'
import { createPiObserver } from './pi/observer.js'

export { createPiObserver }

// turn_end and agent_before_settle build editable boundary contexts in pi.
// Observe the finalized messages and tools without activating those hooks.
const events = [
  'session_start', 'session_shutdown', 'session_info_changed', 'model_select',
  'agent_start', 'agent_end', 'agent_settled', 'turn_start',
  'message_start', 'message_update', 'message_end',
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end',
  'session_before_compact', 'session_compact', 'session_compact_failed',
  'ui_prompt_start', 'ui_prompt_end',
]

// pi reloads modules without a cache. Its SessionManager survives /reload.
const handoff = Symbol.for('agent-monitor.pi.reload')
const sessions = Symbol.for('agent-monitor.pi.sessions')

// Hosts with a session subscription can supply evidence unavailable to the
// extension. Native extension events already have a single owner.
export function observePiSession(sessionId, event) {
  if (!event || events.includes(event.type) || event.type === 'process_shared') return
  return globalThis[sessions]?.get(sessionId)?.(event)
}

export default function piExtension(pi) {
  if (['1', 'true'].includes(process.env.AGENT_MONITOR_DISABLED)) return
  let observer
  let connection
  let manager
  let sessionId

  function handle(event, ctx) {
    const active = globalThis[sessions] ??= new Map()
    let shutdown = event?.type === 'session_shutdown'
    try {
      if (event.type === 'session_start') {
        manager = ctx.sessionManager
        sessionId = manager.getSessionId()
        if (!sessionId || active.has(sessionId)) return
        const previous = globalThis[handoff]?.get(manager)
        globalThis[handoff]?.delete(manager)
        observer = createPiObserver({
          pid: process.pid, sessionId, process: fingerprint(process.pid, active.size > 0),
          mode: ctx.mode, hasUI: ctx.hasUI, cwd: ctx.cwd, title: manager.getSessionName?.(), model: ctx.model,
        })
        if (!observer) return
        const [opening] = observer.observe({
          ...event, isIdle: ctx.isIdle?.(), hasPendingMessages: ctx.hasPendingMessages?.(), previous,
        })
        // Fresh sessions begin with the live event. Existing sessions join in
        // the initial sync batch, including a handoff from /reload.
        let live = opening.type === 'state.snapshot'
        connection = createPersistent(observer.source, {
          snapshots: () => live ? observer.snapshots() : [],
          defaultBlindSpots: observer.defaultBlindSpots,
        })
        if (!live) connection.send(opening)
        live = true
        if (active.size === 1) active.values().next().value({ type: 'process_shared', shared: true })
        active.set(sessionId, handle)
      } else if (connection) {
        if (event.type === 'session_shutdown' && event.reason === 'reload') {
          const reloads = globalThis[handoff] ??= new WeakMap()
          reloads.set(manager, observer.snapshots()[0])
        }
        for (const message of observer.observe(event)) {
          if (message.type === 'instance.ended' || message.payload.fatal || message.payload.lifecycle === 'ended') {
            shutdown = true
          }
          connection.send(message)
        }
      }
    } catch {
      // Stale contexts and unavailable monitoring must be invisible to pi.
    }
    if (shutdown) {
      for (const unsubscribe of subscriptions) {
        if (typeof unsubscribe === 'function') unsubscribe()
      }
      if (active.get(sessionId) === handle) {
        active.delete(sessionId)
        if (active.size === 1) active.values().next().value({ type: 'process_shared', shared: false })
      }
      return connection?.close()
    }
  }

  const subscriptions = events.map(type => pi.on(type, handle))
}
