import assert from 'node:assert/strict'
import test from 'node:test'
import single from '../conformance/v1/02-single-instance-and-classifier.json' with { type: 'json' }
import ordering from '../conformance/v1/03-ordering-and-snapshot-guards.json' with { type: 'json' }
import topology from '../conformance/v1/04-multi-agent-topology-and-aggregation.json' with { type: 'json' }
import liveness from '../conformance/v1/05-liveness-probing-and-eviction.json' with { type: 'json' }
import bootstrap from '../conformance/v1/06-bootstrap-sync-and-cutover.json' with { type: 'json' }
import { MonitorCore } from '../src/core.js'
import { validFrame, validReadModel } from '../src/schema.js'

for (const suite of [single, ordering, topology, liveness, bootstrap]) {
  assert.equal(suite.kind, 'reducer_scenario')
  for (const { id, steps } of suite.cases) test(id, () => run(steps))
}

async function run([config, ...steps]) {
  assert.equal(config.op, 'config')
  let now = Date.parse(config.initial_now)
  const processes = new Map()
  const calls = new Map()
  function classify(excerpt, { instance_id, turn_generation }) {
    const call = Promise.withResolvers()
    calls.set(instance_id + ':' + turn_generation, call)
    return call.promise
  }
  const core = new MonitorCore({
    now: () => now,
    probe: ({ pid, started_at }) => processes.get(pid + ':' + started_at),
    classify: config.classifier_enabled ? classify : undefined,
  })

  for (const step of steps) {
    switch (step.op) {
      case 'frame':
        assert.ok(validFrame(step.frame), JSON.stringify(validFrame.errors))
        // A late bootstrap frame retains its native timestamp, while receipt time moves forward.
        now = Math.max(now, Date.parse(step.frame.occurred_at))
        core.ingest(step.frame, step.connection_id)
        break
      case 'clock_advance':
        now += step.ms
        core.tick()
        break
      case 'process_probe':
        processes.set(step.pid + ':' + step.started_at, step.alive)
        break
      case 'connection_eof':
        core.eof(step.connection_id)
        break
      case 'classifier_result': {
        const key = step.instance_id + ':' + step.turn_generation
        const call = calls.get(key)
        assert.ok(call, 'Missing classifier call ' + key)
        calls.delete(key)
        if (step.outcome === 'error') call.reject(new Error('classifier error'))
        else call.resolve(step.outcome)
        await Promise.resolve()
        break
      }
      case 'assert':
        check(core, step.expect)
        continue
      default:
        assert.fail('Unknown operation ' + step.op)
    }
    assert.ok(validReadModel(core.snapshot()), JSON.stringify(validReadModel.errors))
  }
  assert.equal(calls.size, 0, 'Unexpected classifier calls')
}

function check(core, expect) {
  const model = core.snapshot()
  assert.ok(validReadModel(model), JSON.stringify(validReadModel.errors))
  const { read_model, session_count, diagnostics, sessions, instances, ...unknown } = expect
  assert.deepEqual(unknown, {})
  if (read_model) assert.deepEqual(model, read_model)
  if (session_count !== undefined) assert.equal(model.sessions.filter(s => !s.archived).length, session_count)
  if (diagnostics) subset(core.diagnostics, diagnostics)
  for (const [id, fields] of Object.entries(sessions ?? {})) {
    const session = model.sessions.find(s => [s.session_id, s.root_instance_id, s.group_id].includes(id))
    assert.ok(session, 'Missing Session ' + id)
    subset(session, fields)
  }
  for (const [id, fields] of Object.entries(instances ?? {})) {
    const instance = model.sessions.flatMap(s => s.instances).find(i => i.instance_id === id)
    assert.ok(instance, 'Missing Agent Instance ' + id)
    subset(instance, fields)
  }
}

// Object fields are partial. Lists must match in full, including an expected empty list.
function subset(actual, expected) {
  if (expected === null || typeof expected !== 'object') return assert.equal(actual, expected)
  assert.ok(actual && typeof actual === 'object', 'Missing ' + JSON.stringify(expected))
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual))
    assert.equal(actual.length, expected.length)
  }
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(Object.hasOwn(actual, key), 'Missing ' + key)
    subset(actual[key], value)
  }
}
