import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { fingerprint, probeProcess } from '../src/process.js'

test('A fingerprint distinguishes a living process, PID reuse and exit', async t => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill() })
  await once(child, 'spawn')
  const live = fingerprint(child.pid, true)
  assert.equal(live.pid, child.pid)
  assert.equal(live.shared, true)
  assert.match(live.started_at, /Z$/)
  assert.equal(probeProcess(live), true)
  assert.equal(probeProcess({ ...live, started_at: '2000-01-01T00:00:00.000Z' }), false)
  child.kill()
  await once(child, 'exit')
  assert.equal(probeProcess(live), false)
  assert.equal(fingerprint(child.pid), undefined)
})
