import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { listen } from '../src/transport.js'

const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))

function run(args, input = '', env = {}) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [bin, ...args], {
    env: { ...process.env, AGENT_MONITOR_DISABLED: '0', AGENT_MONITOR_SOCKET: '/dev/null/missing', ...env },
    input, encoding: 'utf8', timeout: 3000,
  })
  assert.ifError(error)
  return { status, stdout, stderr }
}

test('The CLI lists observation commands and rejects unintended input', () => {
  const { stdout, status } = run(['--help'])
  assert.equal(status, 0)
  assert.match(stdout, /setup/)
  assert.match(stdout, /uninstall/)
  assert.match(stdout, /status/)
  assert.match(stdout, /serve/)
  assert.match(stdout, /hook/)
  assert.match(stdout, /mirror/)
  assert.equal(run(['control', 'claude']).status, 1)
  assert.equal(run(['scan', '../file']).status, 1)
  assert.equal(run(['scan', 'codex', '--sync']).status, 1)
  assert.equal(run(['status', '--harness', 'invalid']).status, 1)
})

test('Hook failures stay silent, and agy can continue its own permission checks offline', () => {
  const silent = { status: 0, stdout: '', stderr: '' }
  const event = JSON.stringify({
    conversationId: 'sample', hookEventName: 'PreToolUse', toolCall: { id: 't1', name: 'ask_question' },
  })
  for (const flag of ['1', 'true']) {
    assert.deepEqual(run(['hook', 'agy'], event, { AGENT_MONITOR_DISABLED: flag }), silent)
  }
  for (const harness of ['claude', 'codex', 'agy']) {
    assert.deepEqual(run(['hook', harness], '{bad json'), silent)
  }
  assert.deepEqual(run(['hook', 'claude'], '{"session_id":"s","hook_event_name":"Stop"}'), silent)
  assert.deepEqual(run(['hook', 'codex', '--sync'], '{"session_id":"s","hook_event_name":"Stop"}'), silent)
  assert.deepEqual(run(['hook', 'agy'], event), { ...silent, stdout: '{"decision":"allow"}\n' })
})

test('Codex scan identifies a missing writer directory without printing the lock probe', () => {
  const result = run(['scan', 'codex'], '', { CODEX_HOME: '/dev/null/missing' })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /thread-writer-locks/)
  assert.doesNotMatch(result.stderr, /import fcntl|Traceback/)
})

async function runAsync(args, input = '', env = {}) {
  const child = spawn(process.execPath, [bin, ...args], {
    env: { ...process.env, AGENT_MONITOR_DISABLED: '0', AGENT_MONITOR_SOCKET: '/dev/null/missing', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.end(input)
  const [status] = await once(child, 'close')
  return { status, stdout, stderr }
}

test('Async hooks attach caller process fingerprint while sync hooks keep the 50ms budget without spawning ps', async t => {
  const dir = mkdtempSync('/tmp/am-cli-hook-')
  const socketPath = join(dir, 'in.sock')
  const frames = []
  const endpoint = await listen({
    ingest(frame) { frames.push(frame) },
    eof() {},
    record: assert.fail,
  }, { path: socketPath })
  t.after(async () => {
    await endpoint.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Async claude hook attaches caller process fingerprint and clears process_liveness blind spot.
  const asyncRes = await runAsync(
    ['hook', 'claude'],
    JSON.stringify({ session_id: 'async-1', hook_event_name: 'SessionStart', cwd: '/repo' }),
    { AGENT_MONITOR_SOCKET: socketPath },
  )
  assert.equal(asyncRes.status, 0)
  await t.waitFor(() => assert.ok(frames.some(f => f.instance_id === 'claude:async-1')))
  const asyncFrame = frames.find(f => f.instance_id === 'claude:async-1')
  assert.equal(asyncFrame.payload.process?.pid, process.pid)
  assert.equal(asyncFrame.payload.process?.shared, true)
  assert.ok(!asyncFrame.payload.blind_spots?.includes('process_liveness'))

  // Sync claude --sync hook must NOT attach caller process (no ps on the 50ms hot path).
  const syncRes = await runAsync(
    ['hook', 'claude', '--sync'],
    JSON.stringify({ session_id: 'sync-1', hook_event_name: 'SessionStart', cwd: '/repo' }),
    { AGENT_MONITOR_SOCKET: socketPath },
  )
  assert.equal(syncRes.status, 0)
  // On a slow CI box the 50ms budget may legitimately drop the send; if delivered, it must not include process.
  const syncFrame = frames.find(f => f.instance_id === 'claude:sync-1')
  if (syncFrame) {
    assert.equal(syncFrame.payload.process, undefined)
    assert.ok(syncFrame.payload.blind_spots?.includes('process_liveness'))
  }

  // Sync agy hook replies immediately and never attaches ps-probed process.
  const agyRes = await runAsync(
    ['hook', 'agy'],
    JSON.stringify({ conversationId: 'sync-agy', hookEventName: 'SessionStart', cwd: '/repo' }),
    { AGENT_MONITOR_SOCKET: socketPath },
  )
  assert.equal(agyRes.status, 0)
  assert.equal(agyRes.stdout, '{}\n')
  const agyFrame = frames.find(f => f.instance_id === 'agy:sync-agy')
  if (agyFrame) {
    assert.equal(agyFrame.payload.process, undefined)
    assert.ok(agyFrame.payload.blind_spots?.includes('process_liveness'))
  }
})

test('Adapter entry points keep scan, mirror, and SQLite modules lazy-loaded for the 50ms hook path', async () => {
  const probe = `
    import { registerHooks } from 'node:module'
    const loaded = []
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context)
        loaded.push(result.url)
        return result
      },
    })
    for (const harness of ['claude', 'codex', 'agy']) {
      await import(new URL('../src/adapters/' + harness + '.js', process.argv[1]))
    }
    await import(new URL('../src/transport.js', process.argv[1]))
    console.log(JSON.stringify(loaded))
  `
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', probe, import.meta.url], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', status => resolve({ status, stdout, stderr }))
  })
  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stderr, /SQLite/)
  const loaded = JSON.parse(res.stdout)
  const forbidden = ['node:sqlite', '/scan.js', '/acp.js', '/daemon.js', '/database.js', '/setup/', '/endpoint.js']
  for (const url of loaded) {
    for (const pattern of forbidden) {
      assert.ok(!url.includes(pattern), `Hook entry point eagerly loaded forbidden module ${url}`)
    }
  }
})
