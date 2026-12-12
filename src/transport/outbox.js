// Bound pending writes independently of the socket's own high-water mark.
export function createOutbox(socket, onDrop, onDrain) {
  const queue = []
  let bytes = 0
  let dirty = false
  let stalled

  function flush(line) {
    if (!socket.write(line)) stalled = setTimeout(() => socket.destroy(), 2000).unref()
  }

  function drop(index) {
    if (index >= 0) bytes -= queue.splice(index, 1)[0].size
    dirty = true
    onDrop()
  }

  function write(message, line) {
    if (!socket.writableNeedDrain) {
      flush(line)
      return true
    }

    // Keep sync boundaries and their snapshots together. Only standalone snapshots
    // can replace one another, and each replacement goes last to preserve sequence.
    const snapshot = message.type === 'state.snapshot'
    const id = snapshot && !message.payload.sync_id ? message.instance_id : undefined
    const event = !snapshot && !message.type.startsWith('adapter.')
    if (id) {
      const old = queue.findIndex(item => item.id === id)
      if (old >= 0) drop(old)
    }
    const size = Buffer.byteLength(line)
    while (queue.length >= 256 || bytes + size > 1024 * 1024) {
      let oldest = queue.findIndex(item => item.event)
      if (oldest < 0 && !event) oldest = queue.findIndex(item => item.id)
      drop(oldest)
      if (oldest < 0) return false
    }
    queue.push({ line, size, event, id })
    bytes += size
    return true
  }

  socket.on('drain', () => {
    clearTimeout(stalled)
    if (!socket.writable) return
    while (queue.length && !socket.writableNeedDrain) {
      const item = queue.shift()
      bytes -= item.size
      flush(item.line)
    }
    if (!socket.writableNeedDrain) {
      const resync = dirty
      dirty = false
      onDrain(resync)
    }
  })
  socket.on('close', () => clearTimeout(stalled))

  function end(bye) {
    const pending = queue.splice(0).map(item => item.line).join('')
    socket.end(pending + (bye ?? ''), () => socket.destroy())
  }

  return { write, end }
}
