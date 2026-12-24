import assert from 'node:assert/strict'
import test from 'node:test'
import { createPiObserver } from '../src/adapters/pi/observer.js'
import { readFrame } from '../src/schema.js'
import { encodeFrame } from '../src/wire.js'

const session = { pid: 4200, sessionId: 'main', mode: 'tui', hasUI: true }

function harness(options = {}) {
  const observer = createPiObserver({ ...session, ...options })
  let seq = 0
  function frame(message) {
    const line = encodeFrame({
      protocol_version: '1.0', event_id: String(++seq), seq, ...observer.source, ...message,
    })
    assert.ok(line, 'Expected a valid ' + message.type + ' frame')
    const result = readFrame(JSON.parse(line))
    assert.equal(result.error, undefined)
    return result.frame
  }
  return {
    send: (type, data) => observer.observe({ type, ...data }).map(frame),
    snapshots: () => observer.snapshots().map(frame),
  }
}

test('A bound pi session reports its in-memory identity and the current live snapshot', () => {
  const process = { pid: 4200, started_at: '2026-12-12T00:00:00.000Z', shared: false }
  const { send, snapshots } = harness({ process, cwd: '/work', model: { id: 'test', key: 'private' } })
  assert.deepEqual(snapshots(), [])
  const [start] = send('session_start', { reason: 'startup', previousSessionFile: '/private' })
  assert.equal(start.type, 'instance.started')
  assert.equal(start.source_kind, 'extension')
  assert.equal(start.harness, 'pi')
  assert.equal(start.instance_id, 'pi:4200:main')
  assert.deepEqual(start.payload.metadata, { cwd: '/work', model: 'test' })
  assert.deepEqual(start.payload.process, process)
  assert.ok(start.payload.blind_spots.includes('transient_retry'))
  assert.doesNotMatch(JSON.stringify(start), /private/)
  const [snapshot] = snapshots()
  assert.equal(snapshot.type, 'state.snapshot')
  assert.equal(snapshot.occurred_at, start.occurred_at)
  assert.equal(snapshot.payload.primary_state, 'idle')
  assert.equal(snapshot.payload.reason, 'initialized')
  assert.equal(snapshot.payload.lifecycle, 'alive')
  assert.deepEqual(snapshot.payload.process, process)
})

test('Only identified sessions bind and long UTF-8 keys remain distinct across reconnects', () => {
  for (const bad of [{ sessionId: '' }, { sessionId: {} }, { pid: -1 }, { pid: '123' }]) {
    assert.equal(createPiObserver({ ...session, ...bad }), undefined)
  }
  function open(suffix) {
    const { send } = harness({
      sessionId: '甲'.repeat(128) + suffix, cwd: { secret: true }, model: { id: [] },
      process: { pid: 42, started_at: '2026-12-12T00:00:00.000Z' },
    })
    return send('session_start', { reason: 'new' })[0]
  }
  const first = open('a')
  assert.equal(first.payload.process, undefined)
  assert.ok(first.payload.blind_spots.includes('process_liveness'))
  assert.equal(first.instance_id, open('a').instance_id)
  assert.equal(first.adapter_id, open('a').adapter_id)
  assert.notEqual(first.instance_id, open('b').instance_id)
  assert.notEqual(first.adapter_id, open('b').adapter_id)
})

function assistant(stopReason, answer = '') {
  return {
    role: 'assistant', stopReason, content: [
      { type: 'thinking', thinking: 'private' },
      { type: 'text', text: answer },
      { type: 'toolCall', name: 'read', arguments: { path: 'private' } },
    ],
    usage: { cost: 10 }, errorMessage: 'private',
  }
}

function started(options) {
  const pi = harness(options)
  pi.send('session_start', { reason: 'startup' })
  return pi
}

test('One turn spans repeated agent runs, queued input and retry until the final settlement', () => {
  const { send, snapshots } = started()
  for (const name of ['input', 'before_agent_start', 'agent_before_settle', 'queue_update']) {
    assert.deepEqual(send(name, { text: 'private' }), [])
  }
  const [start] = send('agent_start')
  assert.equal(start.type, 'turn.started')
  const id = start.payload.turn_id
  assert.ok(id)
  assert.equal(snapshots()[0].payload.reason, 'running')
  assert.deepEqual(send('agent_end', { messages: [assistant('error')], willRetry: true }), [])
  const [again] = send('agent_start')
  assert.equal(again.type, 'turn.activity')
  assert.equal(again.payload.turn_id, id)
  const final = assistant('stop', 'private' + '好'.repeat(1500) + ' Bearer abcdefghij done?')
  send('message_end', { message: final })
  assert.deepEqual(send('agent_end', { messages: [final, { role: 'toolResult', content: 'private' }] }), [])
  const [end] = send('agent_settled', { aborted: false })
  assert.equal(end.type, 'turn.ended')
  assert.equal(end.payload.turn_id, id)
  assert.ok(end.truncated)
  assert.ok(Buffer.byteLength(end.payload.last_assistant_excerpt) <= 4096)
  assert.match(end.payload.last_assistant_excerpt, /好 Bearer \[REDACTED\] done\?$/)
  assert.doesNotMatch(JSON.stringify(end), /private|thinking|usage|abcdefghij|\ufffd/)
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  const [snapshot] = snapshots()
  assert.equal(snapshot.payload.primary_state, 'finished')
  assert.equal(snapshot.payload.reason, 'turn_completed')
  assert.equal(snapshot.occurred_at, end.occurred_at)
  assert.doesNotMatch(JSON.stringify(snapshot), /done\?/)
  assert.notEqual(send('agent_start')[0].payload.turn_id, id)
  assert.equal(send('agent_settled', { aborted: false })[0].payload.skip_classifier, true)
})

