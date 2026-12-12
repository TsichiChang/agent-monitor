import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import extension from '../src/adapters/pi.js'
import { readFrame } from '../src/schema.js'
import { listen } from '../src/transport.js'

async function monitor(t) {
  const dir = mkdtempSync('/tmp/am-pi-')
  const path = dir + '/ingest.sock'
  const saved = new Map()
  for (const [name, value] of Object.entries({ AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '' })) {
    saved.set(name, process.env[name])
    process.env[name] = value
  }
  const frames = []
  const ended = []
  const errors = []
  const receiver = {
    ingest(value) {
      const result = readFrame(value)
      if (result.error) errors.push(result.error)
      else frames.push(result.frame)
    },
    eof(id) { ended.push(id) },
    record(error) { errors.push(error) },
  }
  let endpoint
  async function connect() { endpoint = await listen(receiver, { path }) }
  async function disconnect() {
    await endpoint?.close()
    endpoint = undefined
  }
  t.after(async () => {
    await disconnect()
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })
  await connect()
  return { frames, ended, disconnect, connect }
}

function load(t, sessionId = 'main', context = {}) {
  const handlers = new Map()
  const ctx = {
    mode: 'rpc', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => sessionId, getSessionName: () => 'demo' },
    ...context,
  }
  extension({
    on(type, handler) {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
  })
  function emit(type, props) {
    return handlers.get(type)?.(Object.freeze({ type, ...props }), ctx)
  }
  t.after(() => emit('session_shutdown', { reason: 'quit' }))
  return { handlers, emit, ctx }
}

test('The pi factory leaves UI, input, tools and trust decisions alone and flushes shutdown over UDS', async t => {
  const { frames, ended } = await monitor(t)
  const { handlers, emit } = load(t)
  for (const type of ['input', 'project_trust', 'mcp_servers_change', 'user_bash', 'before_provider_request',
    'context', 'tool_call', 'tool_result', 'agent_before_settle', 'session_before_fork']) {
    assert.equal(handlers.has(type), false)
  }
  assert.equal(emit('agent_start'), undefined)
  assert.equal(emit('session_start', { reason: 'startup' }), undefined)
  assert.equal(emit('session_before_compact', { reason: 'manual' }), undefined)
  emit('session_compact', { reason: 'manual' })
  assert.equal(emit('agent_start'), undefined)
  assert.equal(emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } }), undefined)
  emit('agent_settled', { aborted: false })
  await emit('session_shutdown', { reason: 'quit' })
  await t.waitFor(() => assert.equal(ended.length, 1))
  assert.equal(frames[0].type, 'adapter.hello')
  assert.ok(frames[0].payload.default_blind_spots.includes('transient_retry'))
  assert.deepEqual(frames.slice(1, 4).map(f => f.type), ['adapter.sync_start', 'adapter.sync_end', 'instance.started'])
  const [start] = frames.filter(f => f.type === 'instance.started')
  assert.equal(start.instance_id, `pi:${process.pid}:main`)
  assert.equal(start.payload.metadata.title, 'demo')
  assert.equal(start.payload.process.pid, process.pid)
  assert.equal(start.payload.process.shared, false)
  assert.deepEqual(frames.slice(-5).map(f => f.type), [
    'turn.started', 'turn.activity', 'turn.ended', 'instance.ended', 'adapter.bye',
  ])
  assert.equal(handlers.size, 0)
})

test('Reconnect keeps the live question and epoch, then reload hands off the result to a new epoch', async t => {
  const { frames, ended, disconnect, connect } = await monitor(t)
  const first = load(t)
  first.emit('session_start', { reason: 'startup' })
  first.emit('agent_start')
  first.emit('ui_prompt_start', { kind: 'select', title: 'private' })
  await t.waitFor(() => assert.equal(frames.at(-1)?.type, 'hitl.requested'))
  const ask = frames.at(-1)
  const originalEpoch = frames[0].payload.adapter_epoch
  await disconnect()
  await connect()
  await t.waitFor(() => assert.equal(frames.at(-1)?.type, 'adapter.sync_end'))
  const [hello, sync, current] = frames.slice(-4)
  assert.equal(hello.payload.adapter_epoch, originalEpoch)
  assert.equal(hello.adapter_id, ask.adapter_id)
  assert.ok(hello.seq > ask.seq)
  assert.equal(sync.payload.reason, 'reconnect')
  assert.equal(current.payload.sync_id, sync.payload.sync_id)
  assert.equal(current.occurred_at, ask.occurred_at)
  assert.equal(current.payload.primary_state, 'waiting_input')
  assert.deepEqual(current.payload.pending_blockers, [ask.payload])
  first.emit('ui_prompt_end', { kind: 'select' })
  first.emit('agent_settled', { aborted: false })
  await first.emit('session_shutdown', { reason: 'reload' })
  await t.waitFor(() => assert.equal(ended.length, 2))
  assert.equal(first.handlers.size, 0)
  assert.equal(frames.at(-2).type, 'turn.ended')
  const next = load(t, 'main', { sessionManager: first.ctx.sessionManager })
  next.emit('session_start', { reason: 'reload' })
  await t.waitFor(() => assert.equal(frames.at(-1)?.type, 'adapter.sync_end'))
  assert.notEqual(frames.at(-4).payload.adapter_epoch, originalEpoch)
  assert.equal(frames.at(-2).payload.reason, 'turn_completed')
  assert.equal(frames.at(-2).instance_id, ask.instance_id)
  assert.equal(frames.filter(f => f.type === 'turn.ended').length, 1)
  assert.equal(frames.filter(f => f.type === 'instance.started').length, 1)
  assert.equal(frames.filter(f => f.type === 'instance.ended').length, 0)
  await next.emit('session_shutdown', { reason: 'new' })
  await t.waitFor(() => assert.equal(ended.length, 3))
})

