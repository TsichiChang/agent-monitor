import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MonitorCore } from '../src/core.js'
import { validFrame } from '../src/schema.js'
import { listen } from '../src/transport.js'

const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))

async function mirror(t, ...hosts) {
  const dir = mkdtempSync('/tmp/monitor-hosts-')
  const path = dir + '/in.sock'
  const env = {
    ...process.env, AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '0',
    AGENT_MONITOR_AGY_DATA_DIR: dir,
  }
  const streams = new Map()
  const errors = []
  const done = Promise.withResolvers()
  let closed = 0
  const endpoint = await listen({
    ingest(frame, connection) {
      if (!streams.has(connection)) streams.set(connection, [])
      streams.get(connection).push(frame)
    },
    eof() { if (++closed === hosts.length) done.resolve() },
    record(error) { errors.push(error) },
  }, { path })
  t.after(async () => {
    await endpoint.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function host([harness, messages]) {
    const child = spawn(process.execPath, [bin, 'mirror', harness], { env, stdio: ['pipe', 'pipe', 'inherit'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stdin.end('{bad json}\n' + messages.map(value => JSON.stringify(value)).join('\n') + '\n')
    const [status] = await once(child, 'close')
    assert.equal(status, 0)
    assert.equal(output, '')
  }

  await Promise.all(hosts.map(host))
  await done.promise
  assert.deepEqual(errors, [])
  return [...streams.values()]
}

test('Each host mirrors requests one way and reconciles only its own instances',
  { timeout: 6000 }, async t => {
    const streams = await mirror(t,
      ...['a', 'b'].map(threadId => ['codex', [
        { method: 'turn/started', params: { threadId, turn: { id: 't', status: 'inProgress' } } },
        { method: 'item/commandExecution/requestApproval', id: 0,
          params: { threadId, turnId: 't', itemId: 'tool', command: 'PRIVATE' } },
        { method: 'serverRequest/resolved', params: { threadId, requestId: 0 } },
      ]]),
      ['agy', [
        { method: 'session/prompt', id: 4, params: { sessionId: 's', prompt: [] } },
        { method: 'elicitation/create', id: 1, params: { sessionId: 's', mode: 'form', message: 'PRIVATE' } },
        { id: 1, result: { action: 'cancel' } },
        { id: 4, result: { stopReason: 'end_turn' } },
      ]],
    )
    assert.equal(streams.length, 3)
    const ids = new Set()
    for (const frames of streams) {
      assert.equal(frames[0].type, 'adapter.hello')
      assert.equal(frames[0].source_kind, frames[0].harness === 'codex' ? 'daemon' : 'acp')
      ids.add(frames[0].adapter_id)
      assert.equal(frames.at(-1).type, 'adapter.bye')
      assert.doesNotMatch(JSON.stringify(frames), /PRIVATE/)
      for (const frame of frames) assert.ok(validFrame(frame), JSON.stringify(validFrame.errors))
      const request = frames.find(frame => frame.type === 'hitl.requested')
      const resolved = frames.find(frame => frame.type === 'hitl.resolved')
      assert.ok(request?.payload.blocker_id)
      assert.equal(resolved?.payload.blocker_id, request.payload.blocker_id)
    }
    assert.equal(ids.size, 3)
  })

test('Codex thread startup preserves native time and approval or failure across the wire',
  { timeout: 6000 }, async t => {
    const [frames] = await mirror(t, ['codex', [
      { method: 'thread/started', params: { thread: {
        id: 'approve', updatedAt: 1700000000, status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      } } },
      { method: 'thread/started', params: { thread: {
        id: 'failed', updatedAt: 1700000000, status: { type: 'systemError' },
      } } },
    ]])
    const core = new MonitorCore()
    for (const frame of frames) core.ingest(frame)
    const instances = core.snapshot().sessions.flatMap(s => s.instances)
    assert.deepEqual(instances.map(i => [i.instance_id, i.primary_state, i.state_since]), [
      ['codex:approve', 'waiting_input', '2023-11-14T22:13:20.000Z'],
      ['codex:failed', 'error', '2023-11-14T22:13:20.000Z'],
    ])
  })

test('A mirror reconciles lost coverage once while retaining its other live instances',
  { timeout: 6000 }, async t => {
    const status = (threadId, type) => ({ method: 'thread/status/changed', params: { threadId, status: { type } } })
    const child = state => ({
      method: 'session/update', params: {
        sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'lost', state: { state } },
      },
    })
    const streams = await mirror(t,
      ['codex', [status('root', 'active'), status('lost', 'active'), status('lost', 'notLoaded'), status('lost', 'notLoaded')]],
      ['agy', [
        { method: 'session/prompt', id: 4, params: { sessionId: 'root' } },
        child('running'), child('unknown'), child('unknown'),
      ]],
    )
    for (const frames of streams) {
      const core = new MonitorCore()
      for (const frame of frames) core.ingest(frame)
      const instances = core.snapshot().sessions.flatMap(s => s.instances)
      const find = id => instances.find(i => i.instance_id === frames[0].harness + ':' + id)
      assert.partialDeepStrictEqual(find('lost'), { primary_state: 'stale', reason: 'process_lost', lifecycle: 'alive' })
      assert.equal(find('root').primary_state, 'working')
      assert.equal(frames.filter(f => f.type === 'adapter.sync_end' && f.payload.reason === 'resync').length, 1)
    }
  })