test('Settlement prioritizes user interruption, then the latest failure, and permits a new run', () => {
  const { send, snapshots } = started()
  send('agent_start')
  send('agent_end', { messages: [assistant('error')] })
  assert.equal(send('agent_settled', { aborted: true })[0].type, 'turn.interrupted')
  assert.equal(snapshots()[0].payload.reason, 'user_interrupted')
  send('agent_start')
  const error = { ...assistant('error'), errorMessage: 'HTTP 429 private' }
  send('message_end', { message: error })
  const [failed] = send('agent_settled', { aborted: false })
  assert.equal(failed.type, 'error.occurred')
  assert.deepEqual(failed.payload, { kind: 'api_error', fatal: false })
  assert.equal(snapshots()[0].payload.primary_state, 'error')
  assert.equal(snapshots()[0].payload.lifecycle, 'alive')
  send('agent_start')
  send('message_end', { message: assistant('length', 'partial') })
  assert.equal(send('agent_settled', { aborted: false })[0].type, 'turn.ended')
})

test('One-shot failures survive quit, including print truncation, while session switches exit once', () => {
  for (const [mode, stopReason] of [['print', 'length'], ['json', 'error']]) {
    const { send, snapshots } = started({ mode, hasUI: false })
    send('agent_start')
    send('message_end', { message: assistant(stopReason, 'private') })
    assert.equal(send('agent_settled', { aborted: false })[0].type, 'error.occurred')
    const [final] = send('session_shutdown', { reason: 'quit' })
    assert.equal(final.type, 'state.snapshot')
    assert.equal(final.payload.primary_state, 'error')
    assert.equal(final.payload.lifecycle, 'ended')
    assert.deepEqual(snapshots(), [])
    assert.deepEqual(send('session_shutdown', { reason: 'quit' }), [])
  }
  for (const reason of ['fork', 'resume', 'new', 'quit']) {
    const { send, snapshots } = started()
    assert.deepEqual(send('session_before_switch'), [])
    assert.deepEqual(send('session_before_fork'), [])
    assert.deepEqual(send('session_tree'), [])
    assert.equal(snapshots()[0].instance_id, 'pi:4200:main')
    const [exit] = send('session_shutdown', { reason })
    assert.equal(exit.type, 'instance.ended')
    assert.equal(exit.payload.reason, 'exited')
    assert.deepEqual(send('agent_start'), [])
    assert.deepEqual(snapshots(), [])
  }
})

test('Agent progress is coalesced, correlates nested tools and carries only current display metadata', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T00:00:00Z') })
  const { send, snapshots } = started()
  assert.deepEqual(send('session_info_changed', { name: '新'.repeat(200), raw: 'private' }), [])
  assert.deepEqual(send('model_select', { model: { id: 'model-2', apiKey: 'private' } }), [])
  const [start] = send('agent_start')
  assert.equal(start.payload.metadata.model, 'model-2')
  assert.ok(start.truncated)
  assert.match(start.payload.metadata.title, /^新+…$/)
  assert.equal(send('turn_start', { turnIndex: 0 })[0].type, 'turn.activity')
  const manual = { role: 'bashExecution', command: 'private', output: 'private' }
  assert.deepEqual(send('user_bash', manual), [])
  for (const type of ['message_start', 'message_update', 'message_end']) {
    assert.deepEqual(send(type, { message: manual }), [])
  }
  const tool = { toolCallId: 'a', parentToolCallId: 'p', toolName: 'bash', args: manual }
  const [open] = send('tool_execution_start', tool)
  assert.equal(open.payload.tool_name, 'bash')
  assert.equal(open.instance_id, start.instance_id)
  assert.equal(open.payload.turn_id, start.payload.turn_id)
  const updates = Array.from({ length: 100 }, () => send('tool_execution_update', {
    toolCallId: 'a', partialResult: 'private',
  })).flat()
  assert.ok(updates.length <= 1)
  t.mock.timers.tick(1000)
  const [progress] = send('tool_execution_update', { toolCallId: 'a', partialResult: 'private' })
  assert.equal(progress.payload.tool_name, 'bash')
  const [end] = send('tool_execution_end', { toolCallId: 'a', isError: true, result: manual })
  assert.equal(end.type, 'turn.activity')
  assert.equal(end.payload.tool_name, 'bash')
  assert.doesNotMatch(JSON.stringify([open, progress, end]), /private/)
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  assert.equal(snapshots()[0].occurred_at, '2026-12-12T00:00:01.000Z')
  t.mock.timers.tick(2000)
  assert.equal(snapshots()[0].occurred_at, '2026-12-12T00:00:01.000Z')
  assert.equal(send('agent_settled', { aborted: false })[0].type, 'turn.ended')
})

