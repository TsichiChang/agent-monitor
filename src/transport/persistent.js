import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { encodeMessage } from '../wire.js'

const CLOSE_TIMEOUT_MS = 50
const MIN_RETRY_DELAY_MS = 250
const MAX_RETRY_DELAY_MS = 5000
const MIN_HEARTBEAT_MS = 1000
const MAX_QUEUE_ITEMS = 256
const MAX_QUEUE_BYTES = 1024 * 1024
const STALL_TIMEOUT_MS = 2000
const DEFAULT_SYNC_BATCH = () => ({ snapshots: [], scope: 'full' })

// Cohesive persistent transport: owns the socket, ADR-0004 bounded outbox
// (256 items / 1 MiB), writableNeedDrain backpressure, Sync Batch pause/resume,
// stall circuit breaker, reconnect backoff, and graceful adapter.bye flush.
export function connectPersistent(source, {
  path,
  syncBatch = DEFAULT_SYNC_BATCH,
  defaultBlindSpots,
  heartbeatMs = 10_000,
  initialSyncReason = 'bootstrap',
}) {
  const epoch = randomUUID()
  const interval_ms = Math.max(MIN_HEARTBEAT_MS, Math.trunc(heartbeatMs))

  const queue = []
  let socket
  let queuedBytes = 0
  let droppedSinceDrain = false
  let stallTimer
  let online = false
  let retryTimer
  let heartbeatTimer
  let pendingBatch
  let droppedCount = 0
  let retryDelayMs = MIN_RETRY_DELAY_MS
  let seq = 0
  let closePromise

  function readBatch() {
    let batch
    try {
      batch = syncBatch()
    } catch {
      return undefined
    }
    if (!batch || !Array.isArray(batch.snapshots)) return undefined
    const scope = batch.scope ?? 'full'
    if (scope !== 'full' && scope !== 'partial') return undefined
    return { snapshots: batch.snapshots, scope }
  }

  function writeToSocket(line) {
    if (!socket.write(line)) {
      clearTimeout(stallTimer)
      const stalled = socket
      stallTimer = setTimeout(() => stalled.destroy(), STALL_TIMEOUT_MS).unref()
    }
  }

  function dropAt(index) {
    if (index >= 0) queuedBytes -= queue.splice(index, 1)[0].size
    droppedSinceDrain = true
    droppedCount++
  }

  // Bound pending writes independently of the socket's own high-water mark.
  function enqueue(message, line) {
    if (!socket.writableNeedDrain) {
      writeToSocket(line)
      return true
    }

    // Keep sync boundaries and their snapshots together. Only standalone snapshots
    // can replace one another, and each replacement goes last to preserve sequence.
    const isSnapshot = message.type === 'state.snapshot'
    const replaceableId = isSnapshot && !message.payload.sync_id ? message.instance_id : undefined
    const isSemanticEvent = !isSnapshot && !message.type.startsWith('adapter.')

    if (replaceableId) {
      const existingIndex = queue.findIndex(item => item.replaceableId === replaceableId)
      if (existingIndex >= 0) dropAt(existingIndex)
    }

    const size = Buffer.byteLength(line)
    while (queue.length >= MAX_QUEUE_ITEMS || queuedBytes + size > MAX_QUEUE_BYTES) {
      // Evict oldest semantic event first; non-events may also evict standalone snapshots.
      let victimIndex = queue.findIndex(item => item.isSemanticEvent)
      if (victimIndex < 0 && !isSemanticEvent) {
        victimIndex = queue.findIndex(item => item.replaceableId)
      }
      dropAt(victimIndex)
      if (victimIndex < 0) return false
    }

    queue.push({ line, size, isSemanticEvent, replaceableId })
    queuedBytes += size
    return true
  }

  function writeMessage(message) {
    if (!online || !socket.writable) return false
    const line = encodeMessage(source, message, ++seq)
    if (!line) return false
    return enqueue(message, line)
  }

  function sync(messages, scope = 'full', reason = 'resync') {
    if (!online || closePromise) return
    if (messages === undefined) {
      const batch = readBatch()
      if (!batch) return
      messages = batch.snapshots
      // Never promote a partial cache to a full reconciliation on bootstrap, reconnect, or drain.
      if (batch.scope === 'partial') scope = 'partial'
    }
    if (!Array.isArray(messages)) return
    if (scope !== 'full' && scope !== 'partial') return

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
    const byeLine = encodeMessage(source, { type: 'adapter.bye', payload: {} }, ++seq)
    const pending = queue.splice(0).map(item => item.line).join('')
    queuedBytes = 0
    socket.end(pending + (byeLine ?? ''), () => socket.destroy())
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
      const closing = socket
      const limit = setTimeout(() => closing.destroy(), CLOSE_TIMEOUT_MS)
      closing.once('close', () => {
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

  function handleDrain() {
    clearTimeout(stallTimer)
    if (!socket.writable) return

    while (queue.length && !socket.writableNeedDrain) {
      const item = queue.shift()
      queuedBytes -= item.size
      writeToSocket(item.line)
    }

    if (socket.writableNeedDrain) return

    const needsResync = droppedSinceDrain
    droppedSinceDrain = false
    if (needsResync && !closePromise) return sync()
    if (!pendingBatch) return
    flushSyncBatch(pendingBatch)
    if (closePromise && !pendingBatch) sendBye()
  }

  function sendHeartbeat() {
    if (socket.writableNeedDrain || readBatch()?.scope !== 'full') return
    const payload = { interval_ms, dropped_count: droppedCount }
    if (writeMessage({ type: 'adapter.heartbeat', payload })) droppedCount = 0
  }

  function resetOutbox() {
    clearTimeout(stallTimer)
    queue.length = 0
    queuedBytes = 0
    droppedSinceDrain = false
  }

  function connect(isInitial = false) {
    resetOutbox()
    const conn = createConnection(path).unref()
    socket = conn

    conn.on('error', () => conn.destroy())
    conn.on('drain', () => {
      if (socket === conn) handleDrain()
    })

    conn.once('close', () => {
      if (socket !== conn) return
      resetOutbox()
      online = false
      pendingBatch = undefined
      clearInterval(heartbeatTimer)
      if (closePromise) return
      const jitter = 0.8 + Math.random() * 0.4
      retryTimer = setTimeout(connect, retryDelayMs * jitter).unref()
      retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2)
    })

    conn.once('connect', () => {
      if (socket !== conn) return
      retryDelayMs = MIN_RETRY_DELAY_MS
      if (closePromise) return
      if (!isInitial) startSession('reconnect')
      heartbeatTimer = setInterval(sendHeartbeat, interval_ms).unref()
    })

    // Queue startup before returning so a short-lived client can send and close immediately.
    if (isInitial) startSession(initialSyncReason)
  }

  connect(true)
  return {
    send: message => !closePromise && writeMessage(message),
    sync,
    close,
  }
}
