import assert from 'node:assert/strict'
import test from 'node:test'
import { MonitorCore } from '../src/core.js'
import { validReadModel } from '../src/schema.js'

const start = Date.parse('2026-12-12T10:00:00Z')
const iso = ms => new Date(start + ms).toISOString()

function monitor(options = {}) {
  let time = 0
  let serial = 0
  const core = new MonitorCore({ now: () => start + time, ...options })

  function send(type, payload = {}, fields = {}, connection = 'default') {
    const frame = {
      protocol_version: '1.0', type, payload,
      event_id: String(++serial), occurred_at: iso(time),
      adapter_id: 'ext', harness: 'pi', source_kind: 'extension',
      ...fields,
    }
    if (!type.startsWith('adapter.')) frame.instance_id ??= 'root'
    core.ingest(frame, connection)
  }

  function sessions() {
    const model = core.snapshot()
    assert.ok(validReadModel(model), JSON.stringify(validReadModel.errors))
    return model.sessions
  }

  return {
    core, send, sessions,
    instance: (id = 'root') => sessions().flatMap(s => s.instances).find(i => i.instance_id === id),
    advance(ms) {
      time += ms
      core.tick()
    },
  }
}

test('Monitor Core isolates invalid frames and exposes independent canonical snapshots', () => {
  const { core, send, instance, sessions } = monitor()
  send('future.event')
  send('turn.started', {}, { protocol_version: '2.0' })
  send('hitl.requested')
  core.record('invalid_frame_dropped')
  assert.deepEqual(core.diagnostics, {
    unknown_type_dropped: 1, incompatible_version: 1, invalid_frame_dropped: 2,
  })
  assert.deepEqual(sessions(), [])

  const metadata = { title: 'Task', prompt: 'private' }
  send('instance.started', { metadata })
  metadata.title = 'changed'
  instance().metadata.title = 'changed'
  assert.deepEqual(instance().metadata, { title: 'Task' })
  assert.partialDeepStrictEqual(instance(), {
    instance_id: 'root', session_id: 'root', primary_state: 'idle', reason: 'initialized',
    lifecycle: 'alive', turn_generation: 0, state_since: iso(0), last_seen_at: iso(0),
  })
})

test('an unrepresentable leap second is dropped and the next frame on the same stream is accepted', () => {
  const { core, send, sessions, instance } = monitor()
  send('turn.started', {}, { occurred_at: '2016-12-31T23:59:60Z' })
  assert.deepEqual(core.diagnostics, { invalid_frame_dropped: 1 })
  assert.deepEqual(sessions(), [])
  send('turn.started')
  assert.equal(instance().reason, 'running')
})

test('the active turn emits one change per state transition and keeps activity separate', () => {
  const changes = []
  const { send, instance, advance, core } = monitor({
    onChange: () => changes.push(instance().reason),
  })
  send('instance.started')
  advance(100)
  send('turn.started')
  const before = core.revision
  advance(200)
  send('turn.activity', { tool_name: 'Read', activity_summary: 'Inspect README' })
  assert.ok(core.revision > before)
  assert.partialDeepStrictEqual(instance(), {
    state_since: iso(100), last_seen_at: iso(300), turn_generation: 1,
    activity_summary: 'Inspect README', tool_name: 'Read',
  })
  send('turn.ended')
  send('turn.started')
  send('turn.interrupted')
  assert.equal(instance().turn_generation, 2)
  assert.deepEqual(changes, ['initialized', 'running', 'turn_completed', 'running', 'user_interrupted'])
})

test('a new turn started by onChange cancels classification before it runs', () => {
  const calls = []
  const { send, instance } = monitor({
    classify(excerpt) {
      calls.push(excerpt)
      return 'waiting_input'
    },
    onChange() {
      if (instance().reason === 'classifying') send('turn.started', { turn_id: 'next' })
    },
  })
  send('turn.started')
  send('turn.ended', { last_assistant_excerpt: 'Continue?' })
  assert.deepEqual(calls, [])
  assert.equal(instance().reason, 'running')
})

test('a classifier deadline finishes the turn once and discards late decisions', async () => {
  const pending = Promise.withResolvers()
  const { send, advance, instance } = monitor({
    classify: () => pending.promise, classifierTimeoutMs: 100,
  })
  send('turn.started')
  send('turn.ended', { last_assistant_excerpt: 'Continue?' })
  advance(99)
  assert.equal(instance().reason, 'classifying')
  advance(1)
  assert.equal(instance().reason, 'turn_completed')
  pending.resolve('waiting_input')
  await pending.promise
  assert.equal(instance().reason, 'turn_completed')
  assert.equal(instance().turn_generation, 2)
})

test('synchronous answers settle immediately and classifier failures use hard signals', async () => {
  const { send, instance } = monitor({
    classify(excerpt) {
      if (excerpt === 'throws') throw new Error('offline')
      if (excerpt === 'rejects') return Promise.reject(new Error('offline'))
      return 'waiting_input'
    },
  })
  for (const [excerpt, reason] of [
    ['What next?', 'awaiting_reply'], ['throws', 'turn_completed'],
    ['rejects', 'turn_completed'], [' ', 'turn_completed'],
  ]) {
    send('turn.started')
    send('turn.ended', { last_assistant_excerpt: excerpt })
    if (excerpt === 'rejects') await Promise.resolve()
    assert.equal(instance().reason, reason)
  }
})

test('activity preempts classification and each new turn advances generation exactly once', async () => {
  const pending = Promise.withResolvers()
  const { send, instance } = monitor({ classify: () => pending.promise })
  send('turn.ended', { last_assistant_excerpt: 'Any changes?' })
  send('turn.activity')
  pending.resolve('waiting_input')
  await pending.promise
  assert.equal(instance().reason, 'running')
  assert.equal(instance().turn_generation, 2)
  send('turn.interrupted')
  assert.equal(instance().turn_generation, 2)
})