test('Extension tracks one visible prompt across parallel activity and reconnects, and skips custom screens', () => {
  const { send, snapshots } = started()
  send('agent_start')
  assert.deepEqual(send('ui_prompt_start', { kind: 'custom', title: 'question?' }), [])
  assert.deepEqual(send('ui_prompt_end', { kind: 'custom' }), [])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  const [ask] = send('ui_prompt_start', { kind: 'select', title: 'private' })
  assert.equal(ask.type, 'hitl.requested')
  assert.equal(ask.payload.kind, 'user_question')
  assert.ok(ask.payload.blocker_id)
  assert.doesNotMatch(JSON.stringify(ask), /private/)
  assert.deepEqual(send('ui_prompt_start', { kind: 'confirm' }), [])
  const [activity] = send('tool_execution_start', { toolCallId: 'other', toolName: 'read' })
  assert.equal(activity.type, 'turn.activity')
  const [snapshot] = snapshots()
  assert.equal(snapshot.payload.primary_state, 'waiting_input')
  assert.equal(snapshot.payload.reason, 'user_question')
  assert.deepEqual(snapshot.payload.pending_blockers, [ask.payload])
  const [close] = send('ui_prompt_end', { kind: 'select' })
  assert.equal(close.type, 'hitl.resolved')
  assert.deepEqual(close.payload, { blocker_id: ask.payload.blocker_id, resolution: 'unknown' })
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  assert.deepEqual(snapshots()[0].payload.pending_blockers, [])
  const [approval] = send('ui_prompt_start', { kind: 'confirm' })
  assert.equal(approval.payload.kind, 'permission_approval')
  assert.notEqual(approval.payload.blocker_id, ask.payload.blocker_id)
  send('agent_settled', { aborted: true })
  assert.deepEqual(send('ui_prompt_end', { kind: 'confirm' }), [])
  assert.equal(snapshots()[0].payload.reason, 'user_interrupted')
})

test('Closing an out-of-turn prompt restores the previous result and an open dialog delays completion', () => {
  for (const config of [{ mode: 'print' }, { mode: 'json' }, { hasUI: false }]) {
    const { send } = started(config)
    assert.deepEqual(send('ui_prompt_start', { kind: 'select' }), [])
    assert.deepEqual(send('ui_prompt_end', { kind: 'select' }), [])
  }
  const { send, snapshots } = started({ mode: 'rpc' })
  const [question] = send('ui_prompt_start', { kind: 'editor' })
  assert.equal(question.payload.kind, 'user_question')
  const idle = send('ui_prompt_end', { kind: 'editor' })
  assert.deepEqual(idle.map(f => f.type), ['hitl.resolved', 'state.snapshot'])
  assert.equal(idle[1].payload.primary_state, 'idle')
  send('agent_start')
  send('ui_prompt_start', { kind: 'input' })
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  assert.equal(snapshots()[0].payload.primary_state, 'waiting_input')
  const done = send('ui_prompt_end', { kind: 'input' })
  assert.deepEqual(done.map(f => f.type), ['hitl.resolved', 'turn.ended'])
  send('ui_prompt_start', { kind: 'select' })
  assert.equal(send('ui_prompt_end', { kind: 'select' })[1].payload.reason, 'turn_completed')
})

test('Manual compaction restores the resting state on success or cancellation, and reports preparation errors', () => {
  const { send, snapshots } = started()
  for (const end of ['session_compact', 'session_compact_failed']) {
    assert.equal(send('session_before_compact', { reason: 'manual' })[0].type, 'compact.started')
    assert.equal(snapshots()[0].payload.reason, 'compacting')
    assert.deepEqual(send('summarization_retry_scheduled'), [])
    const finished = send(end, { reason: 'manual', aborted: end === 'session_compact_failed' })
    assert.deepEqual(finished.map(f => f.type), ['compact.ended', 'state.snapshot'])
    assert.equal(finished[1].payload.primary_state, 'idle')
  }
  const [error] = send('session_compact_failed', { reason: 'manual', aborted: false, errorMessage: 'private' })
  assert.equal(error.type, 'error.occurred')
  assert.deepEqual(error.payload, { kind: 'runtime_error', fatal: false })
})

