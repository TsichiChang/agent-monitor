import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { encodeFrame } from './wire.js'
import { createOutbox } from './transport/outbox.js'

const MAX_HOOK_TIMEOUT_MS = 200
const CONNECT_TIMEOUT_MS = 20
const CLOSE_TIMEOUT_MS = 50
const MIN_RETRY_DELAY_MS = 250
const MAX_RETRY_DELAY_MS = 5000
const MIN_HEARTBEAT_MS = 1000
const CONNECTION_CONTROL_EVENTS = new Set(['adapter.hello', 'adapter.heartbeat', 'adapter.bye'])

export function socketPath(env = process.env) {
  if (env.AGENT_MONITOR_SOCKET) return env.AGENT_MONITOR_SOCKET
  return env.XDG_RUNTIME_DIR
    ? join(env.XDG_RUNTIME_DIR, 'agent-monitor/ingest.sock')
    : join(env.HOME || homedir(), '.agent-monitor/ingest.sock')
}

function isValidSocketPath(path) {
  const maxBytes = process.platform === 'darwin' ? 104 : 108
  return typeof path === 'string' &&
    isAbsolute(path) &&
    !path.includes('\0') &&
    Buffer.byteLength(path) < maxBytes
}

function canSendTo(path) {
  const disabled = process.env.AGENT_MONITOR_DISABLED
  return disabled !== '1' && disabled !== 'true' && isValidSocketPath(path)
}

function encodeMessage(source, message, seq) {
  if (!source || !message) return null
  const { adapter_id, harness, source_kind } = source
  const { type, instance_id, payload, occurred_at = new Date().toISOString() } = message
  return encodeFrame({
    protocol_version: '1.0',
    event_id: randomUUID(),
    adapter_id,
    harness,
    source_kind,
    occurred_at,
    seq,
    type,
    instance_id,
    payload,
  })
}

export async function listen(core, options = {}) {
  const { path = socketPath() } = options
  if (!isValidSocketPath(path)) throw new Error(`Invalid Unix socket path: ${path}`)
  const isManagedPath = options.path === undefined && !process.env.AGENT_MONITOR_SOCKET
  const { listenAt } = await import('./transport/endpoint.js')
  return listenAt(core, path, isManagedPath)
}

export async function sendOnce(source, messages, { path = socketPath(), timeoutMs = 50 } = {}) {
  if (!canSendTo(path) || timeoutMs <= 0) return

  const deadline = performance.now() + Math.min(timeoutMs, MAX_HOOK_TIMEOUT_MS)
  const remainingMs = () => Math.max(0, Math.floor(deadline - performance.now()))
  let socket

  try {
    // A stateless Hook can identify its request across calls using only the source ID.
    const scope = messages[0]?.sourceScope
    if (source?.source_kind === 'hook' && scope) {
      source = { ...source, adapter_id: `${source.adapter_id}-${scope}` }
    }

    const isSyncBatch = messages.some(message => message?.type === 'adapter.sync_start')
    let lines = ''
    for (const message of messages) {
      if (CONNECTION_CONTROL_EVENTS.has(message?.type)) continue
      const line = encodeMessage(source, message)
      if (!line && isSyncBatch) return
      lines += line ?? ''
      if (!remainingMs()) return
    }
    if (!lines) return

    socket = createConnection(path)
    await once(socket, 'connect', {
      signal: AbortSignal.timeout(Math.min(CONNECT_TIMEOUT_MS, remainingMs())),
    })
    if (!remainingMs()) return

    socket.end(lines)
    await once(socket, 'finish', { signal: AbortSignal.timeout(remainingMs()) })
  } catch {
    // Hook failures must stay invisible to the harness.
  } finally {
    socket?.destroy()
  }
}

