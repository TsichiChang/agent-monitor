import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { callerFingerprint, fingerprint, probeProcess } from '../src/process.js'

const processModule = fileURLToPath(new URL('../src/process.js', import.meta.url))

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

test('callerFingerprint resolves direct callers, unwraps transient hook shells and ignores invalid PIDs', () => {
  assert.equal(callerFingerprint(0), undefined)
  assert.equal(callerFingerprint(1), undefined)
  assert.equal(callerFingerprint(-5), undefined)
  assert.equal(callerFingerprint(Number.NaN), undefined)

  const script = `import { callerFingerprint } from ${JSON.stringify(processModule)}; console.log(JSON.stringify(callerFingerprint()))`

  // Direct parent: child Node reports this test process with shared: true.
  const direct = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 3000 })
  assert.equal(direct.status, 0, direct.stderr)
  const directFp = JSON.parse(direct.stdout)
  assert.equal(directFp.pid, process.pid)
  assert.equal(directFp.shared, true)
  assert.equal(probeProcess(directFp), true)

  // Transient /bin/sh -c wrapper unwraps to the grandparent test process.
  const shellCmd = `${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(script)}; true`
  const viaSh = spawnSync('/bin/sh', ['-c', shellCmd], { encoding: 'utf8', timeout: 3000 })
  assert.equal(viaSh.status, 0, viaSh.stderr)
  const viaShFp = JSON.parse(viaSh.stdout)
  assert.equal(viaShFp.pid, process.pid)
  assert.equal(viaShFp.shared, true)

  // Login shell wrapper (/bin/zsh -lc) also unwraps when available.
  if (existsSync('/bin/zsh')) {
    const viaZsh = spawnSync('/bin/zsh', ['-lc', shellCmd], { encoding: 'utf8', timeout: 3000 })
    assert.equal(viaZsh.status, 0, viaZsh.stderr)
    const viaZshFp = JSON.parse(viaZsh.stdout)
    assert.equal(viaZshFp.pid, process.pid)
    assert.equal(viaZshFp.shared, true)
  }
})
