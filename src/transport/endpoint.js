import { isUtf8 } from 'node:buffer'
import { once } from 'node:events'
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname } from 'node:path'
import { MAX_FRAME_BYTES } from '../wire.js'

async function removeStaleSocket(path) {
  const original = lstatSync(path, { throwIfNoEntry: false })
  if (!original?.isSocket()) return
  const probe = createConnection(path)
  try {
    await once(probe, 'connect', { signal: AbortSignal.timeout(100) })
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

function ingestLine(bytes, core, id) {
  if (!isUtf8(bytes)) return core.record('invalid_utf8_dropped')
  const line = bytes.toString().replace(/\r$/, '')
  if (line.includes('\r')) return core.record('invalid_json_dropped')
  if (!line.trim()) return
  let value
  try {
    value = JSON.parse(line)
  } catch {
    return core.record('invalid_json_dropped')
  }
  core.ingest(value, id)
}

function readConnection(socket, core, id) {
  const line = Buffer.allocUnsafe(MAX_FRAME_BYTES)
  let bytes = 0
  let oversized = 0
  socket.on('data', chunk => {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start)
      const end = lf < 0 ? chunk.length : lf
      const size = bytes + end - start
      if (size < MAX_FRAME_BYTES) {
        chunk.copy(line, bytes, start, end)
        if (lf >= 0 && size) {
          ingestLine(line.subarray(0, size), core, id)
          oversized = 0
        }
      } else if (bytes < MAX_FRAME_BYTES) {
        core.record('oversized_frame_dropped')
        oversized++
      }
      bytes = lf < 0 ? size : 0
      if (size > 1024 * 1024 || oversized >= 3) return socket.destroy()
      start = end + 1
    }
  })
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    if (bytes > 0 && bytes < MAX_FRAME_BYTES) core.record('invalid_json_dropped')
    core.eof(id)
  })
}

export async function listenAt(core, path, managed) {
  const dir = dirname(path)
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const parent = lstatSync(dir)
  if (!parent.isDirectory() || parent.uid !== process.getuid() ||
      (!managed && (parent.mode & 0o777) !== 0o700)) {
    throw new Error(`Use a private directory owned by the current user (0700): ${dir}`)
  }
  if (managed) chmodSync(dir, 0o700)
  await removeStaleSocket(path)
  const writers = new Set()
  let nextId = 0
  const server = createServer(socket => {
    const id = ++nextId
    writers.add(socket)
    socket.once('close', () => writers.delete(socket))
    readConnection(socket, core, id)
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
      const stopped = new Promise(resolve => server.close(resolve))
      const closed = Array.from(writers, socket => new Promise(resolve => {
        socket.once('close', resolve)
        socket.destroy()
      }))
      await Promise.all([stopped, ...closed])
    },
  }
}