test('Automatic recovery waits for settlement and a later assistant success supersedes a compaction error', () => {
  for (const [start, end] of [['session_before_compact', 'session_compact_failed'], ['compaction_start', 'compaction_end']]) {
    const { send } = started()
    for (const recover of [false, true]) {
      send('agent_start')
      send('message_end', { message: assistant('error') })
      assert.equal(send(start, { reason: 'overflow' })[0].type, 'compact.started')
      assert.deepEqual(send('summarization_retry_finished'), [])
      const done = send(end, { reason: 'overflow', aborted: false, errorMessage: 'private' })
      assert.deepEqual(done.map(f => f.type), ['compact.ended'])
      if (recover) {
        send('agent_start')
        send('message_end', { message: assistant('stop', 'ok') })
      }
      const [result] = send('agent_settled', { aborted: false })
      if (recover) assert.equal(result.type, 'turn.ended')
      else assert.deepEqual(result.payload, { kind: 'runtime_error', fatal: false })
    }
  }
})

test('Binding to work already in progress or reloading reports one current snapshot without replay', () => {
  const { send, snapshots } = harness()
  const [attach] = send('session_start', { reason: 'startup', isIdle: false })
  assert.equal(attach.type, 'state.snapshot')
  assert.equal(attach.payload.primary_state, 'working')
  assert.equal(attach.payload.pending_blockers, undefined)
  assert.equal(send('agent_start')[0].type, 'turn.activity')
  const [end] = send('agent_settled', { aborted: false })
  assert.deepEqual(send('session_shutdown', { reason: 'reload' }), [])
  const [again] = send('session_start', { reason: 'reload', isIdle: true })
  assert.equal(again.type, 'state.snapshot')
  assert.equal(again.payload.reason, 'turn_completed')
  assert.equal(again.instance_id, end.instance_id)
  assert.equal(snapshots()[0].payload.reason, 'turn_completed')
  const fresh = harness().send('session_start', { reason: 'reload', isIdle: true, hasPendingMessages: true })
  assert.equal(fresh[0].payload.primary_state, 'idle')
  assert.equal(fresh[0].payload.reason, 'unknown')
  assert.equal(fresh[0].payload.confidence, 'inferred')
  assert.ok(fresh[0].payload.blind_spots.includes('turn_boundary'))
})

test('Session subscription retry evidence distinguishes later success, cancellation and exhaustion', () => {
  const { send, snapshots } = started()
  for (const outcome of ['ok', 'cancel', 'exhausted']) {
    send('agent_start')
    send('agent_end', { messages: [assistant('error')], willRetry: true })
    const [start] = send('auto_retry_start', { attempt: 1, delayMs: 250, errorMessage: 'private' })
    assert.equal(start.type, 'retry.started')
    assert.deepEqual(start.payload, { attempt: 1, backoff_ms: 250 })
    assert.equal(snapshots()[0].payload.reason, 'retrying')
    if (outcome === 'ok') {
      send('agent_start')
      send('message_end', { message: assistant('stop', 'ok') })
    }
    const [end] = send('auto_retry_end', {
      attempt: 1, success: outcome === 'ok', finalError: outcome === 'cancel' ? 'Retry cancelled' : 'private',
    })
    assert.equal(end.type, 'retry.ended')
    assert.deepEqual(end.payload, { attempt: 1, succeeded: outcome === 'ok' })
    const [result] = send('agent_settled', { aborted: false })
    assert.equal(result.type, { ok: 'turn.ended', cancel: 'turn.interrupted', exhausted: 'error.occurred' }[outcome])
    assert.doesNotMatch(JSON.stringify(result), /private/)
  }
})