test('parallel named blockers and one anonymous slot resolve independently in request order', () => {
  const { send, instance } = monitor()
  const ids = () => instance().pending_blockers.map(b => b.blocker_id)
  send('turn.started')
  send('hitl.requested', { kind: 'user_question', blocker_id: 'a' })
  send('hitl.requested', { kind: 'auth_or_trust' })
  send('hitl.requested', { kind: 'permission_approval', blocker_id: 'b' })
  send('hitl.requested', { kind: 'user_question', blocker_id: 'a', summary: 'updated' })
  send('hitl.requested', { kind: 'user_question' })
  assert.deepEqual(ids(), ['a', undefined, 'b'])
  assert.equal(instance().pending_blockers[0].summary, 'updated')
  send('hitl.resolved', { kind: 'permission_approval' })
  assert.deepEqual(ids(), ['a', 'b'])
  send('turn.started')
  send('turn.activity')
  assert.equal(instance().primary_state, 'waiting_input')
  send('hitl.resolved', { kind: 'user_question' })
  assert.deepEqual(ids(), ['b'])
  assert.equal(instance().reason, 'permission_approval')
  send('hitl.resolved', { clear_all: true })
  assert.deepEqual(ids(), [])
  assert.equal(instance().reason, 'running')
  send('hitl.requested', { kind: 'auth_or_trust' })
  send('turn.activity')
  assert.deepEqual(ids(), [])
  assert.equal(instance().reason, 'running')
})

test('parallel inferred Hook questions survive unrelated tools until each matching call returns', () => {
  const { send, instance, advance } = monitor()
  const hook = adapter_id => ({ adapter_id, source_kind: 'hook' })
  const question = {
    primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive',
    confidence: 'inferred', blind_spots: ['user_question'],
  }
  send('state.snapshot', question, hook('first'), 'pre-1')
  advance(100)
  send('turn.activity', { tool_name: 'read' }, hook('tools'), 'read')
  assert.partialDeepStrictEqual(instance(), { ...question, pending_blockers: [] })

  advance(100)
  send('state.snapshot', question, hook('second'), 'pre-2')
  advance(100)
  send('turn.activity', { tool_name: 'ask_question' }, hook('first'), 'post-1')
  assert.partialDeepStrictEqual(instance(), { ...question, pending_blockers: [] })
  advance(100)
  send('turn.activity', { tool_name: 'ask_question' }, hook('second'), 'post-2')
  assert.equal(instance().reason, 'running')
  assert.equal(instance().confidence, 'authoritative')
})

test('turn outcomes, restart and stale recovery clear unanswered Hook hints', () => {
  for (const [type, payload] of [
    ['turn.ended', {}], ['turn.interrupted', {}], ['error.occurred', { kind: 'api_error' }],
    ['instance.ended', { reason: 'exited' }], ['turn.started', {}],
    ['state.snapshot', { primary_state: 'stale', reason: 'process_lost', lifecycle: 'alive' }],
    ['state.snapshot', { primary_state: 'idle', lifecycle: 'alive', confidence: 'inferred' }],
  ]) {
    const { send, instance, advance } = monitor()
    send('state.snapshot', {
      primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive', confidence: 'inferred',
    }, { source_kind: 'hook', adapter_id: 'lost-question' })
    advance(100)
    send(type, payload)
    if (type === 'instance.ended') send('instance.started')
    advance(100)
    send('turn.activity', { tool_name: 'read' })
    assert.equal(instance().primary_state, 'working', type)
  }
})

test('an explicit approval takes priority and resolving it restores a still-open Hook question', () => {
  const { send, advance, instance } = monitor()
  const question = { source_kind: 'hook', adapter_id: 'question' }
  send('state.snapshot', {
    primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive',
    confidence: 'inferred', blind_spots: ['user_question'],
  }, question)
  advance(100)
  send('hitl.requested', { kind: 'permission_approval', blocker_id: 'edit' })
  assert.equal(instance().reason, 'permission_approval')
  send('hitl.resolved', { blocker_id: 'edit' })
  assert.partialDeepStrictEqual(instance(), {
    reason: 'user_question', confidence: 'inferred', pending_blockers: [], blind_spots: ['user_question'],
  })
  advance(100)
  send('turn.activity', {}, question)
  assert.equal(instance().reason, 'running')
})

test('an inferred question cannot obscure a named approval or carry over to a new turn', () => {
  const { send, advance, instance } = monitor()
  const blocker = { kind: 'permission_approval', blocker_id: 'edit' }
  send('hitl.requested', blocker)
  advance(100)
  send('state.snapshot', {
    primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive', confidence: 'inferred',
  }, { source_kind: 'hook', adapter_id: 'question' })
  assert.partialDeepStrictEqual(instance(), {
    reason: 'permission_approval', confidence: 'authoritative', pending_blockers: [blocker],
  })
  advance(100)
  send('turn.started')
  assert.equal(instance().reason, 'permission_approval')
  send('hitl.resolved', { blocker_id: 'edit' })
  assert.equal(instance().reason, 'running')
})

test('a coarse working snapshot keeps an inferred question until the source confirms progress', () => {
  const { send, advance, instance } = monitor()
  send('state.snapshot', {
    primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive',
    confidence: 'inferred', blind_spots: ['user_question'],
  }, { source_kind: 'hook', adapter_id: 'q' })
  advance(100)
  send('state.snapshot', {
    primary_state: 'working', lifecycle: 'alive', confidence: 'inferred', blind_spots: ['user_question'],
  }, { adapter_id: 'status', source_kind: 'poller' })
  assert.equal(instance().reason, 'user_question')
  advance(100)
  send('state.snapshot', { primary_state: 'working', lifecycle: 'alive', pending_blockers: [] })
  assert.equal(instance().primary_state, 'working')
})

test('background wait replaces remaining tasks and only ends with the last awaited task', () => {
  const { send, instance, advance } = monitor()
  send('background_wait.started', { background_task_count: 3, background_tasks: [{ id: 'build' }] })
  advance(10)
  send('turn.activity', { activity_summary: 'Running' })
  assert.equal(instance().reason, 'waiting_background')
  assert.equal(instance().background_task_count, 3)
  send('background_wait.ended', { background_tasks: [{ id: 'test' }] })
  assert.equal(instance().reason, 'waiting_background')
  assert.equal(instance().background_task_count, 1)
  assert.deepEqual(instance().background_tasks, [{ id: 'test' }])
  assert.equal(instance().state_since, iso(0))
  send('background_wait.ended')
  assert.equal(instance().reason, 'running')
  assert.equal(instance().background_task_count, 0)
  assert.deepEqual(instance().background_tasks, [])
})

test('retry, compaction and synchronous subagent waits survive activity until explicitly ended', () => {
  const { send, instance } = monitor()
  send('instance.started')
  send('compact.started')
  send('compact.ended')
  assert.equal(instance().reason, 'initialized')
  send('turn.started')
  for (const [name, reason] of [
    ['retry', 'retrying'], ['compact', 'compacting'], ['subagent_wait', 'waiting_subagent'],
  ]) {
    send(name + '.started')
    send('turn.activity')
    assert.equal(instance().primary_state, 'working')
    assert.equal(instance().reason, reason)
    send(name + '.ended')
    assert.equal(instance().reason, 'running')
  }
  send('idle.entered', { reason: 'waiting_subagent' })
  assert.equal(instance().primary_state, 'idle')
  send('idle.entered', { reason: 'waiting_peer' })
  assert.equal(instance().reason, 'waiting_peer')
})

