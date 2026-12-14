import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