test('An RPC host reconciles only confirmed human requests by ID, including overlapping dialogs and timeouts', () => {
  const { send, snapshots } = started({ mode: 'rpc', sourceKind: 'daemon' })
  send('agent_start')
  send('pending_ui_requests', { requests: [] })
  assert.deepEqual(send('ui_prompt_start', { kind: 'select' }), [])
  for (const method of ['notify', 'setStatus', 'custom']) {
    assert.deepEqual(send('extension_ui_request', { method, id: 'skip', human: true }), [])
  }
  assert.deepEqual(send('extension_ui_request', { method: 'confirm', id: 'auto' }), [])
  const [first] = send('extension_ui_request', { id: '0', method: 'confirm', human: true, message: 'private' })
  const [second] = send('extension_ui_request', {
    id: 'x'.repeat(150), method: 'input', human: true, purpose: 'auth_or_trust', placeholder: 'private',
  })
  assert.equal(first.source_kind, 'daemon')
  assert.equal(first.payload.kind, 'permission_approval')
  assert.equal(second.payload.kind, 'auth_or_trust')
  assert.notEqual(first.payload.blocker_id, second.payload.blocker_id)
  assert.deepEqual(snapshots()[0].payload.pending_blockers, [first.payload, second.payload])
  assert.deepEqual(send('extension_ui_response', { id: 'missing', value: 'private' }), [])
  const [deny] = send('extension_ui_response', { id: '0', confirmed: false })
  assert.deepEqual(deny.payload, { blocker_id: first.payload.blocker_id, resolution: 'denied' })
  assert.deepEqual(snapshots()[0].payload.pending_blockers, [second.payload])
  assert.equal(snapshots()[0].payload.reason, 'auth_or_trust')
  const [timeout] = send('extension_ui_closed', { id: 'x'.repeat(150) })
  assert.deepEqual(timeout.payload, { blocker_id: second.payload.blocker_id, resolution: 'unknown' })
  assert.deepEqual(send('extension_ui_response', { id: 'x'.repeat(150), value: 'late' }), [])
  assert.deepEqual(snapshots()[0].payload.pending_blockers, [])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  for (const [response, resolution] of [[{ value: 'private' }, 'answered'], [{ cancelled: true }, 'dismissed'],
    [{ confirmed: true }, 'approved']]) {
    send('extension_ui_request', { id: 'a', method: 'select', human: true })
    const [resolved] = send('extension_ui_response', { id: 'a', ...response })
    assert.equal(resolved.payload.resolution, resolution)
    assert.doesNotMatch(JSON.stringify(resolved), /private/)
  }
})

test('a late dialog close preserves the host requests that replaced it', () => {
  const { send, snapshots } = started({ mode: 'rpc' })
  send('agent_start')
  send('ui_prompt_start', { kind: 'confirm' })
  const requests = [{ id: 'one', method: 'confirm' }, { id: 'two', method: 'select' }]
  const [replacement] = send('pending_ui_requests', { requests })
  assert.equal(replacement.payload.pending_blockers.length, 2)
  assert.deepEqual(send('ui_prompt_end'), [])
  assert.deepEqual(send('agent_settled', { aborted: false }), [])

  send('extension_ui_response', { id: 'one', confirmed: true })
  const [remaining] = snapshots()
  assert.equal(remaining.payload.reason, 'user_question')
  assert.deepEqual(remaining.payload.pending_blockers, [replacement.payload.pending_blockers[1]])
  const done = send('extension_ui_closed', { id: 'two' })
  assert.deepEqual(done.map(frame => frame.type), ['hitl.resolved', 'turn.ended'])
})

test('An RPC host joins a known session from get_state and supplies its pending table separately', () => {
  const { send, snapshots } = harness({ mode: 'rpc', sourceKind: 'daemon' })
  const state = {
    command: 'get_state', success: true, data: {
      sessionId: 'main', sessionFile: '/private', sessionName: 'dev', pendingMessageCount: 3,
      isStreaming: true, isCompacting: true, model: { id: 'm2', apiKey: 'private' },
    },
  }
  assert.deepEqual(send('response', { ...state, data: { ...state.data, sessionId: 'elsewhere' } }), [])
  assert.deepEqual(send('response', { ...state, success: false }), [])
  const [attach] = send('response', state)
  assert.equal(attach.type, 'state.snapshot')
  assert.equal(attach.payload.reason, 'compacting')
  assert.deepEqual(attach.payload.metadata, { title: 'dev', model: 'm2' })
  assert.equal(attach.payload.pending_blockers, undefined)
  assert.doesNotMatch(JSON.stringify(attach), /private/)
  send('compaction_end', { aborted: false })
  assert.equal(snapshots()[0].payload.reason, 'running')
  const [partial] = send('extension_ui_request', { id: 'abc', method: 'select', human: true })
  assert.equal(snapshots()[0].payload.pending_blockers, undefined)
  const [full] = send('pending_ui_requests', { requests: [{ id: 'abc', method: 'select' }] })
  assert.deepEqual(full.payload.pending_blockers, [partial.payload])
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  assert.equal(send('pending_ui_requests', { requests: [] }).at(-1).type, 'turn.ended')
  const [known] = send('response', { ...state, data: { ...state.data, isStreaming: false, isCompacting: false } })
  assert.equal(known.payload.reason, 'turn_completed')
})