test('turn closure, failure, and restart clear blockers and preserve explicit end evidence', () => {
  const { send, instance } = monitor()
  for (const [type, payload, reason] of [
    ['turn.ended', {}, 'turn_completed'],
    ['turn.interrupted', {}, 'user_interrupted'],
    ['error.occurred', { kind: 'api_error', error_code: 'offline' }, 'api_error'],
    ['instance.ended', { reason: 'cancelled' }, 'cancelled'],
    ['instance.ended', { reason: 'crashed' }, 'runtime_error'],
    ['instance.started', {}, 'initialized'],
  ]) {
    send('turn.started')
    send('hitl.requested', { kind: 'user_question', blocker_id: 'q' })
    send(type, payload)
    assert.deepEqual(instance().pending_blockers, [])
    assert.equal(instance().reason, reason)
  }

  send('error.occurred', { kind: 'api_error', fatal: true, error_message: 'offline' })
  send('turn.activity')
  assert.equal(instance().lifecycle, 'ended')
  assert.equal(instance().error_message, 'offline')
  send('turn.started')
  assert.equal(instance().lifecycle, 'alive')
  assert.equal(instance().error_message, undefined)
  assert.equal(instance().error_code, undefined)
})

test('a skipped predecessor is reported until the next ordinary transition', () => {
  const { send, instance } = monitor()
  send('instance.started')
  send('turn.ended')
  assert.equal(instance().diagnostics?.skipped_intermediate, true)
  send('turn.started')
  assert.equal(Boolean(instance().diagnostics?.skipped_intermediate), false)
  send('retry.started')
  send('retry.ended')
  assert.equal(Boolean(instance().diagnostics?.skipped_intermediate), false)
  send('instance.ended', { reason: 'exited' }, { instance_id: 'missed' })
  assert.equal(instance('missed').diagnostics?.skipped_intermediate, true)
})

test('only an explicit high-authority idle transition can replace an awaiting reply', () => {
  const { send, advance, instance } = monitor()
  send('state.snapshot', { primary_state: 'waiting_input', reason: 'awaiting_reply', lifecycle: 'alive' })
  assert.equal(instance().reason, 'awaiting_reply')
  const idle = { primary_state: 'idle', lifecycle: 'alive', reason: 'user_interrupted' }
  advance(100)
  send('state.snapshot', idle, { adapter_id: 'scan', source_kind: 'poller' })
  send('state.snapshot', { ...idle, reason: 'unknown' })
  assert.equal(instance().reason, 'awaiting_reply')
  advance(100)
  send('state.snapshot', idle)
  assert.equal(instance().reason, 'user_interrupted')
})

test('snapshots distinguish omitted blocker visibility from an explicit empty set', () => {
  const { send, instance } = monitor()
  const blocker = { kind: 'user_question', blocker_id: 'a' }
  const working = { primary_state: 'working', lifecycle: 'alive', reason: 'running' }
  send('hitl.requested', blocker)
  send('state.snapshot', working)
  assert.deepEqual(instance().pending_blockers, [blocker])
  assert.equal(instance().primary_state, 'waiting_input')
  send('state.snapshot', { ...working, pending_blockers: [] })
  assert.equal(instance().primary_state, 'working')
  assert.deepEqual(instance().pending_blockers, [])
  send('state.snapshot', {
    primary_state: 'waiting_input', lifecycle: 'alive', pending_blockers: [blocker],
  })
  assert.deepEqual(instance().pending_blockers, [blocker])
  send('state.snapshot', {
    ...working, pending_blockers: [], reason: 'waiting_background',
    background_task_count: 2, background_tasks: [{ id: 'test' }],
  })
  assert.equal(instance().background_task_count, 2)
  assert.deepEqual(instance().background_tasks, [{ id: 'test' }])
})

test('event ids deduplicate per Adapter and seq is monotonic across instances within each epoch', () => {
  const { send, instance, sessions } = monitor()
  const hello = (adapter_epoch, connection) => send('adapter.hello',
    { connection_mode: 'persistent', adapter_epoch }, { seq: 1 }, connection)
  hello('a', 'one')
  send('turn.started', {}, { seq: 4, event_id: 'new' }, 'one')
  send('turn.started', {}, { seq: 5, event_id: 'new' }, 'one')
  send('turn.started', {}, { seq: 3, instance_id: 'other' }, 'one')
  assert.equal(sessions().length, 1)
  assert.equal(instance().turn_generation, 1)
  send('turn.started', {}, { event_id: 'new', adapter_id: 'another', instance_id: 'other' })
  assert.equal(instance('other').turn_generation, 1)
  hello('b', 'two')
  send('turn.ended', {}, { seq: 2 }, 'two')
  send('turn.started', {}, { seq: 6 }, 'one')
  assert.equal(instance().reason, 'turn_completed')
})

test('a higher seq can start a new turn immediately, while a late cold snapshot only fills gaps', () => {
  const { send, instance, advance } = monitor()
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' }, { seq: 1 })
  send('turn.ended', {}, { seq: 2 })
  advance(10)
  send('turn.started', { metadata: { title: 'live' } }, { seq: 3 })
  assert.equal(instance().reason, 'running')
  send('state.snapshot', {
    primary_state: 'idle', lifecycle: 'alive', sync_id: 'cold',
    metadata: { title: 'historical', cwd: '/repo' },
  }, { seq: 4, occurred_at: iso(-1000) })
  assert.equal(instance().reason, 'running')
  assert.deepEqual(instance().metadata, { title: 'live', cwd: '/repo' })
  send('turn.ended', {}, { seq: 5, occurred_at: iso(-500) })
  assert.equal(instance().reason, 'turn_completed')
  assert.equal(instance().state_since, iso(10))
})

test('A concurrent startup Hook can fill metadata without rolling an active turn back to idle', () => {
  const { send, instance, advance } = monitor()
  const hook = { adapter_id: 'codex-hook', source_kind: 'hook', harness: 'codex' }
  send('turn.started', { turn_id: 't' }, hook, 'submit')
  advance(2)
  send('instance.started', { metadata: { cwd: '/example' }, blind_spots: ['approval_state'] }, hook, 'start')
  assert.equal(instance().primary_state, 'working')
  assert.equal(instance().metadata.cwd, '/example')
  assert.deepEqual(instance().blind_spots, ['approval_state'])
  send('turn.ended', { turn_id: 't' }, hook, 'stop')
  advance(1)
  send('turn.activity', { turn_id: 't' }, hook, 'model')
  assert.equal(instance().reason, 'turn_completed')
  assert.deepEqual(instance().blind_spots, ['approval_state'])
})

