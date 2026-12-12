import assert from 'node:assert/strict'
import test from 'node:test'
import suite from '../conformance/v1/01-wire-envelope-validation.json' with { type: 'json' }
import { readFrame } from '../src/schema.js'

for (const { id, frame, expect_valid } of suite.cases) {
  test(id, () => assert.equal(Boolean(readFrame(frame).frame), expect_valid))
}

const future = suite.cases.find(c => c.frame.type === 'state.snapshot' && c.expect_valid).frame

test('A v1 reader ignores additions, normalizes reasons and drops incompatible frames separately', () => {
  const { frame } = readFrame({
    ...future, payload: { ...future.payload, metadata: { title: 'visible', token: 'private' } },
  })
  assert.deepEqual(frame.payload, {
    primary_state: 'working', lifecycle: 'alive', reason: 'unknown', metadata: { title: 'visible' },
  })
  assert.equal('ext' in frame, false)
  assert.equal('future_envelope_hint' in frame, false)
  assert.equal(readFrame({ ...future, protocol_version: '2.0' }).error, 'incompatible_version')
  assert.equal(readFrame({ ...future, type: 'new.event' }).error, 'unknown_type_dropped')
  assert.equal(readFrame({ ...future, instance_id: '好'.repeat(86) }).error, 'invalid_frame_dropped')
  assert.equal(readFrame(null).error, 'invalid_frame_dropped')
  assert.equal(future.payload.reason, 'quantum_planning')
})

test('Text and opaque identifiers honor their UTF-8 byte limits inside a payload', () => {
  const payload = { ...future.payload, metadata: { title: '看'.repeat(171) } }
  assert.equal(readFrame({ ...future, payload }).error, 'invalid_frame_dropped')
  assert.equal(readFrame({ ...future, payload: {
    ...future.payload,
    pending_blockers: [{ kind: 'user_question', blocker_id: '😃'.repeat(33) }],
  } }).error, 'invalid_frame_dropped')
})
