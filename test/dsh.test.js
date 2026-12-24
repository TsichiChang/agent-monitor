import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import { apply } from '../src/adapters/dsh.js'
import { MonitorCore } from '../src/core.js'
import { validFrame, validReadModel } from '../src/schema.js'
import { listen } from '../src/transport.js'

function agent(id, status = 'idle', header = {}) {
  return { id, status, session: { id, header: { cwd: '/project', ...header } } }
}

async function setup(t, initial = [], requests = [], status) {
  const dir = mkdtempSync('/tmp/am-dsh-')
  const path = dir + '/ingest.sock'
  for (const [key, value] of Object.entries({ AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '' })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const bus = new EventEmitter()
  let dispose
  let core
  let endpoint
  const frames = []
  async function connect() {
    core = new MonitorCore()
    endpoint = await listen({
      ingest(frame, id) { frames.push(frame); core.ingest(frame, id) },
      eof(id) { core.eof(id) },
      record(error) { assert.fail(error) },
    }, { path })
  }
  t.after(async () => {
    await dispose?.()
    await endpoint?.close()
    rmSync(dir, { recursive: true, force: true })
    assert.ok(frames.every(frame => validFrame(frame)))
    assert.ok(validReadModel(core.snapshot()))
  })
  await connect()
  const ctx = {
    agents: { list: () => initial },
    inject(names, start) {
      if (!status) return
      assert.deepEqual(names, ['sessionStatus'])
      start({ sessionStatus: status, effect: fn => t.after(fn()) })
    },
    typertGateway: { getPendingRemoteEvents: () => [...requests] },
    on(name, fn) { bus.on(name, fn) },
    effect(start) { dispose = start() },
  }
  apply(ctx)
  const row = (id, harness = 'dsh') => core.snapshot().sessions.find(s => s.session_id === harness + ':' + id)
  return {
    bus, frames, row, ctx,
    async reconnect() { await endpoint.close(); await connect() },
    async close() { await dispose(); dispose = null },
    turn(a, type, data) { bus.emit('session/event', a.session, { type, data }) },
    async expect(id, state) { await t.waitFor(() => assert.equal(row(id)?.aggregated_state, state)) },
  }
}

test('DSH observes concurrent agents without reading transcripts or deciding requests', async t => {
  const first = agent('one', 'running')
  const second = agent('two')
  const m = await setup(t, [first])
  await m.expect('one', 'working')
  m.bus.emit('agent/created', { agent: second })
  await m.expect('two', 'idle')
  m.turn(second, 'turn/start', { turn: 1 })
  m.turn(second, 'user/message', { content: 'PRIVATE' })
  m.turn(second, 'approval/asked', { id: 'automatic', reason: 'PRIVATE' })
  m.turn(second, 'approval/decided', { id: 'automatic', outcome: 'rejected' })
  m.turn(second, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await m.expect('two', 'finished')
  assert.equal(m.row('one').aggregated_state, 'working')
  assert.equal(m.row('two').instances[0].lifecycle, 'alive')
  assert.equal(m.row('two').instances[0].metadata.cwd, '/project')
  m.bus.emit('agent/error', { agent: first, turn: 3, error: Error('PRIVATE') })
  m.turn(first, 'turn/end', { turn: 3, reason: { kind: 'error', error: { message: 'PRIVATE' } } })
  await m.expect('one', 'error')
  m.turn(first, 'turn/start', { turn: 4 })
  m.turn(first, 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await m.expect('one', 'idle')
  assert.equal(m.frames.filter(f => f.type === 'error.occurred').length, 1)
  assert.ok(!m.frames.some(f => f.type.startsWith('hitl.')))
  assert.ok(!JSON.stringify(m.frames).includes('PRIVATE'))
  assert.equal(m.bus.listenerCount('approval/request'), 0)
  assert.equal(m.bus.listenerCount('user-questions/request'), 0)
  m.bus.emit('agent/disposed', { agent: second })
  await t.waitFor(() => assert.equal(m.row('two').instances[0].lifecycle, 'ended'))
})

test('DSH preserves separate blockers on reconnect and releases only the last request of each kind', async t => {
  const pending = [
    { agentId: 'a', event: 'approval/request' }, { agentId: 'a', event: 'approval/request' },
    { agentId: 'a', event: 'user-questions/request' }, { agentId: 'b', event: 'unrelated' },
  ]
  const m = await setup(t, [agent('a', 'running'), agent('b', 'running')], pending)
  await m.expect('a', 'waiting_input')
  const blockers = () => m.row('a').instances[0].pending_blockers.map(b => b.kind).sort()
  assert.deepEqual(blockers(), ['permission_approval', 'user_question'])
  await m.reconnect()
  await m.expect('a', 'waiting_input')
  await m.expect('b', 'working')
  assert.deepEqual(blockers(), ['permission_approval', 'user_question'])
  pending.splice(2, 1)
  pending.shift()
  await t.waitFor(() => assert.deepEqual(blockers(), ['permission_approval']))
  pending.shift()
  await m.expect('a', 'working')
  pending.push({ agentId: 'b', event: 'user-questions/request' })
  await m.expect('b', 'waiting_input')
  await m.close()
  await t.waitFor(() => assert.equal(m.frames.at(-1).type, 'adapter.bye'))
})

test('DSH aggregates only explicit subagents and keeps forks independent', async t => {
  const main = agent('main')
  const child = agent('child', 'running', { origin: 'subagent', parentSession: 'main' })
  const fork = agent('fork', 'idle', { parentSession: 'main' })
  const m = await setup(t, [main, child, fork], [{ agentId: 'child', event: 'approval/request' }])
  await m.expect('main', 'waiting_input')
  await m.expect('fork', 'idle')
  assert.equal(m.row('fork').instances[0].forked_from, 'dsh:main')
  assert.equal(m.row('main').instances.length, 2)
  assert.equal(m.row('child'), undefined)
  m.turn(fork, 'turn/end', { turn: 3, reason: { kind: 'forked' } })
  m.turn(fork, 'turn/end', { turn: 4, reason: { kind: 'interrupted' } })
  m.turn(child, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await t.waitFor(() => assert.equal(m.row('main').counts_by_state.finished, 1))
  assert.equal(m.row('fork').aggregated_state, 'idle')
  assert.equal(m.row('main').attention_instances.length, 0)
})

test('DSH seeded forks own their live turns and nested agents, even without a source ID', async t => {
  const main = agent('main')
  const branch = agent('branch', 'idle', { isSeeded: true })
  branch.session.firstLiveSeq = 12
  const nested = agent('nested', 'idle', { isSeeded: true, parentSession: 'branch' })
  const worker = agent('worker', 'running', { isSeeded: true, origin: 'subagent', parentSession: 'nested' })
  const m = await setup(t, [main, branch])
  m.bus.emit('agent/created', { agent: nested })
  m.bus.emit('agent/created', { agent: worker })
  m.bus.emit('session/event', branch.session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  m.bus.emit('session/event', branch.session, { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } })
  m.turn(main, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await m.expect('main', 'finished')
  assert.equal(m.row('branch').aggregated_state, 'idle')
  assert.equal(m.row('branch').instances[0].role, 'fork')
  assert.equal(m.row('branch').instances[0].forked_from, undefined)
  assert.equal(m.row('nested').instances.length, 2)
  const root = () => m.row('nested').instances.find(i => i.instance_id === 'dsh:nested')
  assert.equal(root().forked_from, 'dsh:branch')
  assert.equal(root().parent_instance_id, null)
  m.bus.emit('session/event', branch.session, { type: 'turn/start', seq: 12, data: { turn: 2 } })
  await m.expect('branch', 'working')
  await m.reconnect()
  await m.expect('branch', 'working')
  assert.equal(m.row('branch').instances[0].role, 'fork')
  assert.equal(root().forked_from, 'dsh:branch')
  assert.equal(m.row('main').aggregated_state, 'finished')
})

test('DSH follows host read confirmations for the same session and turn without modifying DSH', async t => {
  const events = new EventEmitter()
  const status = {
    async *follow(signal) {
      for await (const [frame] of on(events, 'frame', { signal })) yield frame
    },
  }
  const branch = agent('branch', 'running', { isSeeded: true })
  const main = agent('main', 'running')
  const m = await setup(t, [branch, main], [], status)
  const finish = (a, turn) => m.turn(a, 'turn/end', { turn, reason: { kind: 'completed' } })
  finish(branch, 4)
  await m.expect('branch', 'finished')
  const instance = () => m.row('branch').instances[0]
  const original = instance().state_since
  const record = { sessionId: 'branch', completedTurn: 4, readTurn: 4, failed: false, manualUnread: false }
  const update = delta => events.emit('frame', { type: 'changed', state: { ...record, ...delta } })
  finish(main, 4)
  await m.expect('main', 'finished')
  events.emit('frame', { type: 'baseline', items: [{ ...record, readTurn: 3 }] })
  update({ manualUnread: true })
  update({ failed: true })
  update({})
  await t.waitFor(() => assert.equal(instance().metadata.completion_read, true))
  assert.equal(instance().state_since, original)
  assert.equal(m.row('main').instances[0].metadata.completion_read, false)
  await m.reconnect()
  await m.expect('branch', 'finished')
  assert.equal(instance().metadata.completion_read, true)
  m.turn(branch, 'turn/start', { turn: 5 })
  finish(branch, 5)
  update({})
  update({ completedTurn: 5, readTurn: 4 })
  update({ completedTurn: 5, readTurn: 5, failed: true })
  update({ completedTurn: 5, readTurn: 5, manualUnread: true })
  update({ sessionId: 'main' })
  await t.waitFor(() => assert.equal(m.row('main').instances[0].metadata.completion_read, true))
  assert.equal(instance().metadata.completion_read, false)
  update({ completedTurn: 5, readTurn: 5 })
  await t.waitFor(() => assert.equal(instance().metadata.completion_read, true))
})

test('DSH keeps pending requests across gateway errors and isolates observation failures', async t => {
  const first = agent('a', 'running')
  const m = await setup(t, [first], [{ agentId: 'a', event: 'approval/request' }])
  await m.expect('a', 'waiting_input')
  assert.doesNotThrow(() => m.bus.emit('agent/created', { agent: {} }))
  let attempts = 0
  m.ctx.typertGateway.getPendingRemoteEvents = () => { attempts++; throw Error('gateway unavailable') }
  await t.waitFor(() => assert.ok(attempts > 0))
  assert.equal(m.row('a').aggregated_state, 'waiting_input')
  m.ctx.typertGateway.getPendingRemoteEvents = () => []
  await m.expect('a', 'working')
  m.turn(first, 'turn/end', { turn: 1, reason: { kind: 'blocked' } })
  await m.expect('a', 'error')
})

test('Web and Desktop with identical IDs keep separate parents, requests and lifetimes after reconnect', async t => {
  const web = agent('same', 'running')
  const m = await setup(t, [web], [{ agentId: 'same', event: 'approval/request' }])
  await m.expect('same', 'waiting_input')
  const bus = new EventEmitter()
  const parent = agent('same')
  const child = agent('child', 'running', { origin: 'subagent', parentSession: 'same' })
  let dispose
  apply({
    profileContext: { name: 'desktop' },
    agents: { list: () => [parent, child] },
    typertGateway: { getPendingRemoteEvents: () => [{ agentId: 'child', event: 'user-questions/request' }] },
    on(name, listener) { bus.on(name, listener) },
    effect(start) { dispose = start() },
  })
  try {
    const check = () => {
      const desktop = m.row('same', 'dsh-desktop')
      assert.equal(desktop?.aggregated_state, 'waiting_input')
      assert.equal(desktop.instances.length, 2)
      const kid = desktop.instances.find(row => row.instance_id === 'dsh-desktop:child')
      assert.equal(kid.parent_instance_id, 'dsh-desktop:same')
      assert.equal(kid.reason, 'user_question')
      assert.equal(m.row('same')?.root_reason, 'permission_approval')
      assert.equal(m.row('same').instances.length, 1)
    }
    await t.waitFor(check)
    await m.reconnect()
    await t.waitFor(check)
    await dispose()
    dispose = null
    await t.waitFor(() => assert.equal(m.row('same', 'dsh-desktop').instances[0].lifecycle, 'ended'))
    assert.equal(m.row('same').root_reason, 'permission_approval')
  } finally {
    await dispose?.()
  }
})