test('cross-source arbitration uses authority then phase inside the inclusive 50 ms window', () => {
  const { send, instance } = monitor()
  const hook = { adapter_id: 'hook', source_kind: 'hook' }
  const other = { adapter_id: 'daemon', source_kind: 'daemon' }
  send('turn.started', {}, hook)
  send('turn.ended', {}, { occurred_at: iso(-50) })
  assert.equal(instance().reason, 'turn_completed')
  assert.equal(instance().state_since, iso(0))
  send('turn.started', {}, { ...other, occurred_at: iso(50) })
  send('error.occurred', { kind: 'api_error' }, { ...hook, occurred_at: iso(50) })
  assert.equal(instance().reason, 'turn_completed')
  send('turn.started', {}, { ...hook, occurred_at: iso(51) })
  assert.equal(instance().reason, 'running')
  send('turn.ended', {}, { occurred_at: iso(0) })
  assert.equal(instance().reason, 'running')
})

test('a late parent reattaches the whole temporary subtree after the merge deadline', () => {
  const { send, advance, sessions, instance } = monitor({ mergeBufferMs: 40 })
  send('instance.started', { topology: { role: 'subagent' } }, { instance_id: 'child' })
  send('instance.started', { topology: { parent_instance_id: 'child' } }, { instance_id: 'nested' })
  advance(39)
  assert.equal(sessions().length, 0)
  advance(1)
  assert.equal(sessions()[0].instances.length, 2)
  send('instance.started')
  send('topology.linked', { parent_instance_id: 'root', link_confidence: 'explicit' }, { instance_id: 'child' })
  assert.equal(sessions().length, 1)
  assert.equal(instance('nested').session_id, 'root')
  send('topology.linked', { parent_instance_id: 'missing', link_confidence: 'heuristic' }, { instance_id: 'child' })
  assert.equal(instance('child').parent_instance_id, 'root')
})

test('an explicit parent wins a cycle against a heuristic edge and peers retain the strongest links', () => {
  const { send, instance, sessions, core, advance } = monitor()
  send('instance.started')
  send('instance.started', { topology: { parent_instance_id: 'root', link_confidence: 'heuristic' } },
    { instance_id: 'leaf' })
  send('topology.linked', { parent_instance_id: 'leaf', link_confidence: 'explicit' })
  assert.equal(core.diagnostics.cycle_rejected, 1)
  assert.equal(instance('leaf').parent_instance_id, null)
  assert.equal(instance().parent_instance_id, 'leaf')
  assert.equal(sessions()[0].root_instance_id, 'leaf')
  advance(100)
  send('topology.linked', { parent_instance_id: 'root', link_confidence: 'explicit' }, { instance_id: 'leaf' })
  send('topology.linked', { parent_instance_id: 'leaf', link_confidence: 'explicit' }, { instance_id: 'leaf' })
  assert.equal(core.diagnostics.cycle_rejected, 3)
  assert.equal(instance('leaf').parent_instance_id, null)
})

test('a Root Instance keeps its Session when attaching a group, while forks stay independent', () => {
  const { send, instance, sessions } = monitor()
  send('instance.started', { metadata: { cwd: '/repo' } })
  const group_id = 'team'
  send('topology.linked', { group_id, link_confidence: 'explicit' })
  send('instance.started', { topology: { group_id, member_name: 'worker' } }, { instance_id: 'peer' })
  send('turn.started', {}, { instance_id: 'peer' })
  send('instance.started', { topology: { forked_from: 'root' }, metadata: { cwd: '/repo' } },
    { instance_id: 'fork' })
  send('instance.started', { topology: { group_id } }, { instance_id: 'other', harness: 'agy' })
  assert.equal(sessions().length, 3)
  assert.equal(instance('peer').session_id, 'root')
  assert.equal(instance('fork').session_id, 'fork')
  assert.equal(instance('other').session_id, 'group:agy:team')
  assert.equal(sessions()[0].root_instance_id, 'root')
  assert.equal(sessions()[0].aggregated_state, 'working')
})

test('peer completion needs a live finished participant or every participant ended normally', () => {
  const { send, sessions } = monitor()
  const state = () => sessions()[0].aggregated_state
  for (const id of ['a', 'b']) {
    send('instance.started', { topology: { group_id: 'g' } }, { instance_id: id })
  }
  send('instance.ended', { reason: 'exited' }, { instance_id: 'a' })
  assert.equal(state(), 'idle')
  send('turn.ended', {}, { instance_id: 'b' })
  assert.equal(state(), 'finished')
  send('instance.ended', { reason: 'cancelled' }, { instance_id: 'b' })
  assert.equal(state(), 'finished')
  assert.equal(sessions()[0].has_degraded_nodes, false)
})

test('aggregation prioritizes human input, work, active errors and stale while retaining history', () => {
  const { send, sessions, advance } = monitor()
  const child = { topology: { parent_instance_id: 'root' } }
  const session = () => sessions()[0]
  send('instance.started')
  for (const id of ['stale', 'crashed', 'worker', 'monitor']) {
    const topology = id === 'monitor' ? { ...child.topology, participation: 'auxiliary' } : child.topology
    send('instance.started', { topology }, { instance_id: id })
  }
  send('state.snapshot', { primary_state: 'stale', lifecycle: 'alive' }, { instance_id: 'stale' })
  assert.equal(session().aggregated_state, 'stale')
  send('instance.ended', { reason: 'crashed' }, { instance_id: 'crashed' })
  assert.equal(session().aggregated_state, 'error')
  send('turn.started', {}, { instance_id: 'worker' })
  assert.equal(session().aggregated_state, 'working')
  send('hitl.requested', { kind: 'auth_or_trust' }, { instance_id: 'monitor' })
  assert.equal(session().aggregated_state, 'waiting_input')
  assert.deepEqual(session().counts_by_state, {
    idle: 1, waiting_input: 1, working: 1, error: 1, stale: 1, finished: 0,
  })
  assert.deepEqual(session().attention_instances, ['stale', 'crashed', 'monitor'])
  send('turn.ended', {}, { instance_id: 'monitor' })
  send('turn.ended', {}, { instance_id: 'worker' })
  advance(100)
  send('turn.started')
  assert.deepEqual(session().attention_instances, ['stale'])
  assert.equal(session().counts_by_state.error, 1)
  send('turn.ended')
  assert.equal(session().aggregated_state, 'stale')
  send('instance.ended', { reason: 'exited' }, { instance_id: 'stale' })
  assert.equal(session().aggregated_state, 'finished')
  assert.equal(session().has_degraded_nodes, false)
})