test('Only host-confirmed relationships survive reconnect and history never becomes a parent edge', () => {
  const topology = { group_id: 'team', role: 'lead', member_name: 'P', participation: 'participant',
    link_confidence: 'explicit', forked_from: 'pi:4000:old', extra: 'private' }
  const { send, snapshots } = harness({ topology })
  const [start] = send('session_start', { reason: 'fork', previousSessionFile: '/private' })
  assert.equal(start.payload.topology.group_id, 'team')
  assert.equal(start.payload.topology.forked_from, 'pi:4000:old')
  assert.equal(start.payload.topology.parent_instance_id, undefined)
  assert.deepEqual(send('topology', { parentSession: '/private' }), [])
  const [link] = send('topology', {
    parent_instance_id: 'pi:4000:parent', link_confidence: 'explicit', extra: 'private',
  })
  assert.equal(link.type, 'topology.linked')
  assert.deepEqual(link.payload, { parent_instance_id: 'pi:4000:parent', link_confidence: 'explicit' })
  assert.equal(snapshots()[0].payload.topology.parent_instance_id, 'pi:4000:parent')
  assert.equal(snapshots()[0].payload.topology.group_id, 'team')
  assert.doesNotMatch(JSON.stringify([start, link, snapshots()]), /private/)
})

test('Only confirmed synchronous subagent calls hold a turn until the last tool returns', () => {
  const { send, snapshots } = started()
  send('agent_start')
  send('tool_execution_start', { toolCallId: 'a', toolName: 'subagent' })
  assert.equal(snapshots()[0].payload.reason, 'running')
  const [wait] = send('subagent_wait_start', { toolCallId: 'a', childInstanceIds: ['pi:21:x', 'pi:21:x'] })
  assert.equal(wait.type, 'subagent_wait.started')
  assert.deepEqual(wait.payload.child_instance_ids, ['pi:21:x'])
  send('subagent_wait_start', { toolCallId: 'b' })
  assert.equal(snapshots()[0].payload.reason, 'waiting_subagent')
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  const intermediate = send('tool_execution_end', { toolCallId: 'a', isError: true })
  assert.ok(intermediate.every(f => f.type === 'turn.activity'))
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  const last = send('subagent_wait_end', { toolCallId: 'b' })
  assert.deepEqual(last.map(f => f.type), ['subagent_wait.ended', 'turn.ended'])
  assert.equal(snapshots()[0].payload.primary_state, 'finished')
})

test('A finite awaited task holds settlement while services, detached jobs and agent tools do not', () => {
  const { send, snapshots } = started()
  const build = { id: 'B', label: 'build', finite: true, awaited: true, stdout: 'private' }
  const tasks = [
    { id: 'server', finite: false, awaited: true }, { id: 'no-wait', finite: true, awaited: false },
    { ...build, id: 'child', agent: true },
  ]
  send('agent_start')
  assert.deepEqual(send('background_tasks', { tasks }), [])
  const [start] = send('background_tasks', { tasks: [build, ...tasks, { ...build, id: 'C' }] })
  assert.equal(start.type, 'background_wait.started')
  assert.equal(start.payload.background_task_count, 2)
  assert.doesNotMatch(JSON.stringify(start), /private|server|child|no-wait/)
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  const [remaining] = send('background_tasks', { tasks: [build] })
  assert.equal(remaining.type, 'background_wait.ended')
  assert.deepEqual(remaining.payload, { background_task_count: 1, background_tasks: [{ id: 'B', label: 'build' }] })
  assert.equal(snapshots()[0].payload.reason, 'waiting_background')
  assert.equal(snapshots()[0].payload.background_task_count, 1)
  const done = send('background_tasks', { tasks: [] })
  assert.deepEqual(done.map(f => f.type), ['background_wait.ended', 'turn.ended'])
  assert.deepEqual(done[0].payload, { background_task_count: 0, background_tasks: [] })
  send('agent_start')
  send('background_tasks', { tasks: [build] })
  send('message_end', { message: assistant('error') })
  assert.equal(send('agent_settled', { aborted: false })[0].type, 'error.occurred')
  assert.equal(snapshots()[0].payload.primary_state, 'error')
})

test('A live JSON host may declare asynchronous waiting at settlement without a completion signal', () => {
  const { send, snapshots } = harness({ mode: 'json', sourceKind: 'daemon' })
  assert.deepEqual(send('session', { id: 'other' }), [])
  const [start] = send('session', { id: 'main', cwd: '/fixture', parentSession: '/private' })
  assert.equal(start.type, 'instance.started')
  assert.equal(start.payload.metadata.cwd, '/fixture')
  assert.equal(start.payload.topology, undefined)
  for (const reason of ['waiting_peer', 'waiting_subagent']) {
    send('agent_start')
    assert.deepEqual(send('collaboration_wait', { reason }), [])
    const [idle] = send('agent_settled', { aborted: false })
    assert.equal(idle.type, 'idle.entered')
    assert.equal(idle.payload.reason, reason)
    assert.equal(snapshots()[0].payload.primary_state, 'idle')
  }
})

