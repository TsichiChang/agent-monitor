import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { serve } from '../src/serve.js'
import { sendOnce } from '../src/transport.js'

// This test process writes only to the private sockets created below.
delete process.env.AGENT_MONITOR_DISABLED

const root = fileURLToPath(new URL('../', import.meta.url))
const source = { harness: 'claude', adapter_id: 'test-watch', source_kind: 'poller' }

async function startMonitor(t, { harness, script } = {}) {
  const home = await mkdtemp('/tmp/agent-monitor-')
  const path = home + '/ingest.sock'
  if (script) {
    const executable = harness === 'codex' ? 'lsof' : harness
    await writeFile(home + '/' + executable, script, { mode: 0o700 })
    if (harness === 'codex') {
      const locksDir = home + '/.codex/thread-writer-locks'
      await mkdir(locksDir, { recursive: true })
      await writeFile(locksDir + '/pending.lock', '')
    }
  }
  const args = harness
    ? ['--input-type=module', '-e', `
      import { serve } from './src/serve.js'
      await serve({ parentInput: process.stdin, harnesses: [process.argv[1]], scanIntervalMs: 100 })
    `, harness]
    : ['bin/agent-monitor.js', 'serve']
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { HOME: home, PATH: home + ':/bin:/usr/bin', AGENT_MONITOR_SOCKET: path },
  })
  const exit = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
    await rm(home, { recursive: true, force: true })
  })
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function next() {
    const { done, value } = await lines.next()
    assert(!done, 'Monitor exited early: ' + errors)
    return JSON.parse(value).sessions
  }
  assert.deepEqual(await next(), [])
  return {
    home, path, next,
    async stop() {
      if (harness) child.stdin.end()
      else child.kill('SIGTERM')
      assert.deepEqual(await exit, [0, null], errors)
      assert(!existsSync(path))
    },
  }
}

test('serve groups a scan delivered in one write and keeps live turn transitions separate', { timeout: 5000 }, async t => {
  const monitor = await startMonitor(t)
  const batch = { sync_id: 'batch', reason: 'bootstrap', scope: 'full' }
  const rows = Array.from({ length: 24 }, (_, i) => ({
    type: 'state.snapshot', instance_id: 'claude:' + i,
    payload: { primary_state: 'idle', lifecycle: 'alive', sync_id: batch.sync_id },
  }))
  await sendOnce(source, [
    { type: 'adapter.sync_start', payload: batch },
    ...rows,
    { type: 'adapter.sync_end', payload: { ...batch, snapshot_count: rows.length } },
  ], { path: monitor.path, timeoutMs: 200 })
  assert.equal((await monitor.next()).length, rows.length)

  await sendOnce({ ...source, source_kind: 'hook', adapter_id: 'test-hook' }, [
    { type: 'turn.started', instance_id: 'claude:0', payload: {} },
    { type: 'turn.ended', instance_id: 'claude:0', payload: {} },
  ], { path: monitor.path, timeoutMs: 200 })
  assert.equal((await monitor.next())[0].aggregated_state, 'working')
  assert.equal((await monitor.next())[0].aggregated_state, 'finished')
  await monitor.stop()
})

test('serve displays a confirmed session before sync_end or a timer tick', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const home = await mkdtemp('/tmp/agent-slow-scan-')
  const path = home + '/ingest.sock'
  const parentInput = new PassThrough()
  const output = new PassThrough()
  const lines = createInterface({ input: output })[Symbol.asyncIterator]()
  const serving = serve({ path, parentInput, output })
  t.after(async () => {
    parentInput.end()
    await serving
    output.end()
    await rm(home, { recursive: true, force: true })
  })
  assert.deepEqual(JSON.parse((await lines.next()).value).sessions, [])
  const socket = createConnection(path)
  t.after(() => socket.destroy())
  const batch = { sync_id: 'slow', reason: 'bootstrap', scope: 'full' }
  const frames = [
    { type: 'adapter.sync_start', payload: batch },
    { type: 'state.snapshot', instance_id: 'claude:first',
      payload: { primary_state: 'idle', lifecycle: 'alive', sync_id: batch.sync_id } },
  ]
  for (const frame of frames) {
    socket.write(JSON.stringify({
      ...source, ...frame, protocol_version: '1.0', event_id: frame.type, occurred_at: new Date().toISOString(),
    }) + '\n')
  }
  const { sessions } = JSON.parse((await lines.next()).value)
  assert.equal(sessions[0].root_instance_id, 'claude:first')
})

test('embedded watcher retries startup and a failed scan without clearing live sessions', { timeout: 5000 }, async t => {
  const rows = status => JSON.stringify(['one', 'two'].map(sessionId => ({ kind: 'interactive', sessionId, status })))
  const script = `#!/bin/sh
if [ ! -e "$HOME/started" ]; then touch "$HOME/started"; exit 1; fi
if [ ! -e "$HOME/working" ]; then touch "$HOME/working"; echo '${rows('busy')}'; exit; fi
if [ ! -e "$HOME/gap" ]; then touch "$HOME/gap"; echo 'incomplete listing'; exit; fi
echo '${rows('waiting')}'
`
  const monitor = await startMonitor(t, { harness: 'claude', script })
  assert.deepEqual((await monitor.next()).map(row => row.aggregated_state), ['working', 'working'])
  assert.deepEqual((await monitor.next()).map(row => row.aggregated_state), ['waiting_input', 'waiting_input'])
  await monitor.stop()
})

