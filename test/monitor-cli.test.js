import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { validReadModel } from '../src/schema.js'

const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))

test('A temporary monitor prints canonical state from a native hook and removes its socket on shutdown',
  { timeout: 6000 }, async t => {
    const dir = mkdtempSync('/tmp/monitor-cli-')
    const path = dir + '/in.sock'
    const env = { ...process.env, AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '0' }
    const server = spawn(process.execPath, [bin, 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    t.after(() => {
      if (server.exitCode === null && !server.signalCode) server.kill()
      rmSync(dir, { recursive: true, force: true })
    })
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
    async function read() {
      const { value, done } = await lines.next()
      assert.equal(done, false)
      const snapshot = JSON.parse(value)
      assert.ok(validReadModel(snapshot), JSON.stringify(validReadModel.errors))
      return snapshot.sessions
    }

    assert.deepEqual(await read(), [])
    assert.ok(existsSync(path))
    for (const [hook_event_name, state] of [
      ['SessionStart', 'idle'], ['UserPromptSubmit', 'working'], ['Stop', 'finished'],
    ]) {
      const input = JSON.stringify({
        hook_event_name, session_id: 'demo', source: 'startup', last_assistant_message: 'PRIVATE',
      })
      const out = execFileSync(process.execPath, [bin, 'hook', 'claude'], { input, env, encoding: 'utf8' })
      assert.equal(out, '')
      const [session] = await read()
      assert.equal(session.aggregated_state, state)
      assert.equal(session.root_instance_id, 'claude:demo')
      assert.doesNotMatch(JSON.stringify(session), /PRIVATE/)
    }
    server.kill('SIGTERM')
    const [code] = await once(server, 'exit')
    assert.equal(code, 0)
    assert.equal(existsSync(path), false)
  })