test('A terminal source emits only attributed OSC 7501 snapshots without claiming a full request table', () => {
  const { send, snapshots } = harness({ mode: 'terminal', sourceKind: 'daemon' })
  assert.deepEqual(send('program_status', { app: 'other', state: 'working' }), [])
  assert.deepEqual(snapshots(), [])
  for (const [state, kind, primary, reason] of [
    ['working', undefined, 'working', 'running'],
    ['blocked', 'auth', 'waiting_input', 'auth_or_trust'],
    ['blocked', 'question', 'waiting_input', 'user_question'],
    ['blocked', 'permission', 'waiting_input', 'permission_approval'],
    ['blocked', 'custom', 'waiting_input', 'unknown'],
    ['done', undefined, 'finished', 'turn_completed'],
    ['error', undefined, 'error', 'unknown'],
    ['idle', undefined, 'idle', 'unknown'],
  ]) {
    const [status] = send('program_status', { app: 'pi', state, kind, message: 'private' })
    assert.equal(status.type, 'state.snapshot')
    assert.equal(status.payload.primary_state, primary)
    assert.equal(status.payload.reason, reason)
    assert.equal(status.payload.pending_blockers, undefined)
    assert.equal(snapshots()[0].payload.primary_state, primary)
    assert.ok(status.payload.blind_spots.includes('turn_boundary'))
    assert.doesNotMatch(JSON.stringify(status), /private/)
  }
})

test('Custom UI, login and trust require individual host evidence, with only the known outcome retained', () => {
  const { send, snapshots } = started()
  assert.deepEqual(send('project_trust', { trusted: false }), [])
  assert.deepEqual(send('ui_prompt_start', { kind: 'custom' }), [])
  assert.deepEqual(send('human_prompt', { id: 'purpose-unknown', kind: 'custom' }), [])
  for (const kind of ['user_question', 'auth_or_trust']) {
    const [ask] = send('human_prompt', { id: 'host-ui', kind, title: 'private' })
    assert.equal(ask.payload.kind, kind)
    assert.equal(snapshots()[0].payload.reason, kind)
    assert.deepEqual(send('ui_prompt_end', { kind: 'custom' }), [])
    const [end] = send('human_prompt_end', { id: 'host-ui', resolution: 'dismissed', value: 'private' })
    assert.equal(end.payload.blocker_id, ask.payload.blocker_id)
    assert.equal(end.payload.resolution, 'dismissed')
    assert.doesNotMatch(JSON.stringify([ask, end]), /private/)
    assert.equal(snapshots()[0].payload.primary_state, 'idle')
  }
})

test('A confirmed host outcome substitutes for a missing settlement and a fatal result suppresses normal cleanup', () => {
  const { send, snapshots } = started({ mode: 'rpc', sourceKind: 'daemon' })
  send('agent_start')
  assert.deepEqual(send('agent_end', { messages: [assistant('stop', 'ok')] }), [])
  assert.equal(send('run_result', { outcome: 'completed' })[0].type, 'turn.ended')
  assert.deepEqual(send('agent_settled', { aborted: false }), [])
  send('agent_start')
  assert.equal(send('run_result', { outcome: 'aborted' })[0].type, 'turn.interrupted')
  send('agent_start')
  send('ui_prompt_start', { kind: 'confirm' })
  const [error] = send('run_result', { outcome: 'error', kind: 'quota_exhausted', fatal: true, stack: 'private' })
  assert.equal(error.type, 'error.occurred')
  assert.deepEqual(error.payload, { kind: 'quota_exhausted', fatal: true })
  assert.deepEqual(send('ui_prompt_end', { kind: 'confirm' }), [])
  assert.deepEqual(send('session_shutdown', { reason: 'quit' }), [])
  assert.deepEqual(snapshots(), [])
  assert.equal(started().send('session_disposed')[0].payload.reason, 'exited')
  assert.equal(started().send('session_cancelled')[0].payload.reason, 'cancelled')
})

test('Only one matching crash record after verified process loss can close an instance as crashed', () => {
  const { send, snapshots } = started({ sourceKind: 'daemon' })
  const evidence = {
    processGone: true, sessionFile: '/private/main.jsonl', startedAt: '2026-12-12T10:00:00Z',
    endedAt: '2026-12-12T10:10:00Z',
  }
  const crash = {
    sessionFile: evidence.sessionFile, timestamp: '2026-12-12T10:05:00Z', kind: 'uncaught_exception',
    message: 'private', stack: 'private',
  }
  for (const records of [
    [crash, { ...crash, kind: 'fatal_error' }], [{ ...crash, kind: 'terminal_lost' }],
    [{ ...crash, sessionFile: null }], [{ ...crash, timestamp: '2026-12-12T09:00:00Z' }],
  ]) assert.deepEqual(send('crash_log', { ...evidence, records }), [])
  assert.deepEqual(send('crash_log', { ...evidence, records: [crash], processGone: false }), [])
  const [result] = send('crash_log', { ...evidence, records: [{ ...crash, sessionFile: '/else' }, crash] })
  assert.equal(result.type, 'instance.ended')
  assert.equal(result.payload.reason, 'crashed')
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.deepEqual(snapshots(), [])
})

