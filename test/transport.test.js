import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname, relative } from 'node:path'
import { promisify } from 'node:util'
import { hook as agyHook } from '../src/adapters/agy.js'
import { validFrame } from '../src/schema.js'
import { createPersistent, listen, sendOnce, socketPath } from '../src/transport.js'

function setEnv(t, key, value) {
  const saved = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  })
}

test.beforeEach(t => setEnv(t, 'AGENT_MONITOR_DISABLED', ''))

test('Endpoint discovery honors the explicit socket, XDG runtime directory and home in order', () => {
  const env = { HOME: '/home/agent', TMPDIR: '/tmp/ignored', XDG_RUNTIME_DIR: '', AGENT_MONITOR_SOCKET: '' }
  assert.equal(socketPath(env), '/home/agent/.agent-monitor/ingest.sock')
  env.XDG_RUNTIME_DIR = '/run/user/42'
  assert.equal(socketPath(env), '/run/user/42/agent-monitor/ingest.sock')
  env.AGENT_MONITOR_SOCKET = '/private/agent.sock'
  assert.equal(socketPath(env), '/private/agent.sock')
})

function isolatedPath(t) {
  const dir = mkdtempSync('/tmp/am-t-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir + '/private/ingest.sock'
}

function receiver() {
  const frames = []
  const ended = []
  const errors = []
  return {
    frames, ended, errors,
    ingest(value, id) { frames.push({ value, id }) },
    eof(id) { ended.push(id) },
    record(name) { errors.push(name) },
  }
}

async function endpointFor(t) {
  const path = isolatedPath(t)
  const core = receiver()
  const endpoint = await listen(core, { path })
  t.after(() => endpoint.close())
  return { path, core, endpoint }
}

test('A private endpoint assigns each writer a connection and reports EOF even on shutdown', async t => {
  const { core, path, endpoint } = await endpointFor(t)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
  const a = createConnection(path)
  const b = createConnection(path)
  a.end('{"a":1}\n{"a":2}\n')
  b.write('{"b":3}\n')
  await t.waitFor(() => assert.equal(core.frames.length, 3))
  await endpoint.close()
  const [first, second] = core.frames.filter(frame => frame.value.a)
  const other = core.frames.find(frame => frame.value.b)
  assert.deepEqual([first.value, second.value, other.value], [{ a: 1 }, { a: 2 }, { b: 3 }])
  assert.equal(first.id, second.id)
  assert.notEqual(first.id, other.id)
  assert.deepEqual(core.ended.sort(), [first.id, other.id].sort())
  assert.equal(existsSync(path), false)
})

async function openWriter(t) {
  const { core, path } = await endpointFor(t)
  const socket = createConnection(path)
  await once(socket, 'connect')
  return { core, socket }
}

test('The receiver joins split UTF-8 and isolates bad lines and a partial final frame', async t => {
  const { core, socket } = await openWriter(t)
  const line = Buffer.from('{"text":"好"}\r\n')
  socket.write(Buffer.concat([Buffer.from('\r\n{}\n'), line.subarray(0, 10)]))
  await t.waitFor(() => assert.equal(core.frames.length, 1))
  socket.end(Buffer.concat([
    line.subarray(10), Buffer.from('{"bad":\n"'), Buffer.of(0xff),
    Buffer.from('"\n\n{"ok":true}\n{"partial":true}'),
  ]))
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(core.frames.map(f => f.value), [{}, { text: '好' }, { ok: true }])
  assert.deepEqual(core.errors, ['invalid_json_dropped', 'invalid_utf8_dropped', 'invalid_json_dropped'])
})

test('A bare carriage return inside a JSON line is malformed even between tokens', async t => {
  const { core, socket } = await openWriter(t)
  socket.end('{"a":\rtrue}\n{"b":true}\r\n')
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(core.errors, ['invalid_json_dropped'])
  assert.deepEqual(core.frames.map(f => f.value), [{ b: true }])
})

test('The 64 KiB byte limit includes LF, discards one whole oversized line and resumes', async t => {
  const { core, socket } = await openWriter(t)
  const max = '{"text":"' + '好'.repeat(21841) + '"} '
  assert.equal(Buffer.byteLength(max + '\n'), 65536)
  socket.write(max + '\n' + max + ' \n' + max + ' ')
  socket.end(''.padEnd(90000, 'x') + '\n{"ok":true}\n')
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(core.errors, ['oversized_frame_dropped', 'oversized_frame_dropped'])
  assert.equal(core.frames.length, 2)
  assert.equal(core.frames[0].value.text.length, 21841)
  assert.deepEqual(core.frames[1].value, { ok: true })
})

test('A writer exceeding 1 MiB without a newline is disconnected', async t => {
  const { core, socket } = await openWriter(t)
  socket.write(Buffer.alloc(1048577, 0x61))
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(core.errors, ['oversized_frame_dropped'])
})

test('Three consecutive oversized lines trip the connection limit', async t => {
  const { core, socket } = await openWriter(t)
  socket.write(('x'.repeat(65536) + '\n').repeat(3))
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(core.errors, Array(3).fill('oversized_frame_dropped'))
})

test('Explicit paths require a private directory and preserve existing shared permissions', async t => {
  const path = isolatedPath(t)
  mkdirSync(dirname(path))
  chmodSync(dirname(path), 0o755)
  await assert.rejects(listen(receiver(), { path }).then(endpoint => endpoint.close()), /0700/)
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o755)
  assert.equal(existsSync(path), false)
})