test('SDK sessions have separate leases and all active process fingerprints reflect sharing', async t => {
  const { frames, ended } = await monitor(t)
  const a = load(t, 'first')
  const b = load(t, 'second')
  a.emit('session_start', { reason: 'startup' })
  b.emit('session_start', { reason: 'startup' })
  await t.waitFor(() => assert.equal(frames.filter(f => f.type === 'instance.started').length, 2))
  const starts = frames.filter(f => f.type === 'instance.started')
  assert.notEqual(starts[0].adapter_id, starts[1].adapter_id)
  for (const { instance_id } of starts) {
    const latest = frames.findLast(f => f.instance_id === instance_id && f.payload.process)
    assert.equal(latest.payload.process.shared, true)
    assert.ok(latest.payload.blind_spots.includes('process_liveness'))
  }
  const { observePiSession } = await import('../src/adapters/pi.js')
  await observePiSession('second', { type: 'session_disposed' })
  await t.waitFor(() => assert.equal(ended.length, 1))
  assert.equal(frames.find(f => f.type === 'instance.ended').instance_id, `pi:${process.pid}:second`)
  assert.equal(b.handlers.size, 0)
  a.emit('agent_start')
  await a.emit('session_shutdown', { reason: 'quit' })
  await t.waitFor(() => assert.equal(ended.length, 2))
  assert.equal(frames.findLast(f => f.type === 'turn.started').instance_id, `pi:${process.pid}:first`)
  assert.equal(frames.filter(f => f.type === 'instance.ended').length, 2)
})

test('An explicit host cancellation or fatal failure releases the lease without a second shutdown event', async t => {
  const { frames, ended } = await monitor(t)
  const { observePiSession } = await import('../src/adapters/pi.js')
  for (const outcome of [{ type: 'session_cancelled' }, { type: 'run_result', outcome: 'error', fatal: true }]) {
    const { emit, handlers } = load(t, outcome.type)
    emit('session_start', { reason: 'new' })
    emit('agent_start')
    observePiSession(outcome.type, { type: 'agent_start' })
    const count = ended.length
    await observePiSession(outcome.type, outcome)
    assert.equal(handlers.size, 0)
    await t.waitFor(() => assert.equal(ended.length, count + 1))
    assert.equal(frames.at(-1).type, 'adapter.bye')
    assert.equal(frames.at(-2).type, outcome.fatal ? 'error.occurred' : 'instance.ended')
    assert.equal(frames.at(-3).type, 'turn.started')
  }
})

test('Disabling observation skips registration, and a stale or unidentified context leaves pi in control', async t => {
  const { frames } = await monitor(t)
  process.env.AGENT_MONITOR_DISABLED = '1'
  const disabled = load(t)
  assert.equal(disabled.handlers.size, 0)
  delete process.env.AGENT_MONITOR_DISABLED
  for (const getSessionId of [() => undefined, () => { throw Error('stale context') }]) {
    const { emit } = load(t, 'lost', { sessionManager: { getSessionId } })
    assert.equal(emit('session_start', { reason: 'startup' }), undefined)
    assert.equal(emit('session_before_compact'), undefined)
    assert.equal(emit('ui_prompt_start', { kind: 'confirm' }), undefined)
    assert.equal(await emit('session_shutdown', { reason: 'quit' }), undefined)
  }
  assert.deepEqual(frames, [])
})

test('Late binding with queued input sends an inferred snapshot and waits for an actual agent run', async t => {
  const { frames, ended } = await monitor(t)
  const { emit } = load(t, 'joining', { hasPendingMessages: () => true })
  emit('session_start', { reason: 'startup' })
  emit('agent_start')
  await emit('session_shutdown', { reason: 'quit' })
  await t.waitFor(() => assert.equal(ended.length, 1))
  const [hello, , snapshot, , start] = frames
  assert.equal(snapshot.type, 'state.snapshot')
  assert.equal(snapshot.payload.primary_state, 'idle')
  assert.equal(snapshot.payload.confidence, 'inferred')
  assert.ok(snapshot.payload.blind_spots.includes('turn_boundary'))
  assert.ok(!hello.payload.default_blind_spots.includes('turn_boundary'))
  assert.equal(start.type, 'turn.started')
})
