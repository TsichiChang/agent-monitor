import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeFrame } from '../src/wire.js'
import { readFrame } from '../src/schema.js'

const source = {
  protocol_version: '1.0', adapter_id: 'test', harness: 'claude', source_kind: 'hook',
  instance_id: 'claude:1', event_id: '1', occurred_at: '2026-12-10T00:00:00.000Z',
}

function send(type, payload) {
  const line = encodeFrame({ ...source, type, payload, extra: 'PRIVATE' })
  assert.ok(line.endsWith('\n'))
  assert.equal(line.split('\n').length, 2)
  assert.ok(Buffer.byteLength(line) <= 65536)
  assert.doesNotMatch(line, /PRIVATE|�/)
  const { frame } = readFrame(JSON.parse(line))
  assert.ok(frame)
  return frame
}

test('A tool update keeps only allowed data and shortens multi-byte summaries on a character boundary', () => {
  const payload = {
    tool_name: 'Read', output: 'PRIVATE', metadata: { api_key: 'PRIVATE', model: 'test' },
    activity_summary: '正在读取\n' + '🍊'.repeat(400),
  }
  const frame = send('turn.activity', payload)
  assert.deepEqual(frame.payload.metadata, { model: 'test' })
  assert.equal(frame.truncated, true)
  assert.match(frame.payload.activity_summary, /^正在读取\n🍊+…$/u)
  assert.ok(Buffer.byteLength(frame.payload.activity_summary) <= 512)
  assert.ok(payload.activity_summary.endsWith('🍊'))
})

test('Final excerpts preserve the tail and redact credentials before truncation', () => {
  const excerpt = 'PRIVATE' + '长'.repeat(1500) +
    ' Bearer PRIVATE.1234 https://name:PRIVATE@example.org sk-proj-PRIVATE1234567890 继续吗？'
  const { payload, truncated } = send('turn.ended', { last_assistant_excerpt: excerpt })
  assert.ok(truncated)
  assert.match(payload.last_assistant_excerpt, /\[REDACTED\].*继续吗？$/)
  assert.ok(Buffer.byteLength(payload.last_assistant_excerpt) <= 4096)
  assert.ok(Buffer.byteLength(payload.last_assistant_excerpt) > 4090)
})

test('Large snapshots retain task counts and pending approvals while dropping optional task details', () => {
  const tasks = Array.from({ length: 200 }, (_, i) => ({ id: String(i), label: '长'.repeat(500) }))
  const { payload, truncated } = send('state.snapshot', {
    primary_state: 'waiting_input', lifecycle: 'alive', background_tasks: tasks,
    pending_blockers: [{ kind: 'permission_approval', summary: 'Bearer PRIVATE' }],
  })
  assert.equal(payload.background_task_count, 200)
  assert.equal(truncated, true)
  assert.equal(payload.pending_blockers[0].summary, 'Bearer [REDACTED]')
})

test('Malformed identifiers and unsendable frames are dropped instead of changing identity', () => {
  for (const invalid of [
    { type: 'constructor' }, { type: 'instance.heartbeat' }, { event_id: '好'.repeat(60) },
    { instance_id: '' }, { protocol_version: '2.0' },
  ]) {
    assert.equal(encodeFrame({ ...source, type: 'turn.started', payload: {}, ...invalid }), null)
  }
  const pending_blockers = Array.from({ length: 1000 }, (_, i) => ({
    kind: 'user_question', blocker_id: String(i).padStart(120, 'x'),
  }))
  assert.equal(encodeFrame({ ...source, type: 'state.snapshot',
    payload: { primary_state: 'waiting_input', lifecycle: 'alive', pending_blockers } }), null)
})