test('a blocked consumer receives only the latest snapshot on drain', { timeout: 5000 }, async t => {
  const home = await mkdtemp('/tmp/agent-output-')
  const path = home + '/ingest.sock'
  const parentInput = new PassThrough()
  const output = new EventEmitter()
  const seen = []
  const ready = Promise.withResolvers()
  output.write = line => {
    seen.push(JSON.parse(line).sessions)
    ready.resolve()
    return false
  }
  const serving = serve({ path, parentInput, output })
  t.after(async () => {
    parentInput.end()
    await serving
    await rm(home, { recursive: true, force: true })
  })
  await Promise.race([ready.promise, serving])
  const socket = createConnection(path)
  const closed = once(socket, 'close')
  const lines = ['turn.started', 'turn.ended'].map(type => JSON.stringify({
    ...source, protocol_version: '1.0', event_id: type, type, instance_id: 'claude:1',
    occurred_at: new Date().toISOString(), payload: {},
  }))
  socket.end(lines.join('\n') + '\n')
  await closed
  assert.deepEqual(seen, [[]])
  output.emit('drain')
  assert.equal(seen.length, 2)
  assert.equal(seen[1][0].aggregated_state, 'finished')
  parentInput.end()
  await serving
  assert.equal(output.listenerCount('drain'), 0)
  assert(!existsSync(path))
})

for (const harness of ['claude', 'agy', ...(process.platform === 'darwin' ? ['codex'] : [])]) {
  test(`parent EOF cancels an in-flight ${harness} scan`, { timeout: 5000 }, async t => {
    const script = '#!/bin/sh\necho $$ > "$HOME/pid"\nexec /bin/sleep 6\n'
    const monitor = await startMonitor(t, { harness, script })
    const pidFile = monitor.home + '/pid'
    let pid
    while (!pid) {
      await delay(10, undefined, { signal: t.signal })
      if (existsSync(pidFile)) pid = Number(await readFile(pidFile, 'utf8'))
    }
    await monitor.stop()
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
}

test('CLI scan groups its snapshots and watch still reports initial failures', { timeout: 5000 }, async t => {
  const monitor = await startMonitor(t)
  const rows = ['a', 'b', 'c'].map(sessionId => ({ kind: 'interactive', sessionId, status: 'busy' }))
  const command = monitor.home + '/claude'
  const env = { HOME: monitor.home, PATH: monitor.home + ':/bin:/usr/bin', AGENT_MONITOR_SOCKET: monitor.path }
  await writeFile(command, `#!/bin/sh\necho '${JSON.stringify(rows)}'\n`, { mode: 0o700 })
  const run = async action => {
    const child = spawn(process.execPath, ['bin/agent-monitor.js', action, 'claude'], { cwd: root, env, timeout: 2500 })
    let error = ''
    child.stderr.on('data', chunk => { error += chunk })
    return { exit: await once(child, 'close'), error }
  }
  const scan = await run('scan')
  assert.deepEqual(scan.exit, [0, null], scan.error)
  assert.equal((await monitor.next()).length, 3)
  await writeFile(command, '#!/bin/sh\nexit 1\n')
  const watch = await run('watch')
  assert.deepEqual(watch.exit, [1, null])
  assert.match(watch.error, /Cannot read claude/)
  await monitor.stop()
})

test('an already closed parent cannot leave an orphaned listener', { timeout: 3000 }, async t => {
  const home = await mkdtemp('/tmp/agent-closed-')
  const path = home + '/ingest.sock'
  const parentInput = new PassThrough()
  parentInput.resume()
  const closed = once(parentInput, 'close')
  parentInput.end()
  await closed
  const output = new PassThrough()
  const serving = serve({ path, parentInput, output })
  t.after(async () => {
    parentInput.emit('close')
    await serving
    await rm(home, { recursive: true, force: true })
  })
  const stopped = await Promise.race([serving.then(() => true), delay(500, false, { ref: false })])
  assert.equal(stopped, true)
  assert(!existsSync(path))
  assert.equal(output.readableLength, 0)
})

test('two host profiles for one harness reconcile their own sessions independently', { timeout: 5000 }, async t => {
  const home = await mkdtemp('/tmp/agent-profiles-')
  const parentInput = new PassThrough()
  const output = new PassThrough()
  let latest = []
  const lines = createInterface({ input: output })
  lines.on('line', line => { latest = JSON.parse(line).sessions })
  const present = new Set(['main', 'other'])
  const scanners = [...present].map((id, index) => ({
    harness: 'agy', profile: home + '/' + id,
    scan: async () => {
      const snapshots = present.has(id) ? [{
        type: 'state.snapshot', instance_id: 'agy:' + id, payload: { primary_state: 'working', lifecycle: 'alive' },
      }] : []
      // Exercise both the canonical { snapshots, scope } contract and legacy array custom scanners.
      return index === 0 ? { snapshots, scope: 'full' } : snapshots
    },
  }))
  const serving = serve({ path: home + '/in.sock', parentInput, output, scanners, scanIntervalMs: 40 })
  t.after(async () => {
    parentInput.end()
    await serving
    output.end()
    await rm(home, { recursive: true, force: true })
  })
  const state = id => latest.find(item => item.root_instance_id === 'agy:' + id)?.aggregated_state
  await t.waitFor(() => assert.deepEqual([state('main'), state('other')], ['working', 'working']))
  present.delete('other')
  await t.waitFor(() => assert.deepEqual([state('main'), state('other')], ['working', 'stale']))
})