test('The monitor tightens its own runtime directory to 0700 before binding', async t => {
  const runtime = dirname(dirname(isolatedPath(t)))
  setEnv(t, 'AGENT_MONITOR_SOCKET', '')
  setEnv(t, 'XDG_RUNTIME_DIR', runtime)
  const dir = runtime + '/agent-monitor'
  mkdirSync(dir)
  chmodSync(dir, 0o755)
  const endpoint = await listen(receiver())
  t.after(() => endpoint.close())
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.ok(statSync(dir + '/ingest.sock').isSocket())
})

test('Invalid UDS paths fail before creating any directory or binding a truncated name', async t => {
  const path = isolatedPath(t)
  for (const invalid of [relative(process.cwd(), path), path + '长'.repeat(40), path + '\0x']) {
    await assert.rejects(listen(receiver(), { path: invalid }).then(endpoint => endpoint.close()), /socket path/i)
  }
  assert.equal(existsSync(dirname(path)), false)
})

test('Binding recovers refused sockets and protects live listeners and ordinary files', async t => {
  const path = isolatedPath(t)
  mkdirSync(dirname(path), { mode: 0o700 })
  writeFileSync(path, 'keep me')
  const duplicate = () => listen(receiver(), { path }).then(endpoint => endpoint.close())
  await assert.rejects(duplicate(), { code: 'EADDRINUSE' })
  assert.equal(readFileSync(path, 'utf8'), 'keep me')
  rmSync(path)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:net'
    createServer().listen(process.argv[1], () => process.exit(0))
  `, path])
  assert.ok(statSync(path).isSocket())
  const core = receiver()
  const endpoint = await listen(core, { path })
  t.after(() => endpoint.close())
  await assert.rejects(duplicate(), { code: 'EADDRINUSE' })
  createConnection(path).end('{"ok":true}\n')
  await t.waitFor(() => assert.equal(core.frames[0]?.value.ok, true))
})

const hook = { harness: 'agy', source_kind: 'hook', adapter_id: 'agy:hook' }
const started = { type: 'turn.started', instance_id: 'agy:agent', payload: {} }

function readFrames(core) {
  assert.deepEqual(core.errors, [])
  const values = core.frames.map(f => f.value)
  for (const value of values) assert.ok(validFrame(value), JSON.stringify(validFrame.errors))
  return values
}

test('A hook sends one-way valid frames with native time, unique IDs and redacted fields', async t => {
  const { core, path } = await endpointFor(t)
  const occurred_at = '2026-12-10T00:00:00.123Z'
  await sendOnce(hook, [
    { ...started, occurred_at, adapter_id: 'ignored', seq: 8 },
    { ...started, instance_id: '' },
    { ...started, type: 'turn.activity', payload: { activity_summary: 'Bearer secret', output: 'private' } },
  ], { path })
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  const frames = readFrames(core)
  assert.deepEqual(frames.map(f => f.type), ['turn.started', 'turn.activity'])
  for (const frame of frames) {
    assert.equal(frame.protocol_version, '1.0')
    assert.equal(frame.adapter_id, hook.adapter_id)
    assert.equal(frame.harness, 'agy')
    assert.equal(frame.source_kind, 'hook')
    assert.equal(frame.seq, undefined)
  }
  assert.equal(frames[0].occurred_at, occurred_at)
  assert.notEqual(frames[0].event_id, frames[1].event_id)
  assert.deepEqual(frames[1].payload, { activity_summary: 'Bearer [REDACTED]' })
  assert.deepEqual(core.errors, [])
})

test('ephemeral question Hooks share an opaque source only within the matching call and session', async t => {
  const { core, path } = await endpointFor(t)
  const send = (conversationId, hookEventName, id, name = 'ask_question') =>
    sendOnce(hook, agyHook({ conversationId, hookEventName, toolCall: { name, id } }), { path, timeoutMs: 200 })
  await send('one', 'PreToolUse', 'PRIVATE-x')
  await send('one', 'PostToolUse', 'PRIVATE-x')
  await send('one', 'PreToolUse', 'PRIVATE-y')
  await send('two', 'PreToolUse', 'PRIVATE-x')
  await send('one', 'PostToolUse', 'PRIVATE-x', 'read')
  await t.waitFor(() => assert.equal(core.ended.length, 5))
  const frames = readFrames(core)
  assert.doesNotMatch(JSON.stringify(frames), /PRIVATE/)
  const [start, end, other, separate, tool] = frames.map(f => f.adapter_id)
  assert.equal(start, end)
  assert.equal(new Set([start, other, separate, tool]).size, 4)
  assert.equal(tool, hook.adapter_id)
})

test('A hook never opens a persistent lease for supplied connection messages', async t => {
  const { core, path } = await endpointFor(t)
  await sendOnce(hook, [
    { type: 'adapter.hello', payload: { connection_mode: 'persistent', adapter_epoch: 'h' } },
    started,
    { type: 'adapter.heartbeat', payload: {} },
    { type: 'adapter.bye', payload: {} },
  ], { path })
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(readFrames(core).map(f => f.type), ['turn.started'])
})

test('Disabling hooks or having no valid messages skips connecting even with a socket override', async t => {
  const { core, path } = await endpointFor(t)
  process.env.AGENT_MONITOR_DISABLED = 'true'
  await sendOnce(hook, [started], { path })
  process.env.AGENT_MONITOR_DISABLED = '1'
  await sendOnce(hook, [started], { path })
  process.env.AGENT_MONITOR_DISABLED = ''
  await sendOnce(hook, [], { path })
  await sendOnce(hook, [{ ...started, instance_id: '' }], { path })
  await sendOnce(hook, [started], { path })
  await t.waitFor(() => assert.ok(core.frames.length))
  assert.equal(core.frames.length, 1)
  await t.waitFor(() => assert.equal(core.ended.length, 1))
})

test('A missing monitor or malformed input leaves a hook successful and creates no files', async t => {
  const path = isolatedPath(t)
  assert.equal(await sendOnce(hook, [started], { path }), undefined)
  assert.equal(await sendOnce(hook, [null], { path }), undefined)
  assert.equal(await sendOnce(hook, [started], { path: 'relative.sock' }), undefined)
  assert.equal(existsSync(dirname(path)), false)
})

test('An exhausted hook budget stops before opening a socket', async t => {
  const { core, path } = await endpointFor(t)
  await sendOnce(hook, [started], { path, timeoutMs: 0 })
  await sendOnce(hook, [{ ...started, type: 'turn.ended' }], { path, timeoutMs: 200 })
  await t.waitFor(() => assert.ok(core.frames.length))
  assert.deepEqual(core.frames.map(f => f.value.type), ['turn.ended'])
})

async function stalledMonitor(t) {
  const path = isolatedPath(t)
  mkdirSync(dirname(path), { mode: 0o700 })
  const peers = []
  const server = createServer({ pauseOnConnect: true }, socket => peers.push(socket))
  await once(server.listen(path), 'listening')
  t.after(() => {
    for (const peer of peers) peer.destroy()
    server.close()
  })
  return { path, peers }
}

test('A hook abandons a stalled write within its deadline without retrying', async t => {
  const { path, peers } = await stalledMonitor(t)
  const event = { ...started, type: 'turn.ended', payload: { last_assistant_excerpt: 'a'.repeat(4000) } }
  let settled = false
  const pending = sendOnce(hook, Array(512).fill(event), { path, timeoutMs: 100 })
    .then(() => { settled = true })
  await t.waitFor(() => assert.ok(settled), { timeout: 500 })
  await pending
  assert.equal(peers.length, 1)
})

const pi = { harness: 'pi', source_kind: 'extension', adapter_id: 'pi:extension' }
const snapshot = {
  type: 'state.snapshot', instance_id: 'pi:main', occurred_at: '2026-12-10T00:00:00.123Z',
  payload: { primary_state: 'working', lifecycle: 'alive' },
}

test('Persistent adapters bootstrap, send early updates and flush bye in one epoch', async t => {
  const { core, path } = await endpointFor(t)
  const adapter = createPersistent(pi, {
    path, syncBatch: () => ({ snapshots: [snapshot], scope: 'full' }), defaultBlindSpots: ['transient_retry'],
  })
  t.after(() => adapter.close())
  adapter.send({ type: 'turn.started', instance_id: snapshot.instance_id, payload: {} })
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  const frames = readFrames(core)
  assert.deepEqual(frames.map(f => f.type), [
    'adapter.hello', 'adapter.sync_start', 'state.snapshot', 'adapter.sync_end', 'turn.started', 'adapter.bye',
  ])
  const [hello, start, state, end] = frames
  assert.equal(hello.payload.connection_mode, 'persistent')
  assert.ok(hello.payload.adapter_epoch)
  assert.deepEqual(hello.payload.default_blind_spots, ['transient_retry'])
  assert.equal(start.payload.reason, 'bootstrap')
  assert.equal(start.payload.scope, 'full')
  assert.equal(state.payload.sync_id, start.payload.sync_id)
  assert.equal(state.occurred_at, snapshot.occurred_at)
  assert.deepEqual(end.payload, { ...start.payload, snapshot_count: 1 })
  assert.deepEqual(frames.map(f => f.seq), [1, 2, 3, 4, 5, 6])
  assert.equal(new Set(frames.map(f => f.event_id)).size, 6)
  assert.equal(snapshot.payload.sync_id, undefined)
})

test('A malformed extension update is isolated from the next valid message', async t => {
  const { core, path } = await endpointFor(t)
  const adapter = createPersistent(pi, { path })
  t.after(() => adapter.close())
  adapter.send(null)
  adapter.send({ type: 'turn.started', instance_id: snapshot.instance_id, payload: {} })
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(readFrames(core).map(f => f.type), [
    'adapter.hello', 'adapter.sync_start', 'adapter.sync_end', 'turn.started', 'adapter.bye',
  ])
})

test('Partial resync keeps its scope and invalid snapshots prevent full reconciliation', async t => {
  const { core, path } = await endpointFor(t)
  const adapter = createPersistent(pi, { path })
  adapter.sync([snapshot], 'partial')
  adapter.sync([snapshot, { ...snapshot, instance_id: '' }])
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  const frames = readFrames(core)
  const starts = frames.filter(f => f.type === 'adapter.sync_start')
  const ends = frames.filter(f => f.type === 'adapter.sync_end')
  assert.equal(starts.length, 3)
  assert.equal(starts[1].payload.reason, 'resync')
  assert.equal(starts[1].payload.scope, 'partial')
  assert.equal(starts[2].payload.scope, 'full')
  assert.equal(ends.length, 2)
  assert.deepEqual(ends[1].payload, { ...starts[1].payload, snapshot_count: 1 })
  assert.equal(frames.at(-2).payload.sync_id, starts[2].payload.sync_id)
})

test('Disabled extensions stay inert even when handed an explicit endpoint', async t => {
  const { core, path, endpoint } = await endpointFor(t)
  process.env.AGENT_MONITOR_DISABLED = 'true'
  let scanned = false
  const adapter = createPersistent(pi, {
    path,
    syncBatch() {
      scanned = true
      return { snapshots: [], scope: 'full' }
    },
  })
  adapter.send(snapshot)
  adapter.sync([snapshot])
  await adapter.close()
  await endpoint.close()
  assert.equal(scanned, false)
  assert.deepEqual(core.ended, [])
})

test('A reconnect keeps epoch and sequence, discards events and replays only the current cache', async t => {
  const { core, path, endpoint } = await endpointFor(t)
  let latest = snapshot
  const adapter = createPersistent(pi, { path, syncBatch: () => ({ snapshots: [latest] }) })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.equal(core.frames.length, 4))
  await endpoint.close()
  latest = { ...snapshot, payload: { primary_state: 'waiting_input', lifecycle: 'alive' } }
  adapter.send({ ...started, instance_id: 'pi:offline' })

  const next = receiver()
  const restarted = await listen(next, { path })
  t.after(() => restarted.close())
  await t.waitFor(() => assert.ok(next.frames.length >= 4), { timeout: 2000 })
  await adapter.close()
  await t.waitFor(() => assert.equal(next.ended.length, 1))
  const first = readFrames(core)
  const second = readFrames(next)
  assert.deepEqual(second.map(f => f.type), [
    'adapter.hello', 'adapter.sync_start', 'state.snapshot', 'adapter.sync_end', 'adapter.bye',
  ])
  assert.equal(first[0].payload.adapter_epoch, second[0].payload.adapter_epoch)
  assert.ok(second[0].seq > first.at(-1).seq)
  assert.equal(second[1].payload.reason, 'reconnect')
  assert.equal(second[1].payload.scope, 'full')
  assert.notEqual(second[1].payload.sync_id, first[1].payload.sync_id)
  assert.equal(second[2].payload.primary_state, 'waiting_input')
  assert.deepEqual(second[3].payload, { ...second[1].payload, snapshot_count: 1 })
})

test('A silent connection sends a schema-valid heartbeat for all its instances', async t => {
  const { core, path } = await endpointFor(t)
  const adapter = createPersistent(pi, { path, heartbeatMs: 1000, syncBatch: () => ({
    snapshots: [snapshot, { ...snapshot, instance_id: 'pi:second' }],
  }) })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.ok(core.frames.some(f => f.value.type === 'adapter.heartbeat')), { timeout: 2500 })
  const beat = readFrames(core).find(f => f.type === 'adapter.heartbeat')
  assert.equal(beat.payload.interval_ms, 1000)
  assert.equal(beat.instance_id, undefined)
})

test('A persistent connection and its timers let the extension host exit naturally', async t => {
  const { core, path } = await endpointFor(t)
  const extension = `
    import { createPersistent } from './src/transport.js'
    createPersistent(${JSON.stringify(pi)}, { path: process.argv[1] })
    setTimeout(() => {}, 40)
  `
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', extension, path],
    { timeout: 1500 })
  assert.equal(result.stderr, '')
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.equal(readFrames(core)[0].type, 'adapter.hello')
})

test('An unavailable snapshot cache leaves the connection usable without reporting a full empty sync', async t => {
  const { core, path } = await endpointFor(t)
  const adapter = createPersistent(pi, { path, syncBatch() { throw new Error('scan interrupted') } })
  adapter.send(snapshot)
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(readFrames(core).map(f => f.type), ['adapter.hello', 'state.snapshot', 'adapter.bye'])
})

function flood(adapter, count) {
  for (let i = 0; i < count; i++) {
    adapter.send({
      type: 'turn.activity', instance_id: 'pi:main',
      payload: { turn_id: String(i), activity_summary: 'x'.repeat(500) },
    })
  }
}

test('Backpressure favors current snapshots, resyncs after drain and reports drops on heartbeat', async t => {
  const { path, peers } = await stalledMonitor(t)
  let latest = snapshot
  const adapter = createPersistent(pi, { path, syncBatch: () => ({ snapshots: [latest] }), heartbeatMs: 1000 })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.equal(peers.length, 1))
  flood(adapter, 2000)
  adapter.send({ ...snapshot, payload: { ...snapshot.payload, activity_summary: 'superseded' } })
  latest = { ...snapshot, payload: { ...snapshot.payload, activity_summary: 'current' } }
  adapter.send(latest)
  flood(adapter, 500)
  let data = ''
  peers[0].setEncoding('utf8').on('data', chunk => { data += chunk }).resume()
  await t.waitFor(() => assert.ok(data.includes('"adapter.heartbeat"')), { timeout: 2500 })
  const frames = data.trim().split('\n').map(line => JSON.parse(line))
  for (const frame of frames) assert.ok(validFrame(frame), JSON.stringify(validFrame.errors))
  const beat = frames.find(f => f.type === 'adapter.heartbeat')
  assert.ok(beat.payload.dropped_count > 0)
  const retained = frames.filter(f => f.type === 'turn.activity')
  assert.equal(retained.length + beat.payload.dropped_count, 2501)
  assert.equal(retained.at(-1).payload.turn_id, '499')
  assert.equal(frames.some(f => f.payload.activity_summary === 'superseded'), false)
  assert.equal(frames.filter(f => f.payload.activity_summary === 'current').length, 2)
  assert.ok(frames.some(f => f.type === 'adapter.sync_end' && f.payload.reason === 'resync'))
  assert.ok(frames.every((f, i) => i === 0 || frames[i - 1].seq < f.seq))
})

test('A continuously blocked writer disconnects after two seconds and reconnects with a fresh batch', async t => {
  const { path, peers } = await stalledMonitor(t)
  const adapter = createPersistent(pi, { path, syncBatch: () => ({ snapshots: [snapshot] }) })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.equal(peers.length, 1))
  const start = performance.now()
  flood(adapter, 2000)
  await t.waitFor(() => assert.equal(peers.length, 2), { timeout: 4000 })
  assert.ok(performance.now() - start >= 1950)
  let data = ''
  peers[1].setEncoding('utf8').on('data', chunk => { data += chunk }).resume()
  await t.waitFor(() => assert.ok(data.includes('"adapter.sync_end"')))
  const frames = data.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(frames.map(f => f.type), [
    'adapter.hello', 'adapter.sync_start', 'state.snapshot', 'adapter.sync_end',
  ])
  assert.equal(frames[1].payload.reason, 'reconnect')
})

test('Graceful close flushes queued terminal state before bye when the reader is ready', async t => {
  const { path, core } = await endpointFor(t)
  const adapter = createPersistent(pi, { path })
  flood(adapter, 1500)
  adapter.send({ type: 'instance.ended', instance_id: snapshot.instance_id, payload: { reason: 'exited' } })
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  assert.deepEqual(readFrames(core).slice(-2).map(f => f.type), ['instance.ended', 'adapter.bye'])
})

test('A stalled reader cannot hold extension shutdown open', async t => {
  const { path, peers } = await stalledMonitor(t)
  const adapter = createPersistent(pi, { path })
  await t.waitFor(() => assert.equal(peers.length, 1))
  flood(adapter, 1500)
  let done = false
  adapter.close().then(() => { done = true })
  await t.waitFor(() => assert.ok(done), { timeout: 400 })
  await adapter.close()
})

test('A one-shot scanner skips an incomplete batch so missing instances retain their leases', async t => {
  const { core, path } = await endpointFor(t)
  const scanner = { ...pi, source_kind: 'poller', adapter_id: 'pi-scan' }
  const payload = { sync_id: 'batch', scope: 'full', reason: 'bootstrap' }
  const start = { type: 'adapter.sync_start', payload }
  const end = { type: 'adapter.sync_end', payload }
  await sendOnce(scanner, [start, { ...snapshot, instance_id: '' }, end], { path })
  await sendOnce(scanner, [start, snapshot, end], { path })
  await t.waitFor(() => assert.ok(core.frames.length >= 3))
  const frames = readFrames(core)
  assert.deepEqual(frames.map(f => f.type), ['adapter.sync_start', 'state.snapshot', 'adapter.sync_end'])
  assert.equal(frames[1].occurred_at, snapshot.occurred_at)
  assert.ok(frames.every(f => f.seq === undefined))
})

test('A large read-only scan crosses multiple drains without restarting or ending early', async t => {
  const { path, core } = await endpointFor(t)
  const states = Array.from({ length: 700 }, (_, index) => ({
    ...snapshot, instance_id: 'pi:' + index, payload: { ...snapshot.payload, activity_summary: 'a'.repeat(500) },
  }))
  const adapter = createPersistent(pi, { path, syncBatch: () => ({ snapshots: states }) })
  t.after(() => adapter.close())
  await adapter.close()
  await t.waitFor(() => assert.equal(core.ended.length, 1))
  const frames = readFrames(core)
  assert.equal(frames.filter(f => f.type === 'adapter.sync_start').length, 1)
  assert.equal(frames.at(-2).payload.snapshot_count, states.length)
  assert.deepEqual(frames.filter(f => f.instance_id).map(f => f.instance_id), states.map(f => f.instance_id))
})

test('a reconnect cannot promote a partial cache into a full reconciliation', async t => {
  const { core, path, endpoint } = await endpointFor(t)
  let scope = 'full'
  const adapter = createPersistent(pi, { path, syncBatch: () => ({ snapshots: [snapshot], scope }) })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.equal(core.frames.length, 4))
  assert.equal(readFrames(core)[1].payload.scope, 'full')
  await endpoint.close()
  scope = 'partial'
  const next = receiver()
  const restarted = await listen(next, { path })
  t.after(() => restarted.close())
  await t.waitFor(() => assert.ok(next.frames.length >= 4), { timeout: 2000 })
  const [, start, , end] = readFrames(next)
  assert.equal(start.payload.reason, 'reconnect')
  assert.equal(start.payload.scope, 'partial')
  assert.deepEqual(end.payload, { ...start.payload, snapshot_count: 1 })
})

test('a partial or unavailable syncBatch suppresses heartbeats until a full batch returns', async t => {
  const { core, path } = await endpointFor(t)
  let batch = { snapshots: [snapshot], scope: 'partial' }
  const adapter = createPersistent(pi, { path, heartbeatMs: 1000, syncBatch: () => batch })
  t.after(() => adapter.close())
  await t.waitFor(() => assert.equal(core.frames.length, 4))
  assert.equal(readFrames(core)[1].payload.scope, 'partial')
  // Wait past one heartbeat interval while partial, then while undefined: zero heartbeats.
  await new Promise(resolve => setTimeout(resolve, 1150))
  batch = undefined
  await new Promise(resolve => setTimeout(resolve, 1150))
  assert.equal(core.frames.some(f => f.value.type === 'adapter.heartbeat'), false)
  // Once the batch becomes full again, heartbeats resume.
  batch = { snapshots: [snapshot], scope: 'full' }
  await t.waitFor(() => assert.ok(core.frames.some(f => f.value.type === 'adapter.heartbeat')), { timeout: 2000 })
  assert.ok(readFrames(core).some(f => f.type === 'adapter.heartbeat'))
})
