import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MonitorCore } from '../src/core.js'
import { validReadModel } from '../src/schema.js'
import { encodeFrame } from '../src/wire.js'

// The normative walkthroughs in docs/spec/adapters are also executable samples.
// Assert at the milestones described in their prose, including the two pi connections.
const milestones = {
  claude: {
    e2: ['waiting_input', 'permission_approval'], e3: ['idle', 'user_interrupted'],
  },
  codex: {
    d1: ['waiting_input', 'user_question'], d2: ['working'],
    d7: ['waiting_input', 'permission_approval'], d8: ['working'],
  },
  agy: {
    h2: ['waiting_input', 'user_question'], h3: ['working'], h4: ['idle'], h6: ['finished'],
    s2: ['working'], s3: ['error', 'quota_exhausted'], s4: ['error', 'quota_exhausted'], s5: ['working'],
  },
  pi: {
    p6: ['waiting_input', 'user_question'], p9: ['waiting_input', 'user_question'],
    p11: ['working'], p12: ['finished', 'turn_completed'],
  },
}

for (const [harness, expected] of Object.entries(milestones)) {
  test(harness + ' walkthrough produces the documented instance and session states', () => {
    const doc = readFileSync(new URL('../docs/spec/adapters/' + harness + '.md', import.meta.url), 'utf8')
    const lines = doc.split('\n').filter(line => line.startsWith('{"protocol_version"'))
    const core = new MonitorCore()
    let connection = 'first'
    const checked = []
    for (const line of lines) {
      const frame = JSON.parse(line)
      const id = frame.event_id
      if (harness === 'pi' && id === 'p7') {
        core.eof(connection)
        connection = 'reconnected'
      }
      const encoded = encodeFrame(frame)
      assert.ok(encoded, id)
      core.ingest(JSON.parse(encoded), connection)
      const snapshot = core.snapshot()
      assert.ok(validReadModel(snapshot), JSON.stringify(validReadModel.errors))
      if (!expected[id]) continue
      const [state, reason] = expected[id]
      const session = snapshot.sessions.find(s => s.instances.some(i => i.instance_id === frame.instance_id))
      const instance = session.instances.find(i => i.instance_id === frame.instance_id)
      assert.equal(session.aggregated_state, state, id)
      assert.equal(instance.primary_state, state, id)
      if (reason) assert.equal(instance.reason, reason, id)
      checked.push(id)
    }
    assert.deepEqual(checked, Object.keys(expected))
  })
}
