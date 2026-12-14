const MAX_QUEUE_ITEMS = 256
const MAX_QUEUE_BYTES = 1024 * 1024
const STALL_TIMEOUT_MS = 2000

// Bound pending writes independently of the socket's own high-water mark.
export function createOutbox(socket, onDrop, onDrain) {
  const queue = []
  let queuedBytes = 0
  let droppedSinceDrain = false
  let stallTimer

  function writeToSocket(line) {
    if (!socket.write(line)) {
      stallTimer = setTimeout(() => socket.destroy(), STALL_TIMEOUT_MS).unref()
    }
  }

  function dropAt(index) {
    if (index >= 0) queuedBytes -= queue.splice(index, 1)[0].size
    droppedSinceDrain = true
    onDrop()
  }

  function write(message, line) {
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

  socket.on('drain', () => {
    clearTimeout(stallTimer)
    if (!socket.writable) return

    while (queue.length && !socket.writableNeedDrain) {
      const item = queue.shift()
      queuedBytes -= item.size
      writeToSocket(item.line)
    }

    if (!socket.writableNeedDrain) {
      const needsResync = droppedSinceDrain
      droppedSinceDrain = false
      onDrain(needsResync)
    }
  })

  socket.on('close', () => clearTimeout(stallTimer))

  function end(byeLine) {
    const pending = queue.splice(0).map(item => item.line).join('')
    socket.end(pending + (byeLine ?? ''), () => socket.destroy())
  }

  return { write, end }
}
