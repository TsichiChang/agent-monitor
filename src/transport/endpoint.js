import { isUtf8 } from 'node:buffer'
import { once } from 'node:events'
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname } from 'node:path'
import { MAX_FRAME_BYTES } from '../wire.js'

const LF = 10
const PROBE_TIMEOUT_MS = 100
const MAX_UNTERMINATED_BYTES = 1024 * 1024
const MAX_CONSECUTIVE_OVERSIZED = 3

async function removeStaleSocket(path) {
  const original = lstatSync(path, { throwIfNoEntry: false })
  if (!original?.isSocket()) return

  const probe = createConnection(path)
  try {
    await once(probe, 'connect', { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error
    // Another monitor might have rebound the path while the probe was in flight.
    const current = lstatSync(path, { throwIfNoEntry: false })
    if (current?.isSocket() && current.ino === original.ino && current.dev === original.dev) {
      unlinkSync(path)
    }
  } finally {
    probe.destroy()
  }
}

function ingestLine(bytes, core, connectionId) {
  if (!isUtf8(bytes)) return core.record('invalid_utf8_dropped')
  const line = bytes.toString().replace(/\r$/, '')
  if (line.includes('\r')) return core.record('invalid_json_dropped')
  if (!line.trim()) return

  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return core.record('invalid_json_dropped')
  }
  core.ingest(frame, connectionId)
}

function readConnection(socket, core, connectionId) {
  const lineBuffer = Buffer.allocUnsafe(MAX_FRAME_BYTES)
  let bufferedBytes = 0
  let consecutiveOversized = 0

  socket.on('data', chunk => {
    for (let start = 0; start < chunk.length;) {
      const newlineIndex = chunk.indexOf(LF, start)
      const sliceEnd = newlineIndex < 0 ? chunk.length : newlineIndex
      const lineBytes = bufferedBytes + sliceEnd - start

      if (lineBytes < MAX_FRAME_BYTES) {
        chunk.copy(lineBuffer, bufferedBytes, start, sliceEnd)
        if (newlineIndex >= 0 && lineBytes) {
          ingestLine(lineBuffer.subarray(0, lineBytes), core, connectionId)
          consecutiveOversized = 0
        }
      } else if (bufferedBytes < MAX_FRAME_BYTES) {
        core.record('oversized_frame_dropped')
        consecutiveOversized++
      }

      bufferedBytes = newlineIndex < 0 ? lineBytes : 0
      if (lineBytes > MAX_UNTERMINATED_BYTES || consecutiveOversized >= MAX_CONSECUTIVE_OVERSIZED) {
        return socket.destroy()
      }
      start = sliceEnd + 1
    }
  })

  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    if (bufferedBytes > 0 && bufferedBytes < MAX_FRAME_BYTES) {
      core.record('invalid_json_dropped')
    }
    core.eof(connectionId)
  })
}

export async function listenAt(core, path, isManaged) {
  const dir = dirname(path)
  mkdirSync(dir, { mode: 0o700, recursive: true })

  const parent = lstatSync(dir)
  if (!parent.isDirectory() || parent.uid !== process.getuid() ||
      (!isManaged && (parent.mode & 0o777) !== 0o700)) {
    throw new Error(`Use a private directory owned by the current user (0700): ${dir}`)
  }
  if (isManaged) chmodSync(dir, 0o700)

  await removeStaleSocket(path)

  const writers = new Set()
  let nextConnectionId = 0
  const server = createServer(socket => {
    const connectionId = ++nextConnectionId
    writers.add(socket)
    socket.once('close', () => writers.delete(socket))
    readConnection(socket, core, connectionId)
  })

  await once(server.listen(path), 'listening')
  try {
    chmodSync(path, 0o600)
  } catch (error) {
    server.close()
    throw error
  }

  return {
    async close() {
      const serverClosed = new Promise(resolve => server.close(resolve))
      const writersClosed = Array.from(writers, socket => new Promise(resolve => {
        socket.once('close', resolve)
        socket.destroy()
      }))
      await Promise.all([serverClosed, ...writersClosed])
    },
  }
}