test('heartbeats and business traffic renew the whole connection, including silent approvals', () => {
  const { send, advance, instance } = monitor({ leaseMs: 100, unprotectedTimeoutMs: 50 })
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  send('turn.started')
  send('hitl.requested', { kind: 'auth_or_trust' }, { instance_id: 'other' })
  advance(90)
  send('adapter.heartbeat')
  assert.equal(instance().reason, 'running')
  assert.equal(instance('other').last_seen_at, iso(90))
  assert.equal(instance('other').state_since, iso(0))
  advance(90)
  send('turn.activity')
  advance(99)
  assert.equal(instance('other').reason, 'auth_or_trust')
  advance(1)
  assert.equal(instance().reason, 'heartbeat_timeout')
  assert.equal(instance('other').reason, 'heartbeat_timeout')
})

test('loss of one connection leaves another lease intact and graceful bye grants the same grace', () => {
  const { core, send, advance, instance } = monitor({ leaseMs: 200, reconnectGraceMs: 20 })
  const observe = id => {
    send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: id }, { adapter_id: id }, id)
    send('turn.activity', {}, { adapter_id: id }, id)
  }
  observe('a')
  observe('b')
  core.eof('a')
  advance(30)
  assert.equal(instance().reason, 'running')
  send('adapter.bye', {}, { adapter_id: 'b' }, 'b')
  core.eof('b')
  advance(19)
  assert.equal(instance().reason, 'running')
  observe('c')
  advance(1)
  assert.equal(instance().reason, 'running')
  send('adapter.bye', {}, { adapter_id: 'c' }, 'c')
  advance(20)
  assert.equal(instance().reason, 'adapter_disconnected')
})

test('only a verified exclusive fingerprint survives lease expiry and shared death affects every binding', () => {
  const startTime = iso(-200)
  let alive = true
  const { send, advance, instance, core } = monitor({
    leaseMs: 100, probeIntervalMs: 20,
    probe: p => p.started_at === startTime ? alive : undefined,
  })
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  const exclusive = { pid: 42, started_at: startTime }
  const shared = { ...exclusive, pid: 43, shared: true }
  send('turn.started', { process: exclusive })
  send('turn.started', { process: shared }, { instance_id: 'shared' })
  advance(100)
  assert.equal(instance().primary_state, 'working')
  assert.equal(instance('shared').reason, 'heartbeat_timeout')
  send('turn.started', { process: shared }, { instance_id: 'shared' })
  send('turn.started', { process: shared }, { instance_id: 'twin', adapter_id: 'hook' }, 'other')
  alive = false
  core.eof()
  assert.equal(instance('twin').reason, 'process_lost')
  assert.equal(instance('shared').reason, 'process_lost')
  advance(20)
  assert.equal(instance().reason, 'process_lost')
})

test('a resumed Hook drops a confirmed dead process while keeping other useful fingerprints', () => {
  const { send, advance, instance } = monitor({ probe: p => p.pid !== 42, probeIntervalMs: 10 })
  const old = { pid: 42, started_at: iso(-1000) }
  const fresh = { pid: 43, started_at: iso(5) }
  const hook = { adapter_id: 'claude-hook', source_kind: 'hook', harness: 'claude' }
  const scan = { adapter_id: 'claude-scan', source_kind: 'poller', harness: 'claude' }
  const working = { primary_state: 'working', lifecycle: 'alive', process: old }
  send('state.snapshot', working, scan)
  advance(100)
  assert.equal(instance().reason, 'process_lost')
  send('instance.started', {}, hook, 'resume')
  send('turn.started', {}, hook, 'new-turn')
  send('state.snapshot', working, { ...scan, occurred_at: iso(0) }, 'late')
  advance(100)
  assert.equal(instance().reason, 'running')
  assert.equal(instance().process, null)

  send('state.snapshot', { ...working, process: fresh }, scan)
  advance(100)
  send('turn.started', {}, hook, 'another-turn')
  advance(100)
  assert.deepEqual(instance().process, fresh)
})

test('session retention starts at the last active member and resets on crash evidence and resume', () => {
  const { send, sessions, advance, core } = monitor({ endedRetentionMs: 40, staleRetentionMs: 80 })
  const session = () => sessions()[0]
  send('instance.started')
  send('instance.started', { topology: { parent_instance_id: 'root' } }, { instance_id: 'child' })
  send('instance.ended', { reason: 'exited' })
  advance(100)
  assert.equal(session().eviction_scheduled_at, null)
  assert.equal(session().instances.length, 2)
  send('state.snapshot', { primary_state: 'stale', lifecycle: 'alive' }, { instance_id: 'child' })
  assert.equal(session().eviction_scheduled_at, iso(180))
  advance(70)
  send('instance.ended', { reason: 'crashed' }, { instance_id: 'child' })
  assert.equal(session().eviction_scheduled_at, iso(210))
  advance(39)
  assert.equal(session().archived, false)
  const before = core.revision
  advance(1)
  assert.ok(core.revision > before)
  assert.equal(session().archived, true)
  send('turn.started')
  assert.equal(session().archived, false)
  assert.equal(session().eviction_scheduled_at, null)
  assert.equal(session().instances.length, 2)
})

test('persistent blind spots survive ordinary progress and temporary ones clear on authoritative evidence', () => {
  const { send, advance, instance } = monitor()
  const defaults = ['turn_boundary']
  send('adapter.hello', {
    connection_mode: 'persistent', adapter_epoch: 'a', default_blind_spots: defaults,
  })
  defaults.push('user_question')
  send('state.snapshot', {
    primary_state: 'working', lifecycle: 'alive', confidence: 'inferred',
    blind_spots: ['turn_boundary', 'approval_state'],
  })
  assert.deepEqual(instance().blind_spots, ['turn_boundary', 'approval_state'])
  send('turn.ended')
  assert.deepEqual(instance().blind_spots, ['turn_boundary'])
  assert.equal(instance().confidence, 'authoritative')

  const hook = { instance_id: 'hook', adapter_id: 'hook', source_kind: 'hook' }
  send('instance.started', { blind_spots: ['subagent_topology'] }, hook, 'one')
  send('turn.started', {}, hook, 'two')
  assert.deepEqual(instance('hook').blind_spots, ['subagent_topology'])
  advance(100)
  send('turn.activity', {}, { instance_id: 'hook', adapter_id: 'acp', source_kind: 'acp' }, 'live')
  assert.deepEqual(instance('hook').blind_spots, [])
})

