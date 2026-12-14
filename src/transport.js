import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { encodeFrame } from './wire.js'
import { createOutbox } from './transport/outbox.js'

export function socketPath(env = process.env) {
  if (env.AGENT_MONITOR_SOCKET) return env.AGENT_MONITOR_SOCKET
  return env.XDG_RUNTIME_DIR
    ? join(env.XDG_RUNTIME_DIR, 'agent-monitor/ingest.sock')
    : join(env.HOME || homedir(), '.agent-monitor/ingest.sock')
}

function validPath(path) {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') &&
    Buffer.byteLength(path) < (process.platform === 'darwin' ? 104 : 108)
}

export async function listen(core, options = {}) {
  const { path = socketPath() } = options
  if (!validPath(path)) throw new Error(`Invalid Unix socket path: ${path}`)
  const managed = options.path === undefined && !process.env.AGENT_MONITOR_SOCKET
  const { listenAt } = await import('./transport/endpoint.js')
  return listenAt(core, path, managed)
}

function encode(source, message, seq) {
  if (!source || !message) return null
  const { adapter_id, harness, source_kind } = source
  const { type, instance_id, payload, occurred_at = new Date().toISOString() } = message
  return encodeFrame({
    protocol_version: '1.0', event_id: randomUUID(), adapter_id, harness, source_kind,
    occurred_at, seq, type, instance_id, payload,
  })
}

function canSend(path) {
  const disabled = process.env.AGENT_MONITOR_DISABLED
  return disabled !== '1' && disabled !== 'true' && validPath(path)
}

export async function sendOnce(source, messages, { path = socketPath(), timeoutMs = 50 } = {}) {
  if (!canSend(path) || timeoutMs <= 0) return
  const deadline = performance.now() + Math.min(timeoutMs, 200)
  const remaining = () => Math.max(0, Math.floor(deadline - performance.now()))
  let socket
  try {
    // A stateless Hook can identify its request across calls using only the source ID.
    const scope = messages[0]?.sourceScope
    if (source?.source_kind === 'hook' && scope) source = { ...source, adapter_id: source.adapter_id + '-' + scope }
    const batch = messages.some(message => message?.type === 'adapter.sync_start')
    let lines = ''
    for (const message of messages) {
      if (['adapter.hello', 'adapter.heartbeat', 'adapter.bye'].includes(message?.type)) continue
      const line = encode(source, message)
      if (!line && batch) return
      lines += line ?? ''
      if (!remaining()) return
    }
    if (!lines) return
    socket = createConnection(path)
    await once(socket, 'connect', { signal: AbortSignal.timeout(Math.min(20, remaining())) })
    if (!remaining()) return
    socket.end(lines)
    await once(socket, 'finish', { signal: AbortSignal.timeout(remaining()) })
  } catch {
    // Hook failures must stay invisible to the harness.
  } finally {
    socket?.destroy()
  }
}

export function createPersistent(source, {
  path = socketPath(), snapshots = () => [], defaultBlindSpots, heartbeatMs = 10000,
  canHeartbeat = () => true,
} = {}) {
  if (!canSend(path)) return { send() {}, sync() {}, async close() {} }
  const epoch = randomUUID()
  const interval_ms = Math.max(1000, Math.trunc(heartbeatMs))
  let socket
  let online = false
  let retry
  let heartbeat
  let outbox
  let pendingBatch
  let dropped = 0
  let delay = 250
  let seq = 0
  let closed

  function send(message) {
    if (!online || !socket.writable) return false
    const line = encode(source, message, ++seq)
    if (!line) return false
    return outbox.write(message, line)
  }

  function sync(messages, scope = 'full', reason = 'resync') {
    if (!online || closed) return
    try {
      if (messages === undefined) messages = snapshots()
    } catch {
      return
    }
    if (!Array.isArray(messages)) return
    const header = { sync_id: randomUUID(), scope, reason }
    pendingBatch = undefined
    if (!send({ type: 'adapter.sync_start', payload: header })) return
    sendBatch({ header, messages, index: 0 })
  }

  // Pause at the next unsent snapshot. Live events can still use the outbox.
  function sendBatch(batch) {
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
      if (!send({ ...message, payload })) return
    }
    send({ type: 'adapter.sync_end', payload: { ...header, snapshot_count: batch.index } })
  }

  function finish() {
    outbox.end(encode(source, { type: 'adapter.bye', payload: {} }, ++seq))
  }

  function close() {
    if (closed) return closed
    clearTimeout(retry)
    clearInterval(heartbeat)
    if (!online || !socket.writable) {
      socket.destroy()
      closed = Promise.resolve()
      return closed
    }
    closed = new Promise(resolve => {
      const limit = setTimeout(() => socket.destroy(), 50)
      socket.once('close', () => {
        clearTimeout(limit)
        resolve()
      })
      if (!pendingBatch) finish()
    })
    return closed
  }

  function start(reason) {
    online = true
    send({
      type: 'adapter.hello',
      payload: { connection_mode: 'persistent', adapter_epoch: epoch, default_blind_spots: defaultBlindSpots },
    })
    sync(undefined, 'full', reason)
  }

  function drained(dirty) {
    if (dirty && !closed) return sync()
    if (!pendingBatch) return
    sendBatch(pendingBatch)
    if (closed && !pendingBatch) finish()
  }

  function sendHeartbeat() {
    if (socket.writableNeedDrain || !canHeartbeat()) return
    const payload = { interval_ms, dropped_count: dropped }
    if (send({ type: 'adapter.heartbeat', payload })) dropped = 0
  }

  function connect(initial = false) {
    socket = createConnection(path).unref()
    outbox = createOutbox(socket, () => { dropped++ }, drained)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      online = false
      pendingBatch = undefined
      clearInterval(heartbeat)
      if (closed) return
      retry = setTimeout(connect, delay * (0.8 + Math.random() * 0.4)).unref()
      delay = Math.min(5000, delay * 2)
    })
    socket.once('connect', () => {
      delay = 250
      if (closed) return
      if (!initial) start('reconnect')
      heartbeat = setInterval(sendHeartbeat, interval_ms).unref()
    })
    // Queue startup before returning so a short-lived client can send and close immediately.
    if (initial) start('bootstrap')
  }

  connect(true)
  return { send: message => !closed && send(message), sync, close }
}
