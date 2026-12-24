import { fingerprint } from '../process.js'
import { createPersistent } from '../transport.js'
import { createPiObserver } from './pi/observer.js'
import { isMonitorDisabled } from './shared.js'

export { createPiObserver }

// turn_end and agent_before_settle build editable boundary contexts in pi.
// Observe the finalized messages and tools without activating those hooks.
const EVENTS = new Set([
  'session_start', 'session_shutdown', 'session_info_changed', 'model_select',
  'agent_start', 'agent_end', 'agent_settled', 'turn_start',
  'message_start', 'message_update', 'message_end',
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end',
  'session_before_compact', 'session_compact', 'session_compact_failed',
  'ui_prompt_start', 'ui_prompt_end',
])

// pi reloads modules without a cache. Its SessionManager survives /reload.
const handoff = Symbol.for('agent-monitor.pi.reload')
const sessions = Symbol.for('agent-monitor.pi.sessions')

// Hosts with a session subscription can supply evidence unavailable to the
// extension. Native extension events already have a single owner.
export function observePiSession(sessionId, event) {
  if (!event || EVENTS.has(event.type) || event.type === 'process_shared') return
  return globalThis[sessions]?.get(sessionId)?.(event)
}

export default function piExtension(pi) {
  if (isMonitorDisabled()) return
  const active = globalThis[sessions] ??= new Map()
  let observer
  let connection
  let manager
  let sessionId

  // Other sessions need an update only when the process switches between one and two sessions.
  function updateSoleSessionSharing(shared) {
    if (active.size !== 1) return
    const [notify] = active.values()
    notify({ type: 'process_shared', shared })
  }

  function start(event, ctx) {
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
    // A fresh session sends instance.started after the initial sync.
    // An existing session joins through the sync itself.
    let includeSnapshot = opening.type === 'state.snapshot'
    connection = createPersistent(observer.source, {
      syncBatch: () => ({ snapshots: includeSnapshot ? observer.snapshots() : [], scope: 'full' }),
      defaultBlindSpots: observer.defaultBlindSpots,
    })
    if (!includeSnapshot) connection.send(opening)
    includeSnapshot = true
    updateSoleSessionSharing(true)
    active.set(sessionId, handle)
  }

  function stop() {
    for (const unsubscribe of subscriptions) {
      if (typeof unsubscribe === 'function') unsubscribe()
    }
    if (active.get(sessionId) === handle) {
      active.delete(sessionId)
      updateSoleSessionSharing(false)
    }
    return connection?.close()
  }

  function handle(event, ctx) {
    let shutdown = event?.type === 'session_shutdown'
    try {
      if (event.type === 'session_start') return start(event, ctx)
      if (connection && shutdown && event.reason === 'reload') {
        const reloads = globalThis[handoff] ??= new WeakMap()
        reloads.set(manager, observer.snapshots()[0])
      }
      const messages = connection ? observer.observe(event) : []
      for (const message of messages) {
        const { type, payload } = message
        if (type === 'instance.ended' || payload.fatal || payload.lifecycle === 'ended') shutdown = true
        connection.send(message)
      }
    } catch {
      // Stale contexts and unavailable monitoring must be invisible to pi.
    }
    if (shutdown) return stop()
  }

  const subscriptions = [...EVENTS].map(type => pi.on(type, handle))
}