test('repeated partial polling only renews the sessions actually observed', () => {
  const { send, advance, instance } = monitor({ leaseMs: 100 })
  const poller = { harness: 'codex', source_kind: 'poller' }
  const active = { primary_state: 'working', lifecycle: 'alive' }
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' }, poller)
  send('state.snapshot', active, poller)
  send('state.snapshot', active, { ...poller, instance_id: 'missing' })
  for (const id of ['first', 'second']) {
    advance(45)
    const batch = { sync_id: id, scope: 'partial', reason: 'resync' }
    send('adapter.sync_start', batch, poller)
    send('state.snapshot', { ...active, sync_id: id }, poller)
    send('adapter.sync_end', { ...batch, snapshot_count: 1 }, poller)
    assert.equal(instance('missing').primary_state, 'working')
  }
  advance(10)
  assert.equal(instance('missing').reason, 'heartbeat_timeout')
  assert.equal(instance().primary_state, 'working')
  advance(90)
  assert.equal(instance().reason, 'heartbeat_timeout')
})

test('a partial or incomplete sync keeps missing instances and a full sync respects current observations', () => {
  const { core, send, advance, instance } = monitor()
  const batch = { sync_id: 'scan', reason: 'resync', scope: 'full' }
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  send('turn.started')
  advance(10)
  send('adapter.sync_start', { ...batch, scope: 'partial' })
  send('adapter.sync_end', { ...batch, scope: 'partial' })
  assert.equal(instance().reason, 'running')
  send('adapter.sync_start', batch)
  send('adapter.sync_end', { ...batch, snapshot_count: 1 })
  assert.equal(instance().reason, 'running')
  send('adapter.sync_start', batch)
  send('turn.activity')
  send('turn.started', {}, { instance_id: 'new' })
  send('adapter.sync_end', batch)
  assert.equal(instance().reason, 'running')
  assert.equal(instance('new').reason, 'running')
  send('adapter.sync_start', batch)
  core.eof()
  advance(10)
  assert.equal(instance().reason, 'running')
})

test('a live Hook protects a scanner binding for this batch only and old data cannot hide later loss', () => {
  const { send, advance, instance } = monitor()
  const scan = { adapter_id: 'scan', source_kind: 'poller' }
  const hook = { adapter_id: 'hook', source_kind: 'hook' }
  const batch = { sync_id: 'first', scope: 'full', reason: 'resync' }
  const working = { primary_state: 'working', lifecycle: 'alive' }
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'polling' }, scan)
  send('state.snapshot', working, scan)
  advance(100)
  send('adapter.sync_start', batch, scan)
  send('hitl.requested', { kind: 'permission_approval', blocker_id: 'edit' }, hook, 'live')
  send('adapter.sync_end', { ...batch, snapshot_count: 0 }, scan)
  assert.equal(instance().reason, 'permission_approval')

  advance(100)
  const next = { ...batch, sync_id: 'second' }
  send('adapter.sync_start', next, scan)
  send('turn.activity', {}, { ...hook, occurred_at: iso(0) }, 'late')
  send('state.snapshot', { ...working, sync_id: 'cold' }, { occurred_at: iso(0) }, 'replay')
  send('adapter.sync_end', { ...next, snapshot_count: 0 }, scan)
  assert.equal(instance().reason, 'process_lost')
})

test('a replay reconnects liveness during grace even when its coarse state is guarded', () => {
  const { send, core, instance, advance } = monitor()
  const hello = adapter_epoch => send('adapter.hello', { connection_mode: 'persistent', adapter_epoch })
  hello('a')
  send('turn.ended')
  core.eof()
  advance(1000)
  hello('b')
  send('state.snapshot', { primary_state: 'idle', lifecycle: 'alive' })
  advance(5000)
  assert.equal(instance().reason, 'turn_completed')
  advance(25_000)
  assert.equal(instance().reason, 'heartbeat_timeout')
})

test('a new epoch can restore stale state from the last native instant, preserving the time boundary', () => {
  const { send, instance, advance } = monitor({ leaseMs: 100 })
  const hello = adapter_epoch => send('adapter.hello', { connection_mode: 'persistent', adapter_epoch }, { seq: 1 })
  hello('first')
  const blocker = { kind: 'user_question', blocker_id: 'q' }
  send('hitl.requested', blocker, { seq: 2 })
  advance(100)
  assert.equal(instance().reason, 'heartbeat_timeout')

  hello('second')
  const snapshot = { sync_id: 'recovery', primary_state: 'waiting_input', reason: 'user_question',
    lifecycle: 'alive', pending_blockers: [blocker] }
  send('state.snapshot', snapshot, { seq: 2, occurred_at: iso(-1) })
  assert.equal(instance().primary_state, 'stale')
  send('state.snapshot', snapshot, { seq: 3, occurred_at: iso(0) })
  assert.equal(instance().reason, 'user_question')
  assert.deepEqual(instance().pending_blockers, [blocker])
  assert.equal(instance().state_since, iso(100))
})

test('a stale transition cancels the current classifier and retains the lost observation', async () => {
  const pending = Promise.withResolvers()
  const { send, instance, advance } = monitor({ classify: () => pending.promise, leaseMs: 100 })
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  send('turn.ended', { last_assistant_excerpt: 'Proceed?' })
  advance(100)
  assert.equal(instance().reason, 'heartbeat_timeout')
  pending.resolve('waiting_input')
  await pending.promise
  assert.equal(instance().reason, 'heartbeat_timeout')
  send('turn.started')
  assert.equal(instance().turn_generation, 2)
})

test('live snapshots supersede a classifier while metadata-only topology updates leave it running', async () => {
  const pending = Promise.withResolvers()
  const { send, instance, advance } = monitor({ classify: () => pending.promise })
  send('turn.ended', { last_assistant_excerpt: 'Proceed?' })
  send('topology.linked', { role: 'root', link_confidence: 'explicit' })
  assert.equal(instance().reason, 'classifying')
  assert.equal(instance().turn_generation, 1)
  advance(100)
  send('state.snapshot', { primary_state: 'working', lifecycle: 'alive' })
  pending.resolve('waiting_input')
  await pending.promise
  assert.equal(instance().reason, 'unknown')
  assert.equal(instance().turn_generation, 2)
})