export function createPersistent(source, {
  path = socketPath(),
  snapshots = () => [],
  snapshotScope,
  defaultBlindSpots,
  heartbeatMs = 10_000,
  canHeartbeat = () => true,
} = {}) {
  if (!canSendTo(path)) return { send() {}, sync() {}, async close() {} }

  const epoch = randomUUID()
  const interval_ms = Math.max(MIN_HEARTBEAT_MS, Math.trunc(heartbeatMs))

  let socket
  let outbox
  let online = false
  let retryTimer
  let heartbeatTimer
  let pendingBatch
  let droppedCount = 0
  let retryDelayMs = MIN_RETRY_DELAY_MS
  let seq = 0
  let closePromise

  function writeMessage(message) {
    if (!online || !socket.writable) return false
    const line = encodeMessage(source, message, ++seq)
    if (!line) return false
    return outbox.write(message, line)
  }

  function sync(messages, scope = 'full', reason = 'resync') {
    if (!online || closePromise) return
    try {
      if (messages === undefined) {
        messages = snapshots()
        // Never promote a partial scan to a full one on bootstrap or reconnect.
        if (snapshotScope?.() === 'partial') scope = 'partial'
      }
    } catch {
      return
    }
    if (!Array.isArray(messages)) return

    const header = { sync_id: randomUUID(), scope, reason }
    pendingBatch = undefined
    if (!writeMessage({ type: 'adapter.sync_start', payload: header })) return
    flushSyncBatch({ header, messages, index: 0 })
  }

  // Pause at the next unsent snapshot. Live events can still use the outbox.
  function flushSyncBatch(batch) {
    const { header, messages } = batch
    pendingBatch = undefined
    while (batch.index < messages.length) {
      if (socket.writableNeedDrain) {
        pendingBatch = batch
        return
      }
      const message = messages[batch.index++]
      if (message?.type !== 'state.snapshot') return
      const payload = { ...message.payload, sync_id: header.sync_id }
      if (!writeMessage({ ...message, payload })) return
    }
    writeMessage({ type: 'adapter.sync_end', payload: { ...header, snapshot_count: batch.index } })
  }

  function sendBye() {
    outbox.end(encodeMessage(source, { type: 'adapter.bye', payload: {} }, ++seq))
  }

  function close() {
    if (closePromise) return closePromise
    clearTimeout(retryTimer)
    clearInterval(heartbeatTimer)

    if (!online || !socket.writable) {
      socket.destroy()
      closePromise = Promise.resolve()
      return closePromise
    }

    closePromise = new Promise(resolve => {
      const limit = setTimeout(() => socket.destroy(), CLOSE_TIMEOUT_MS)
      socket.once('close', () => {
        clearTimeout(limit)
        resolve()
      })
      if (!pendingBatch) sendBye()
    })
    return closePromise
  }

  function startSession(reason) {
    online = true
    writeMessage({
      type: 'adapter.hello',
      payload: {
        connection_mode: 'persistent',
        adapter_epoch: epoch,
        default_blind_spots: defaultBlindSpots,
      },
    })
    sync(undefined, 'full', reason)
  }

  function handleDrain(needsResync) {
    if (needsResync && !closePromise) return sync()
    if (!pendingBatch) return
    flushSyncBatch(pendingBatch)
    if (closePromise && !pendingBatch) sendBye()
  }

  function sendHeartbeat() {
    if (socket.writableNeedDrain || !canHeartbeat()) return
    const payload = { interval_ms, dropped_count: droppedCount }
    if (writeMessage({ type: 'adapter.heartbeat', payload })) droppedCount = 0
  }

  function connect(isInitial = false) {
    socket = createConnection(path).unref()
    outbox = createOutbox(socket, () => { droppedCount++ }, handleDrain)
    socket.on('error', () => socket.destroy())

    socket.once('close', () => {
      online = false
      pendingBatch = undefined
      clearInterval(heartbeatTimer)
      if (closePromise) return
      const jitter = 0.8 + Math.random() * 0.4
      retryTimer = setTimeout(connect, retryDelayMs * jitter).unref()
      retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2)
    })

    socket.once('connect', () => {
      retryDelayMs = MIN_RETRY_DELAY_MS
      if (closePromise) return
      if (!isInitial) startSession('reconnect')
      heartbeatTimer = setInterval(sendHeartbeat, interval_ms).unref()
    })

    // Queue startup before returning so a short-lived client can send and close immediately.
    if (isInitial) startSession('bootstrap')
  }

  connect(true)
  return {
    send: message => !closePromise && writeMessage(message),
    sync,
    close,
  }
}
