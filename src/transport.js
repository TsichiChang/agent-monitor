import { once } from 'node:events'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isMonitorDisabled } from './adapters/shared.js'
import { connectPersistent } from './transport/persistent.js'
import { encodeMessage } from './wire.js'

const MAX_HOOK_TIMEOUT_MS = 200
const CONNECT_TIMEOUT_MS = 20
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
  return !isMonitorDisabled() && isValidSocketPath(path)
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

export function createPersistent(source, options = {}) {
  const path = options.path ?? socketPath()
  if (!canSendTo(path)) return { send() {}, sync() {}, async close() {} }
  return connectPersistent(source, { ...options, path })
}