test('an active error lasts until proof of progress, interruption, or exit', () => {
  const { send, instance } = monitor()
  send('error.occurred', { kind: 'quota_exhausted', error_message: 'Limit' })
  send('idle.entered', { reason: 'waiting_peer' })
  send('turn.ended')
  send('state.snapshot', { primary_state: 'finished', reason: 'turn_completed', lifecycle: 'alive' })
  send('retry.ended')
  assert.equal(instance().reason, 'quota_exhausted')
  send('turn.activity', { tool_name: 'Read' })
  assert.equal(instance().reason, 'running')
  assert.equal(instance().error_message, undefined)
  send('error.occurred', { kind: 'api_error' })
  send('hitl.requested', { kind: 'user_question' })
  assert.equal(instance().reason, 'user_question')
})

test('a repeated instance start only backfills metadata on a live error', () => {
  const { send, advance, instance } = monitor()
  send('instance.started', { metadata: { title: 'original' } })
  send('error.occurred', { kind: 'api_error', error_message: 'offline' })
  advance(100)
  send('instance.started', { metadata: { title: 'duplicate', cwd: '/repo' } })
  assert.partialDeepStrictEqual(instance(), {
    primary_state: 'error', reason: 'api_error', lifecycle: 'alive', error_message: 'offline',
    state_since: iso(0), metadata: { title: 'original', cwd: '/repo' },
  })
  send('turn.started')
  assert.equal(instance().reason, 'running')
  assert.equal(instance().error_message, undefined)
})

test('concurrent retry and wait completions preserve outstanding named approvals', () => {
  const { send, instance } = monitor()
  send('turn.started')
  send('hitl.requested', { kind: 'permission_approval', blocker_id: 'write' })
  for (const type of ['retry.started', 'retry.ended', 'subagent_wait.ended', 'compact.ended', 'background_wait.ended']) {
    send(type)
    assert.equal(instance().reason, 'permission_approval')
  }
  send('hitl.resolved', { blocker_id: 'write' })
  assert.equal(instance().reason, 'running')
})

test('late snapshot metadata can upgrade inferred fields while keeping authoritative values', () => {
  const { send, advance, instance } = monitor()
  send('state.snapshot', {
    primary_state: 'working', lifecycle: 'alive', confidence: 'inferred',
    metadata: { model: 'guess', title: 'guess' },
    process: { pid: 1, started_at: iso(-1000) },
  })
  advance(200)
  send('turn.activity', { metadata: { title: 'live' } })
  send('state.snapshot', {
    primary_state: 'finished', lifecycle: 'ended', metadata: { title: 'old', model: 'known' },
    process: { pid: 2, started_at: iso(-2000) },
  }, { occurred_at: iso(30), adapter_id: 'authority', source_kind: 'daemon' })
  assert.equal(instance().reason, 'running')
  assert.equal(instance().process.pid, 2)
  assert.deepEqual(instance().metadata, { title: 'live', model: 'known' })
})

test('a resumed instance starts with fresh observation leases after its original source ends', () => {
  const { send, advance, instance } = monitor({ leaseMs: 100 })
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  send('turn.started')
  send('instance.ended', { reason: 'exited' })
  advance(200)
  send('turn.started', {}, { adapter_id: 'hook', source_kind: 'hook' }, 'new')
  advance(10)
  assert.equal(instance().reason, 'running')
})

test('adding an ended child restarts retention while metadata only changes the update time', () => {
  const { send, advance, sessions } = monitor({ endedRetentionMs: 100 })
  const session = () => sessions()[0]
  send('instance.ended', { reason: 'exited' })
  send('instance.ended', { reason: 'exited' }, { instance_id: 'other' })
  advance(75)
  send('topology.linked', { parent_instance_id: 'root', link_confidence: 'explicit' }, { instance_id: 'other' })
  assert.equal(session().eviction_scheduled_at, iso(175))
  advance(50)
  send('topology.linked', { role: 'root', link_confidence: 'explicit' })
  assert.equal(session().updated_at, iso(125))
  assert.equal(session().eviction_scheduled_at, iso(175))
  assert.equal(session().archived, false)
})

test('a Session hint groups a known descendant without inventing a direct parent', () => {
  const { send, instance, sessions } = monitor()
  send('instance.started')
  send('instance.started', {
    topology: { role: 'subagent', session_hint: 'root' }, blind_spots: ['subagent_topology'],
  }, { instance_id: 'nested' })
  send('turn.started', {}, { instance_id: 'nested' })
  assert.equal(sessions().length, 1)
  assert.equal(instance('nested').session_id, 'root')
  assert.equal(instance('nested').parent_instance_id, null)
  assert.equal(sessions()[0].aggregated_state, 'working')
})

test('a late bootstrap snapshot within 50 ms cannot erase newer real-time input', () => {
  const { send, instance } = monitor()
  send('hitl.requested', { kind: 'auth_or_trust', blocker_id: 'one' },
    { adapter_id: 'hook', source_kind: 'hook' }, 'live')
  const batch = { reason: 'bootstrap', scope: 'full', sync_id: 'boot' }
  send('adapter.sync_start', batch)
  send('state.snapshot', {
    primary_state: 'working', lifecycle: 'alive', pending_blockers: [], metadata: { cwd: '/known' },
  }, { occurred_at: iso(-20) })
  send('adapter.sync_end', batch)
  assert.equal(instance().reason, 'auth_or_trust')
  assert.equal(instance().metadata.cwd, '/known')
})

test('timer jumps apply lease expiry before archive retention, with grace taking precedence over silence', () => {
  const { send, sessions, instance, core, advance } = monitor({
    leaseMs: 50, staleRetentionMs: 100, unprotectedTimeoutMs: 5, reconnectGraceMs: 20,
  })
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'a' })
  send('turn.started')
  core.eof()
  advance(10)
  assert.equal(instance().reason, 'running')
  advance(10)
  assert.equal(instance().reason, 'adapter_disconnected')
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'b' })
  send('turn.started')
  advance(150)
  assert.equal(instance().reason, 'heartbeat_timeout')
  assert.equal(instance().state_since, iso(70))
  assert.equal(sessions()[0].archived, true)
})

test('phase order compares concurrent events in one turn and admits an explicit new turn', () => {
  const { send, instance } = monitor()
  send('turn.ended', { turn_id: 'old' })
  const other = { adapter_id: 'daemon', source_kind: 'daemon' }
  send('turn.started', { turn_id: 'old' }, { ...other, occurred_at: iso(10) })
  assert.equal(instance().reason, 'turn_completed')
  send('turn.started', { turn_id: 'new' }, { ...other, occurred_at: iso(20) })
  assert.equal(instance().reason, 'running')
})

