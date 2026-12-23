import { hash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { profileDirectory } from './adapters/profile.js'
import { createPersistent, sendOnce } from './transport.js'

const SCAN_TIMEOUT_MS = 200
const WATCH_INTERVAL_MS = 5000
const MIRROR_REFRESH_MS = 1000

async function scan(adapter, signal) {
  const started = new Date().toISOString()
  let scope = 'full'
  const rows = await adapter.scan({ signal, onIncomplete: () => { scope = 'partial' } })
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
  signal, path, intervalMs = WATCH_INTERVAL_MS, retryInitialScan = false, scanner,
}) {
  const adapter = scanner ?? await import(`./adapters/${harness}.js`)
  const source = pollerSource(harness, 'watch', scanner?.profile)
  let current
  let connection

  async function refresh() {
    let next
    try {
      next = await scan(adapter, signal)
    } catch (error) {
      if (signal.aborted) return
      if (!connection && !retryInitialScan) throw error
      // Never reconcile an incomplete scan as empty. Stop heartbeats and
      // report a known unreadable turn once until a full scan succeeds.
      const previous = current?.snapshots.find(message => message.instance_id === error?.unreadableTurn)
      current = undefined
      if (!previous) return
      const blind_spots = [...new Set([...(previous.payload.blind_spots ?? []), 'turn_boundary'])]
      const payload = { ...previous.payload, confidence: 'inferred', blind_spots }
      return connection.sync([{ ...previous, payload }], 'partial')
    }
    if (signal.aborted) return
    current = next
    if (connection) return connection.sync()
    connection = createPersistent(source, {
      path,
      snapshots: () => current?.snapshots,
      snapshotScope: () => current?.scope,
      canHeartbeat: () => current?.scope === 'full',
    })
  }

  try {
    while (!signal.aborted) {
      await refresh()
      await delay(intervalMs, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    await connection?.close()
  }
}

async function createMirrorObserver(adapter, harness, onCoverageLost) {
  if (harness === 'agy') {
    const { createChildIndex } = await import('./adapters/agy/scan.js')
    return adapter.createAcpObserver({ onCoverageLost, childIndex: createChildIndex() })
  }
  return adapter.createDaemonObserver({ onCoverageLost })
}

async function mirror(adapter, source, signal) {
  let coverageLost = false
  const observer = await createMirrorObserver(adapter, source.harness, () => { coverageLost = true })
  const connection = createPersistent(source, { snapshots: observer.snapshots })
  const timer = observer.refresh && setInterval(() => {
    for (const message of observer.refresh()) connection.send(message)
  }, MIRROR_REFRESH_MS)
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, signal })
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
      if (coverageLost) {
        coverageLost = false
        connection.sync()
      }
    }
  } finally {
    clearInterval(timer)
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
      // A full replay covers only this host stream, even with several mirrors running.
      const adapter = await import(`./adapters/${harness}.js`)
      const source = {
        harness,
        adapter_id: `${harness}-mirror-${process.pid}`,
        source_kind: harness === 'codex' ? 'daemon' : 'acp',
      }
      await mirror(adapter, source, controller.signal)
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
