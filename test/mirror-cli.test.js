import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validFrame } from '../src/schema.js'
import { listen } from '../src/transport.js'

const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))

test('Each host mirrors requests one way and reconciles only its own instances',
  { timeout: 6000 }, async t => {
    const dir = mkdtempSync('/tmp/monitor-hosts-')
    const path = dir + '/in.sock'
    const env = { ...process.env, AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '0' }
    const streams = new Map()
    const errors = []
    const endpoint = await listen({
      ingest(frame, connection) {
        if (!streams.has(connection)) streams.set(connection, [])
        streams.get(connection).push(frame)
      },
      eof() {},
      record(error) { errors.push(error) },
    }, { path })
    t.after(async () => {
      await endpoint.close()
      rmSync(dir, { recursive: true, force: true })
    })

    async function host(harness, messages) {
      const child = spawn(process.execPath, [bin, 'mirror', harness], { env, stdio: ['pipe', 'pipe', 'inherit'] })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stdin.end('{bad json}\n' + messages.map(value => JSON.stringify(value)).join('\n') + '\n')
      const [status] = await once(child, 'close')
      assert.equal(status, 0)
      assert.equal(output, '')
    }

    await Promise.all([
      ...['a', 'b'].map(threadId => host('codex', [
        { method: 'turn/started', params: { threadId, turn: { id: 't', status: 'inProgress' } } },
        { method: 'item/commandExecution/requestApproval', id: 0,
          params: { threadId, turnId: 't', itemId: 'tool', command: 'PRIVATE' } },
        { method: 'serverRequest/resolved', params: { threadId, requestId: 0 } },
      ])),
      host('agy', [
        { method: 'session/prompt', id: 4, params: { sessionId: 's', prompt: [] } },
        { method: 'elicitation/create', id: 1, params: { sessionId: 's', mode: 'form', message: 'PRIVATE' } },
        { id: 1, result: { action: 'cancel' } },
        { id: 4, result: { stopReason: 'end_turn' } },
      ]),
    ])
    assert.deepEqual(errors, [])
    assert.equal(streams.size, 3)
    const ids = new Set()
    for (const frames of streams.values()) {
      assert.equal(frames[0].type, 'adapter.hello')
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
