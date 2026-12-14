import { hash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { profileDirectory } from './adapters/profile.js'
import { createPersistent, sendOnce } from './transport.js'

const SCAN_TIMEOUT_MS = 200
const WATCH_INTERVAL_MS = 5000
const MIRROR_REFRESH_MS = 1000

async function scan(adapter) {
  const started = new Date().toISOString()
  const snapshots = await adapter.scan()
  return snapshots.map(message => ({ ...message, occurred_at: message.occurred_at ?? started }))
}

async function watch(adapter, source, signal) {
  let current = await scan(adapter)
  const connection = createPersistent(source, {
    snapshots: () => current,
    canHeartbeat: () => current !== undefined,
  })

  async function refresh() {
    try {
      current = await scan(adapter)
    } catch (error) {
      // Report a gap once, then let the lease expire until a complete scan succeeds.
      const previous = current?.find(message => message.instance_id === error.unreadableTurn)
      current = undefined
      if (!previous) return
      const blind_spots = [...previous.payload.blind_spots, 'turn_boundary']
      const payload = { ...previous.payload, confidence: 'inferred', blind_spots }
      return connection.sync([{ ...previous, payload }], 'partial')
    }
    connection.sync(current)
  }

  try {
    while (!signal.aborted) {
      await delay(WATCH_INTERVAL_MS, undefined, { signal })
      await refresh()
    }
  } finally {
    await connection.close()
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
  const adapter = await import(`./adapters/${harness}.js`)
  const source = { harness, adapter_id: `${harness}-${command}`, source_kind: 'poller' }
  if (command !== 'mirror') {
    source.adapter_id += `-${hash('sha256', profileDirectory(harness)).slice(0, 16)}`
  }
  if (command === 'scan') {
    const snapshots = await scan(adapter)
    const batch = { sync_id: randomUUID(), reason: 'bootstrap', scope: 'full' }
    await sendOnce(source, [
      { type: 'adapter.sync_start', payload: batch },
      ...snapshots,
      { type: 'adapter.sync_end', payload: { ...batch, snapshot_count: snapshots.length } },
    ], { timeoutMs: SCAN_TIMEOUT_MS })
    return
  }

  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  try {
    if (command === 'mirror') {
      // A full replay covers only this host stream, even with several mirrors running.
      source.adapter_id += `-${process.pid}`
      source.source_kind = harness === 'codex' ? 'daemon' : 'acp'
      await mirror(adapter, source, controller.signal)
    } else {
      await watch(adapter, source, controller.signal)
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  }
}
