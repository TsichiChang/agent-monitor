import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { watchOpenClawGateway } from './adapters/openclaw-gateway.js'
import { MonitorCore } from './core.js'
import { watch } from './observe.js'
import { probeProcessAsync } from './process.js'
import { listen } from './transport.js'

// Consumers read NDJSON on stdout. The ingest socket remains strictly one-way.
// Only an embedded monitor ties its lifetime to a parent pipe and runs scanners.
export async function serve({
  path, harnesses = [], scanners = [], scanIntervalMs, parentInput, output = process.stdout,
  homeDir, env, openclawGateway,
} = {}) {
  if (parentInput?.readableEnded || parentInput?.destroyed || output.destroyed || output.writableEnded) return
  const controller = new AbortController()
  const { signal } = controller
  let previous
  let blocked = false
  let queued = false
  let inIngest = false
  let timer

  const core = new MonitorCore({
    probe: probeProcessAsync,
    onChange() {
      if (!inIngest) {
        publish()
        syncTickTimer()
      }
    },
  })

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
      syncTickTimer()
    })
  }

  function syncTickTimer() {
    const needsTick = !signal.aborted && (core.hasPendingTickWork || blocked)
    if (needsTick && !timer) {
      timer = setInterval(() => {
        core.tick()
        publish()
        syncTickTimer()
      }, 100)
    } else if (!needsTick && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  function resume() {
    blocked = false
    publish()
    syncTickTimer()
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
  let settled
  try {
    endpoint = await listen({
      ingest(frame, id) {
        inIngest = true
        try {
          core.ingest(frame, id)
        } finally {
          inIngest = false
        }
        if (frame?.type === 'state.snapshot' && frame.payload?.sync_id) publishSnapshots()
        else publish()
        syncTickTimer()
      },
      eof(id) {
        core.eof(id)
        publish()
        syncTickTimer()
      },
      record(counter) { core.record(counter) },
    }, { path })
    if (signal.aborted) return

    const options = { signal, path, intervalMs: scanIntervalMs, retryInitialScan: true }
    const watchers = [...new Set(harnesses)].map(harness => watch(harness, options))
    // Host-managed profiles have independent caches and reconciliation scopes.
    for (const scanner of scanners) watchers.push(watch(scanner.harness, { ...options, scanner }))
    if (openclawGateway !== false) {
      const gwOptions = typeof openclawGateway === 'object' && openclawGateway !== null ? openclawGateway : {}
      watchers.push(watchOpenClawGateway({
        path,
        signal,
        homeDir: gwOptions.homeDir ?? homeDir,
        env: gwOptions.env ?? env,
        ...gwOptions,
      }))
    }
    settled = Promise.allSettled(watchers)
    publish()
    syncTickTimer()
    await stopped
  } finally {
    stop()
    clearInterval(timer)
    timer = undefined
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
