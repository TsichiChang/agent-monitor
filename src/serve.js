import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { MonitorCore } from './core.js'
import { watch } from './observe.js'
import { probeProcess } from './process.js'
import { listen } from './transport.js'

// Consumers read NDJSON on stdout. The ingest socket remains strictly one-way.
// Only an embedded monitor ties its lifetime to a parent pipe and runs scanners.
export async function serve({
  path, harnesses = [], scanners = [], scanIntervalMs, parentInput, output = process.stdout,
} = {}) {
  if (parentInput?.readableEnded || parentInput?.destroyed || output.destroyed || output.writableEnded) return
  const core = new MonitorCore({ probe: probeProcess })
  const controller = new AbortController()
  const { signal } = controller
  let previous
  let blocked = false
  let queued = false

  function publish() {
    if (signal.aborted || blocked || previous === core.revision) return
    previous = core.revision
    if (!output.write(JSON.stringify(core.snapshot()) + '\n')) {
      blocked = true
      output.once('drain', resume)
    }
  }

  // Coalesce snapshot rows decoded together, without waiting for the end
  // of a slow or interrupted sync. Live events still publish synchronously.
  function publishSnapshots() {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      publish()
    })
  }

  function resume() {
    blocked = false
    publish()
  }

  const stop = () => controller.abort()
  const stopped = once(signal, 'abort')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  output.once('error', stop)
  output.once('close', stop)
  parentInput?.once('end', stop)
  parentInput?.once('close', stop)
  parentInput?.once('error', stop)
  parentInput?.resume()

  let endpoint
  let timer
  let settled
  try {
    endpoint = await listen({
      ingest(frame, id) {
        core.ingest(frame, id)
        if (frame?.type === 'state.snapshot' && frame.payload?.sync_id) publishSnapshots()
        else publish()
      },
      eof(id) { core.eof(id); publish() },
      record(counter) { core.record(counter) },
    }, { path })
    if (signal.aborted) return
    timer = setInterval(() => {
      core.tick()
      publish()
    }, 100)

    const options = { signal, path, intervalMs: scanIntervalMs, retryInitialScan: true }
    const watchers = [...new Set(harnesses)].map(harness => watch(harness, options))
    // Host-managed profiles have independent caches and reconciliation scopes.
    for (const scanner of scanners) watchers.push(watch(scanner.harness, { ...options, scanner }))
    settled = Promise.allSettled(watchers)
    publish()
    await stopped
  } finally {
    stop()
    clearInterval(timer)
    output.off('drain', resume)
    parentInput?.pause()
    // A running CLI scan can take seconds. Do not delay closing the socket
    // beyond the parent's shutdown budget while waiting for adapter.bye.
    if (settled) await Promise.race([settled, delay(120, undefined, { ref: false })])
    await endpoint?.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    output.off('error', stop)
    output.off('close', stop)
    parentInput?.off('end', stop)
    parentInput?.off('close', stop)
    parentInput?.off('error', stop)
  }
}
