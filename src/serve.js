import { MonitorCore } from './core.js'
import { probeProcess } from './process.js'
import { listen } from './transport.js'

// Consumers read snapshots on stdout. The ingest socket remains strictly one-way.
export async function serve() {
  const core = new MonitorCore({ probe: probeProcess })
  let previous
  let blocked = false
  function publish() {
    if (blocked || previous === core.revision) return
    previous = core.revision
    if (!process.stdout.write(JSON.stringify(core.snapshot()) + '\n')) {
      blocked = true
      process.stdout.once('drain', () => {
        blocked = false
        publish()
      })
    }
  }

  const endpoint = await listen({
    ingest(frame, id) { core.ingest(frame, id); publish() },
    eof(id) { core.eof(id); publish() },
    record(counter) { core.record(counter) },
  })
  const timer = setInterval(() => {
    core.tick()
    publish()
  }, 100)

  let closing
  function stop() {
    if (closing) return closing
    clearInterval(timer)
    closing = endpoint.close()
    return closing
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdout.once('error', stop)
  publish()
}
