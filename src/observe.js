import { hash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { profileDirectory } from './adapters/shared.js'
import { createPersistent, sendOnce } from './transport.js'

const SCAN_TIMEOUT_MS = 200
const WATCH_INTERVAL_MS = 5000
const MIRROR_REFRESH_MS = 1000

export async function scan(adapter, { signal, previousSnapshots } = {}) {
  const started = new Date().toISOString()
  let incomplete = false
  const result = await adapter.scan({
    signal,
    previousSnapshots,
    onIncomplete: () => { incomplete = true },
  })
  const rows = Array.isArray(result) ? result : result?.snapshots
  if (!Array.isArray(rows)) throw new Error('Invalid scanner result')
  const explicitScope = Array.isArray(result) ? undefined : result?.scope
  if (explicitScope !== undefined && explicitScope !== 'full' && explicitScope !== 'partial') {
    throw new Error(`Invalid scan scope: ${explicitScope}`)
  }
  const scope = explicitScope === 'partial' || incomplete ? 'partial' : 'full'
  const snapshots = rows.map(message => ({ ...message, occurred_at: message.occurred_at ?? started }))
  return { snapshots, scope }
}

function pollerSource(harness, command, directory = profileDirectory(harness)) {
  const profile = hash('sha256', directory).slice(0, 16)
  return { harness, adapter_id: `${harness}-${command}-${profile}`, source_kind: 'poller' }
}

// Embedded watchers can start before a Harness is installed. An explicit CLI
// watch still reports an initial scan failure to its caller.
export async function watch(harness, {
  signal, path, intervalMs = WATCH_INTERVAL_MS, retryInitialScan = false, scanner, heartbeatMs,
} = {}) {
  const adapter = scanner ?? await import(`./adapters/${harness}.js`)
  const source = pollerSource(harness, 'watch', scanner?.profile)
  let current
  let connection

  async function refresh() {
    let next
    try {
      next = await scan(adapter, { signal, previousSnapshots: current?.snapshots })
    } catch (error) {
      if (signal?.aborted) return
      if (!connection && !retryInitialScan) throw error
      // Never reconcile an unreadable scan as empty. Clear the cache so
      // heartbeats stop and leases expire until a scan succeeds again.
      current = undefined
      return
    }
    if (signal?.aborted) return
    current = next
    if (connection) return connection.sync()
    connection = createPersistent(source, {
      path,
      heartbeatMs,
      syncBatch: () => current,
    })
  }

  try {
    while (!signal?.aborted) {
      await refresh()
      await delay(intervalMs, undefined, signal ? { signal } : undefined)
    }
  } catch (error) {
    if (!signal?.aborted) throw error
  } finally {
    await connection?.close()
  }
}

export async function mirror(harness, {
  signal,
  path,
  adapter,
  input: inputStream = process.stdin,
  refreshMs = MIRROR_REFRESH_MS,
  heartbeatMs,
} = {}) {
  adapter ??= await import(`./adapters/${harness}.js`)
  if (typeof adapter.createMirror !== 'function' || !adapter.mirrorSourceKind) {
    throw new Error(`Mirror is not supported for harness: ${harness}`)
  }
  if (signal?.aborted) return

  // A full replay covers only this host stream, even with several mirrors running.
  const source = {
    harness,
    adapter_id: `${harness}-mirror-${process.pid}`,
    source_kind: adapter.mirrorSourceKind,
  }
  let coverageLost = false
  const observer = await adapter.createMirror({ onCoverageLost: () => { coverageLost = true } })
  if (signal?.aborted) return

  const connection = createPersistent(source, {
    path,
    heartbeatMs,
    syncBatch: () => ({ snapshots: observer.snapshots(), scope: 'full' }),
  })
  function flushCoverageLoss() {
    if (!coverageLost) return
    coverageLost = false
    connection.sync()
  }
  const timer = observer.refresh && setInterval(() => {
    for (const message of observer.refresh()) connection.send(message)
    flushCoverageLoss()
  }, refreshMs)
  const input = createInterface({ input: inputStream, crlfDelay: Infinity, signal })
  try {
    for await (const line of input) {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      for (const message of observer.observe(event)) connection.send(message)
      // Re-sync after sending any events produced by the same line.
      flushCoverageLoss()
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  } finally {
    clearInterval(timer)
    input.close()
    await connection.close()
  }
}

export async function observe(command, harness) {
  if (command === 'scan') {
    const adapter = await import(`./adapters/${harness}.js`)
    const source = pollerSource(harness, command)
    const { snapshots, scope } = await scan(adapter)
    const batch = { sync_id: randomUUID(), reason: 'bootstrap', scope }
    await sendOnce(source, [
      { type: 'adapter.sync_start', payload: batch },
      ...snapshots.map(row => ({ ...row, payload: { ...row.payload, sync_id: batch.sync_id } })),
      { type: 'adapter.sync_end', payload: { ...batch, snapshot_count: snapshots.length } },
    ], { timeoutMs: SCAN_TIMEOUT_MS })
    return
  }

  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    if (command === 'mirror') {
      await mirror(harness, { signal: controller.signal })
    } else {
      await watch(harness, { signal: controller.signal })
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