test('Malformed native evidence cannot invent an outcome, clear live questions or poison later frames', () => {
  const observer = createPiObserver(session)
  for (const event of [null, undefined, 0, {}, { type: [] }]) assert.deepEqual(observer.observe(event), [])
  const { send, snapshots } = started({
    process: { pid: 4200, started_at: 'we saw it today' },
  })
  send('agent_start')
  send('pending_ui_requests', { requests: [{ id: 'a', method: 'select' }] })
  for (const [type, data] of [
    ['pending_ui_requests', { requests: [null] }],
    ['extension_ui_response', { id: 'a', value: {} }],
    ['tool_execution_start', { toolCallId: {}, toolName: ['secret'] }],
    ['session_shutdown', { reason: 'arbitrary' }],
    ['agent_settled', { aborted: 'false' }],
    ['agent_settled', {}],
  ]) assert.deepEqual(send(type, data), [])
  assert.equal(snapshots()[0].payload.pending_blockers.length, 1)
  assert.deepEqual(send('extension_ui_response', { id: 'a', value: 'ok' }).map(f => f.type), ['hitl.resolved'])
  send('message_end', { message: { role: 'assistant', stopReason: 'error' } })
  send('agent_end', { messages: [null, { role: 'assistant', stopReason: {} }] })
  assert.equal(send('agent_settled', { aborted: false })[0].type, 'error.occurred')
})

test('Known host coverage narrows the snapshot blind spots, while a partial UI feed stays partial', () => {
  const { send, snapshots } = started({ mode: 'rpc', sourceKind: 'daemon' })
  assert.ok(!snapshots()[0].payload.blind_spots.includes('transient_retry'))
  send('pending_ui_requests', { requests: [] })
  assert.ok(!snapshots()[0].payload.blind_spots.includes('user_question'))
  send('agent_start')
  send('background_tasks', { tasks: [] })
  assert.ok(!snapshots()[0].payload.blind_spots.includes('background_tasks'))
  const partial = started()
  partial.send('ui_prompt_start', { kind: 'select' })
  partial.send('ui_prompt_end', { kind: 'select' })
  partial.send('human_prompt', { id: 'auth', kind: 'auth_or_trust' })
  assert.equal(partial.snapshots()[0].payload.pending_blockers, undefined)
})

test('Optional malformed host metadata cannot suppress valid lifecycle observations', () => {
  const { send, snapshots } = harness({
    process: { pid: 4200, started_at: '2026-12-12' },
    topology: { link_confidence: 'explicit', parent_instance_id: '界'.repeat(100), participation: 'observer' },
  })
  const [start] = send('session_start', { reason: 'startup' })
  assert.equal(start.type, 'instance.started')
  assert.equal(start.payload.process, undefined)
  assert.equal(start.payload.topology, undefined)
  assert.equal(snapshots()[0].payload.reason, 'initialized')
})

test('Whitespace-only strings are rejected consistently across pi identifiers, metadata, prompts and crash logs', () => {
  assert.equal(createPiObserver({ ...session, sessionId: '   \t\n ' }), undefined)
  const { send, snapshots } = harness({
    mode: 'rpc',
    sourceKind: 'daemon',
    cwd: '   ',
    title: '\t ',
    model: { id: '  ' },
    topology: { link_confidence: 'explicit', parent_instance_id: '   ', group_id: '\n' },
  })
  const [start] = send('session_start', { reason: 'startup' })
  assert.deepEqual(start.payload.metadata, {})
  assert.equal(start.payload.topology, undefined)
  send('agent_start')
  assert.deepEqual(send('tool_execution_start', { toolCallId: '   ', toolName: 'bash' }), [])
  assert.deepEqual(send('human_prompt', { id: '  ', kind: 'user_question' }), [])
  assert.deepEqual(send('extension_ui_request', { id: '\t', method: 'confirm', human: true }), [])
  assert.deepEqual(send('background_tasks', { tasks: [{ id: '  ', finite: true, awaited: true }] }), [])
  assert.deepEqual(send('topology', { link_confidence: 'explicit', parent_instance_id: '  ' }), [])
  assert.deepEqual(send('crash_log', {
    processGone: true,
    sessionFile: '   ',
    startedAt: '2026-12-12T10:00:00Z',
    endedAt: '2026-12-12T10:10:00Z',
    records: [{ sessionFile: '   ', timestamp: '2026-12-12T10:05:00Z', kind: 'fatal_error' }],
  }), [])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
})