test('guarded snapshots backfill missing topology without reparenting an explicit live edge', () => {
  const { send, instance, advance } = monitor()
  send('instance.started')
  send('instance.started', {}, { instance_id: 'other' })
  send('instance.started', { topology: { parent_instance_id: 'root', link_confidence: 'explicit' } },
    { instance_id: 'child' })
  send('turn.started', {}, { instance_id: 'child' })
  advance(10)
  send('state.snapshot', {
    primary_state: 'idle', lifecycle: 'alive',
    topology: { parent_instance_id: 'other', link_confidence: 'explicit', group_id: 'team' },
  }, { instance_id: 'child', adapter_id: 'scan', source_kind: 'file_watcher' })
  assert.equal(instance('child').parent_instance_id, 'root')
  assert.equal(instance('child').group_id, 'team')
})

test('snapshot reasons stay within their primary state and lifecycle, with one slot per blocker', () => {
  const { send, instance } = monitor()
  send('state.snapshot', { primary_state: 'finished', reason: 'exited', lifecycle: 'alive' })
  assert.equal(instance().reason, 'unknown')
  send('state.snapshot', { primary_state: 'working', reason: 'quota_exhausted', lifecycle: 'alive' })
  assert.equal(instance().reason, 'unknown')
  const snapshot = {
    primary_state: 'waiting_input', reason: 'future_reason', lifecycle: 'alive',
    pending_blockers: [
      { kind: 'user_question' }, { kind: 'auth_or_trust' },
      { kind: 'user_question', blocker_id: 'q' }, { kind: 'permission_approval', blocker_id: 'q' },
    ],
  }
  send('state.snapshot', snapshot)
  assert.equal(instance().reason, 'unknown')
  assert.deepEqual(instance().pending_blockers, [
    { kind: 'auth_or_trust' }, { kind: 'permission_approval', blocker_id: 'q' },
  ])
})

test('multi-source lease expiry honors per-row renewals and records the latest expiry on clock jumps', () => {
  const { send, advance, instance } = monitor({ leaseMs: 100 })
  const daemon = { adapter_id: 'daemon', source_kind: 'daemon' }
  const poller = { adapter_id: 'poller', source_kind: 'poller' }
  const active = { primary_state: 'working', lifecycle: 'alive' }

  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'd1' }, daemon, 'd')
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'p1' }, poller, 'p')
  send('turn.started', {}, daemon, 'd')
  send('turn.started', {}, { ...daemon, instance_id: 'other' }, 'd')
  send('state.snapshot', active, poller, 'p')
  send('state.snapshot', active, { ...poller, instance_id: 'other' }, 'p')

  advance(40)
  const partial = { sync_id: 'part', scope: 'partial', reason: 'resync' }
  send('adapter.sync_start', partial, poller, 'p')
  send('state.snapshot', { ...active, sync_id: 'part' }, poller, 'p')
  send('adapter.sync_end', { ...partial, snapshot_count: 1 }, poller, 'p')

  advance(60)
  assert.equal(instance('other').reason, 'heartbeat_timeout')
  assert.equal(instance('other').state_since, iso(100))
  assert.equal(instance().primary_state, 'working')

  // Jumping across staggered leases records the last expired deadline.
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'd2' }, daemon, 'd2')
  send('turn.activity', {}, daemon, 'd2')
  advance(200)
  assert.equal(instance().reason, 'heartbeat_timeout')
  assert.equal(instance().state_since, iso(200))
})

test('full sync unbinds missing sources without overriding another active lease, and ended clears row leases', () => {
  const { core, send, advance, instance } = monitor({ leaseMs: 100, reconnectGraceMs: 0 })
  const scan = { adapter_id: 'scan', source_kind: 'poller' }
  const daemon = { adapter_id: 'daemon', source_kind: 'daemon' }
  const active = { primary_state: 'working', lifecycle: 'alive' }

  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 's1' }, scan, 's')
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 'd1' }, daemon, 'd')
  send('state.snapshot', active, scan, 's')
  send('turn.started', {}, daemon, 'd')

  const full = { sync_id: 'full', scope: 'full', reason: 'resync' }
  send('adapter.sync_start', full, scan, 's')
  send('adapter.sync_end', { ...full, snapshot_count: 0 }, scan, 's')
  assert.equal(instance().reason, 'running')

  core.eof('d')
  assert.equal(instance().reason, 'adapter_disconnected')

  // Partial row leases from before an instance ends cannot linger into a resumed lifecycle.
  send('adapter.hello', { connection_mode: 'persistent', adapter_epoch: 's2' }, scan, 's2')
  const part = { sync_id: 'part', scope: 'partial', reason: 'resync' }
  send('adapter.sync_start', part, scan, 's2')
  send('state.snapshot', { ...active, sync_id: 'part' }, scan, 's2')
  send('adapter.sync_end', { ...part, snapshot_count: 1 }, scan, 's2')
  send('instance.ended', { reason: 'exited' }, daemon, 'd-end')
  advance(60)
  send('turn.started', {}, { adapter_id: 'hook', source_kind: 'hook' }, 'h')
  advance(40)
  assert.equal(instance().reason, 'running')
})

test('a late startup backfill from a superseded adapter does not overwrite active blind spots, and reparenting clears parent_lost', () => {
  const { send, advance, instance } = monitor()
  const acp = { adapter_id: 'acp', source_kind: 'acp' }
  const hook = { adapter_id: 'hook', source_kind: 'hook' }

  send('turn.started', {}, acp)
  advance(10)
  send('instance.started', { metadata: { cwd: '/repo' }, blind_spots: ['approval_state'] }, { ...hook, occurred_at: iso(0) }, 'late')
  assert.equal(instance().metadata.cwd, '/repo')
  assert.deepEqual(instance().blind_spots, [])

  send('instance.started', {}, { instance_id: 'live-parent' })
  send('instance.started', { topology: { parent_instance_id: 'root', link_confidence: 'heuristic' } }, { instance_id: 'child' })
  send('instance.ended', { reason: 'exited' })
  assert.equal(instance('child').parent_lost, true)

  advance(10)
  send('topology.linked', { parent_instance_id: 'live-parent', link_confidence: 'explicit' }, { instance_id: 'child' })
  assert.equal(instance('child').parent_lost, false)
  assert.equal(instance('child').session_id, 'live-parent')
})
