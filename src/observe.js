import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { createPersistent, sendOnce } from './transport.js'

async function scan(adapter) {
  const started = new Date().toISOString()
  const snapshots = await adapter.scan()
  return snapshots.map(message => ({ ...message, occurred_at: message.occurred_at ?? started }))
}

async function watch(adapter, source, signal) {
  let current = await scan(adapter)
  const connection = createPersistent(source, { snapshots: () => current })
  try {
    while (!signal.aborted) {
      await delay(5000, undefined, { signal })
      current = await scan(adapter)
      connection.sync(current)
    }
  } finally {
    await connection.close()
  }
}

async function mirror(adapter, source, signal) {
  const observer = source.harness === 'codex' ? adapter.createDaemonObserver() : adapter.createAcpObserver()
  const connection = createPersistent(source, { snapshots: () => observer.snapshots() })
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
    }
  } finally {
    await connection.close()
  }
}

export async function observe(command, harness) {
  const adapter = await import('./adapters/' + harness + '.js')
  const source = { harness, adapter_id: harness + '-' + command, source_kind: 'poller' }
  if (command === 'scan') {
    const snapshots = await scan(adapter)
    const batch = { sync_id: randomUUID(), reason: 'bootstrap', scope: 'full' }
    await sendOnce(source, [
      { type: 'adapter.sync_start', payload: batch },
      ...snapshots,
      { type: 'adapter.sync_end', payload: { ...batch, snapshot_count: snapshots.length } },
    ], { timeoutMs: 200 })
    return
  }

  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  try {
    if (command === 'mirror') {
      // A full replay covers only this host stream, even with several mirrors running.
      source.adapter_id += '-' + process.pid
      source.source_kind = harness === 'codex' ? 'daemon' : 'acp'
      await mirror(adapter, source, controller.signal)
    } else {
      await watch(adapter, source, controller.signal)
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  }
}
