import assert from 'node:assert/strict'
import test from 'node:test'
import * as agy from '../src/adapters/agy.js'
import { createAcpObserver } from '../src/adapters/agy/acp.js'
import { readFrame } from '../src/schema.js'
import { encodeFrame } from '../src/wire.js'

function frames(messages, source_kind = 'hook') {
  return messages.map((message, index) => {
    const line = encodeFrame({
      protocol_version: '1.0', adapter_id: 'agy-test', harness: 'agy', source_kind,
      occurred_at: '2026-12-10T00:00:00.000Z', event_id: String(index), ...message,
    })
    assert.ok(line)
    assert.doesNotMatch(line, /PRIVATE/)
    const { frame } = readFrame(JSON.parse(line))
    assert.ok(frame)
    return frame
  })
}

function hook(hookEventName, data = {}) {
  return frames(agy.hook({ hookEventName, conversationId: 'a-b', ...data }))
}

test('SessionStart retains the full conversation ID, safe metadata and Hook blind spots', () => {
  const [frame] = hook('SessionStart', {
    cwd: '/work/project', workspacePaths: ['/work'], modelName: 'gemini',
    lastUserInput: 'PRIVATE', transcriptPath: '/PRIVATE', parentConversationId: 'PRIVATE',
  })
  assert.equal(frame.instance_id, 'agy:a-b')
  assert.equal(frame.type, 'instance.started')
  assert.deepEqual(frame.payload.metadata, { cwd: '/work/project', workspace_root: '/work', model: 'gemini' })
  for (const gap of ['approval_state', 'user_question', 'subagent_topology', 'process_liveness']) {
    assert.ok(frame.payload.blind_spots.includes(gap))
  }
  for (const conversationId of ['', '  ', null, 5, '中'.repeat(85)]) {
    assert.deepEqual(hook('SessionStart', { conversationId }), [])
  }
})

test('Hook responses keep permission decisions with the host and permit normal stops', () => {
  assert.equal(agy.syncHook, true)
  assert.equal(agy.mirrorSourceKind, 'acp')
  assert.equal(typeof agy.createMirror, 'function')
  const result = hookEventName => agy.neutralResult({ hookEventName, decision: 'auto_approve' })
  assert.deepEqual(result('PreToolUse'), { decision: 'allow' })
  assert.deepEqual(result('Stop'), { decision: 'stop' })
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation', 'PostToolUse']) {
    assert.deepEqual(result(event), {})
  }
  assert.equal(agy.neutralResult(null), undefined)
  assert.equal(result('unknown'), undefined)
})

test('Only the first PreInvocation starts a turn, later model and tool calls show activity', () => {
  assert.equal(hook('PreInvocation', { invocationNum: 0, initialNumSteps: 45 })[0].type, 'turn.started')
  assert.equal(hook('PreInvocation', { invocationNum: 2 })[0].type, 'turn.activity')
  assert.equal(hook('PostInvocation', { invocationNum: 0 })[0].type, 'turn.activity')
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const [frame] = hook(event, {
      toolCall: { name: 'run_command', args: { CommandLine: 'PRIVATE' } }, error: 'PRIVATE',
    })
    assert.equal(frame.type, 'turn.activity')
    assert.deepEqual(frame.payload, { tool_name: 'run_command' })
  }
  assert.deepEqual(hook('PreToolUse', { toolCall: { name: { arbitrary: true } } }), [])
  assert.deepEqual(agy.hook(null), [])
  assert.deepEqual(hook('constructor'), [])
})

test('An interactive ask_question emits only an inferred hint until the matching tool returns', () => {
  const toolCall = { id: 'ask1', name: 'ask_question', args: { Question: 'PRIVATE' } }
  const asking = hook('PreToolUse', { toolCall, stepIdx: 7 })
  assert.equal(asking.length, 1)
  assert.equal(asking[0].type, 'state.snapshot')
  const { payload } = asking[0]
  assert.equal(payload.primary_state, 'waiting_input')
  assert.equal(payload.reason, 'user_question')
  assert.equal(payload.confidence, 'inferred')
  assert.ok(payload.blind_spots.includes('user_question'))
  assert.ok(!('pending_blockers' in payload))
  const [resumed] = hook('PostToolUse', { toolCall, error: 'blocked PRIVATE' })
  assert.equal(resumed.type, 'turn.activity')
  assert.equal(resumed.payload.tool_name, 'ask_question')
})

test('Stop waits for a fully idle, normal end, including after a previous continuation', () => {
  const stop = { terminationReason: 'NO_TOOL_CALL', fullyIdle: false }
  const [waiting] = hook('Stop', stop)
  assert.equal(waiting.type, 'state.snapshot')
  assert.equal(waiting.payload.primary_state, 'idle')
  assert.equal(waiting.payload.reason, 'unknown')
  assert.equal(waiting.payload.confidence, 'inferred')
  assert.ok(waiting.payload.blind_spots.includes('background_tasks'))
  const [done] = hook('Stop', { ...stop, fullyIdle: true, continuationActive: true, executionNum: 1 })
  assert.equal(done.type, 'turn.ended')
  assert.deepEqual(done.payload, { skip_classifier: true })
  for (const terminationReason of ['MAX_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED', 'TERMINAL_CUSTOM_HOOK']) {
    const [uncertain] = hook('Stop', { terminationReason, fullyIdle: true })
    assert.equal(uncertain.type, 'state.snapshot')
    assert.ok(uncertain.payload.blind_spots.includes('turn_boundary'))
  }
  assert.deepEqual(hook('Stop', {}), [])
})

test('Stop gives cancellation and explicit failure priority over background work', () => {
  const stop = (terminationReason, error) => hook('Stop', { terminationReason, error, fullyIdle: false })[0]
  assert.equal(stop('USER_CANCELED', 'PRIVATE').type, 'turn.interrupted')
  const failed = stop('ERROR', 'Model quota exhausted. PRIVATE')
  assert.equal(failed.type, 'error.occurred')
  assert.equal(failed.payload.kind, 'quota_exhausted')
  assert.equal(failed.payload.fatal, false)
  assert.equal(stop('ERROR', 'HTTP 429 rate limit PRIVATE').payload.kind, 'api_error')
  const limit = stop('MAX_TOKEN_BUDGET_EXCEEDED', 'Turn failed. PRIVATE')
  assert.equal(limit.payload.kind, 'runtime_error')
  assert.equal(limit.payload.error_code, 'MAX_TOKEN_BUDGET_EXCEEDED')
})

test('The status line reports visible approval and then current activity without clearing named blockers', () => {
  const sample = {
    conversation_id: 'a-b', session_id: 'a-b', agent_state: 'tool_use', cwd: '/work',
    workspace: { project_dir: '/project' }, model: { id: 'model' }, version: '1.5.25',
    conversation_title: 'Build', email: 'PRIVATE', cost: 'PRIVATE', quota: 'PRIVATE',
    subagents: [{ name: 'PRIVATE', status: 'running' }], task_count: 9, pending_input_count: 1,
  }
  const status = data => frames(agy.statusLine(data), 'poller')
  const [hint] = status({ ...sample, tool_confirmation_pending: true })
  assert.equal(hint.instance_id, 'agy:a-b')
  assert.equal(hint.type, 'state.snapshot')
  assert.equal(hint.payload.primary_state, 'waiting_input')
  assert.equal(hint.payload.reason, 'permission_approval')
  assert.equal(hint.payload.confidence, 'inferred')
  assert.ok(hint.payload.blind_spots.includes('subagent_topology'))
  assert.ok(!('pending_blockers' in hint.payload))
  const [work] = status(sample)
  assert.equal(work.payload.primary_state, 'working')
  assert.ok(!('pending_blockers' in work.payload))
  assert.ok(!('background_task_count' in work.payload))
  assert.deepEqual(work.payload.metadata, {
    cwd: '/work', workspace_root: '/project', title: 'Build', model: 'model', harness_version: '1.5.25',
  })
  assert.equal(status({ session_id: 'a-b', agent_state: 'idle' })[0].payload.primary_state, 'idle')
  assert.equal(status({ ...sample, agent_state: 'working' })[0].payload.primary_state, 'working')
  for (const agent_state of ['reviewing', 'authenticating', 'initializing', 'error', 'toString']) {
    assert.deepEqual(status({ ...sample, agent_state }), [])
  }
  assert.deepEqual(status({ ...sample, conversation_id: '' }), [])
  assert.deepEqual(status(null), [])
})

function mirror(options) {
  const observer = createAcpObserver(options)
  const observe = input => frames(observer.observe({ jsonrpc: '2.0', ...input }), 'acp')
  return {
    request: (id, method, params) => observe({ id, method, params }),
    result: (id, result) => observe({ id, result }),
    update: (sessionId, update) => observe({ method: 'session/update', params: { sessionId, update } }),
    snapshots: () => frames(observer.snapshots(), 'acp'),
    observe,
  }
}

test('An ACP prompt is observed once, paired by typed ID and cached with its original update time', () => {
  const acp = mirror()
  const start = acp.request(0, 'session/prompt', { sessionId: 'root', prompt: 'PRIVATE' })
  assert.equal(start[0].type, 'turn.started')
  assert.equal(start[0].instance_id, 'agy:root')
  assert.deepEqual(acp.request(0, 'session/prompt', { sessionId: 'root' }), [])
  assert.deepEqual(acp.result('0', { stopReason: 'end_turn' }), [])
  const [work] = acp.snapshots()
  assert.equal(work.type, 'state.snapshot')
  assert.equal(work.payload.primary_state, 'working')
  assert.equal(work.occurred_at, start[0].occurred_at)
  assert.equal(acp.result(0, { stopReason: 'end_turn' })[0].type, 'turn.ended')
  assert.equal(acp.snapshots()[0].payload.reason, 'turn_completed')
  assert.deepEqual(acp.result(0, { stopReason: 'end_turn' }), [])
})

test('ACP forwards model, tool and compaction progress without raw content, costs or false failures', () => {
  const acp = mirror()
  const update = (sessionUpdate, data) => acp.update('main', { sessionUpdate, ...data })
  assert.deepEqual(update('usage_update', { cost: 'PRIVATE' }), [])
  for (const chunk of ['agent_message_chunk', 'agent_thought_chunk']) {
    assert.equal(update(chunk, { content: { text: 'PRIVATE' } })[0].type, 'turn.activity')
  }
  const [tool] = update('tool_call_update', {
    name: 'read_file', status: 'failed', title: 'PRIVATE', rawInput: 'PRIVATE', rawOutput: 'PRIVATE',
  })
  assert.equal(tool.type, 'turn.activity')
  assert.deepEqual(tool.payload, { tool_name: 'read_file' })
  const compact = status => update('compaction_update', { compactionId: 'cmp', status, summary: ['PRIVATE'] })
  assert.equal(compact('in_progress')[0].type, 'compact.started')
  assert.equal(acp.snapshots()[0].payload.reason, 'compacting')
  assert.equal(compact('completed')[0].type, 'compact.ended')
  assert.equal(acp.snapshots()[0].payload.reason, 'running')
})

test('Only a prompt result confirms cancellation or failure, limits preserve a boundary blind spot', () => {
  const acp = mirror()
  const start = () => acp.request(1, 'session/prompt', { sessionId: 'a' })
  start()
  assert.deepEqual(acp.observe({ method: 'session/cancel', params: { sessionId: 'a' } }), [])
  assert.equal(acp.snapshots()[0].payload.primary_state, 'working')
  assert.equal(acp.result(1, { stopReason: 'cancelled' })[0].type, 'turn.interrupted')
  assert.equal(acp.snapshots()[0].payload.reason, 'user_interrupted')
  start()
  const [failure] = acp.observe({ id: 1, error: { code: -32000, message: 'Quota exceeded PRIVATE' } })
  assert.equal(failure.type, 'error.occurred')
  assert.deepEqual(failure.payload, { kind: 'quota_exhausted', fatal: false, error_code: '-32000' })
  assert.equal(acp.snapshots()[0].payload.primary_state, 'error')
  for (const stopReason of ['max_tokens', 'max_turn_requests', 'refusal']) {
    start()
    const [snapshot] = acp.result(1, { stopReason })
    assert.equal(snapshot.type, 'state.snapshot')
    assert.equal(snapshot.payload.confidence, 'inferred')
    assert.ok(snapshot.payload.blind_spots.includes('turn_boundary'))
  }
})

function permission(acp, id, sessionId = 'main') {
  return acp.request(id, 'session/request_permission', {
    sessionId, toolCall: { toolCallId: 'tc', name: 'edit_file', rawInput: 'PRIVATE' },
    options: [
      { optionId: 'a', kind: 'reject_always', name: 'PRIVATE' },
      { optionId: 'b', kind: 'allow_once', name: 'PRIVATE' },
    ],
  })
}

test('Independent ACP directions and typed IDs keep parallel approvals paired across reconnects', () => {
  const acp = mirror()
  acp.request(1, 'session/prompt', { sessionId: 'main' })
  const [first] = permission(acp, 1)
  const [second] = permission(acp, '1')
  assert.equal(first.type, 'hitl.requested')
  assert.equal(first.payload.kind, 'permission_approval')
  assert.equal(first.payload.tool_name, 'edit_file')
  assert.ok(first.payload.blocker_id)
  assert.notEqual(first.payload.blocker_id, second.payload.blocker_id)
  assert.deepEqual(permission(acp, 1), [])
  acp.update('main', { sessionUpdate: 'tool_call_update', status: 'completed' })
  const [waiting] = acp.snapshots()
  assert.equal(waiting.payload.primary_state, 'waiting_input')
  assert.deepEqual(waiting.payload.pending_blockers.map(b => b.blocker_id),
    [first.payload.blocker_id, second.payload.blocker_id])
  const select = (id, optionId) => acp.result(id, { outcome: { outcome: 'selected', optionId } })[0]
  const rejected = select('1', 'a')
  assert.equal(rejected.type, 'hitl.resolved')
  assert.equal(rejected.payload.blocker_id, second.payload.blocker_id)
  assert.equal(rejected.payload.resolution, 'denied')
  assert.equal(acp.snapshots()[0].payload.pending_blockers.length, 1)
  assert.equal(select(1, 'b').payload.resolution, 'approved')
  assert.deepEqual(acp.snapshots()[0].payload.pending_blockers, [])
  assert.equal(acp.result(1, { stopReason: 'end_turn' })[0].type, 'turn.ended')
  assert.notEqual(permission(mirror(), 1)[0].payload.blocker_id, first.payload.blocker_id)
})

test('A URL acceptance stays pending through form answers until its matching elicitation completes', () => {
  const acp = mirror()
  const ask = (id, params) => acp.request(id, 'elicitation/create', {
    sessionId: 'client', message: 'PRIVATE', ...params,
  })
  const [url] = ask(5, { mode: 'url', elicitationId: 'e1', url: 'https://PRIVATE' })
  assert.equal(url.payload.kind, 'auth_or_trust')
  assert.deepEqual(acp.result(5, { action: 'accept' }), [])
  const [form] = ask(5, { mode: 'form', requestedSchema: { title: 'PRIVATE' } })
  assert.equal(form.payload.kind, 'user_question')
  assert.notEqual(form.payload.blocker_id, url.payload.blocker_id)
  assert.equal(acp.result(5, { action: 'accept', content: 'PRIVATE' })[0].payload.resolution, 'answered')
  const complete = elicitationId => acp.observe({ method: 'elicitation/complete', params: { elicitationId } })
  assert.deepEqual(complete('other'), [])
  assert.equal(acp.snapshots()[0].payload.reason, 'auth_or_trust')
  assert.equal(complete('e1')[0].payload.blocker_id, url.payload.blocker_id)
  assert.deepEqual(complete('e1'), [])
  for (const [action, resolution] of [['cancel', 'dismissed'], ['decline', 'denied']]) {
    ask(6, { mode: 'form' })
    assert.equal(acp.result(6, { action })[0].payload.resolution, resolution)
  }
})

test('ACP subagent state belongs to the child and partial updates preserve direct ancestry and blockers', () => {
  const acp = mirror()
  const child = state => acp.update('parent', { sessionUpdate: 'subagent_update', sessionId: 'child', state })
  const [running] = child({ state: 'running' })
  assert.equal(running.type, 'state.snapshot')
  assert.equal(running.instance_id, 'agy:child')
  assert.equal(running.payload.primary_state, 'working')
  assert.deepEqual(running.payload.topology, {
    parent_instance_id: 'agy:parent', link_confidence: 'explicit', participation: 'participant',
  })
  const [action] = child({ state: 'requires_action' })
  assert.equal(action.payload.reason, 'unknown')
  assert.ok(!('pending_blockers' in action.payload))
  const [approval] = permission(acp, 8, 'child')
  assert.equal(approval.instance_id, 'agy:child')
  assert.deepEqual(child(undefined), [])
  assert.deepEqual(child({ state: 'unknown' }), [])
  const [pending] = acp.snapshots()
  assert.equal(pending.payload.reason, 'permission_approval')
  assert.equal(pending.payload.topology.parent_instance_id, 'agy:parent')
  assert.equal(acp.result(8, { outcome: { outcome: 'cancelled' } })[0].payload.resolution, 'dismissed')
  assert.equal(child({ state: 'idle', stopReason: 'cancelled' })[0].payload.reason, 'user_interrupted')
  const [failed] = child({ state: 'idle', stopReason: 'error', error: { message: 'quota exhausted PRIVATE' } })
  assert.equal(failed.payload.reason, 'quota_exhausted')
  assert.equal(child({ state: 'idle' })[0].payload.primary_state, 'idle')
  assert.equal(child({ state: 'idle', stopReason: 'end_turn' })[0].payload.primary_state, 'finished')
  child({ state: 'unknown' })
  assert.deepEqual(acp.snapshots(), [])
})

test('A late child announcement adds a link to existing activity without inventing a work state', () => {
  const acp = mirror()
  acp.update('sub', { sessionUpdate: 'agent_message_chunk' })
  const [link] = acp.update('owner', {
    sessionUpdate: 'subagent_update', sessionId: 'sub', title: 'PRIVATE', description: 'PRIVATE',
  })
  assert.equal(link.type, 'topology.linked')
  assert.equal(link.instance_id, 'agy:sub')
  assert.equal(link.payload.parent_instance_id, 'agy:owner')
  const [snapshot] = acp.snapshots()
  assert.equal(snapshot.payload.topology.parent_instance_id, 'agy:owner')
  assert.equal(snapshot.payload.primary_state, 'working')
})

test('New, resume, fork and close only change the session on a successful ACP result', () => {
  const acp = mirror()
  assert.deepEqual(acp.request(1, 'session/new', { cwd: '/PRIVATE' }), [])
  const [created] = acp.result(1, { sessionId: 's1', configOptions: ['PRIVATE'] })
  assert.equal(created.type, 'instance.started')
  assert.equal(created.instance_id, 'agy:s1')
  acp.request(2, 'session/fork', { sessionId: 's1' })
  const [forked] = acp.result(2, { sessionId: 's2' })
  assert.equal(forked.instance_id, 'agy:s2')
  assert.deepEqual(forked.payload.topology, { forked_from: 'agy:s1' })
  assert.deepEqual(acp.request(3, 'session/close', { sessionId: 's1' }), [])
  assert.deepEqual(acp.observe({ id: 3, error: { code: -32000 } }), [])
  assert.equal(acp.snapshots().length, 2)
  acp.request(4, 'session/close', { sessionId: 's1' })
  const [closed] = acp.result(4, {})
  assert.equal(closed.type, 'instance.ended')
  assert.equal(closed.payload.reason, 'exited')
  assert.deepEqual(acp.snapshots().map(f => f.instance_id), ['agy:s2'])
  acp.request(5, 'session/resume', { sessionId: 's1' })
  assert.equal(acp.result(5, {})[0].instance_id, 'agy:s1')
})

test('Loading an existing session ignores replayed activity and keeps live requests', () => {
  const acp = mirror()
  acp.request(9, 'session/load', { sessionId: 'main' })
  assert.deepEqual(acp.update('main', { sessionUpdate: 'agent_message_chunk', content: 'PRIVATE' }), [])
  assert.deepEqual(acp.update('main', { sessionUpdate: 'tool_call', status: 'failed' }), [])
  assert.deepEqual(acp.snapshots(), [])
  const [approval] = permission(acp, 2)
  const [loaded] = acp.result(9, {})
  assert.equal(loaded.type, 'state.snapshot')
  assert.equal(loaded.payload.primary_state, 'waiting_input')
  assert.equal(loaded.payload.pending_blockers[0].blocker_id, approval.payload.blocker_id)
  assert.equal(acp.update('main', { sessionUpdate: 'agent_message_chunk' })[0].type, 'turn.activity')
})

test('A terminal result retires only its own requests, and late replies cannot reopen a closed session', () => {
  const acp = mirror()
  acp.request(10, 'session/prompt', { sessionId: 'main' })
  permission(acp, 11)
  permission(acp, 12, 'other')
  acp.result(10, { stopReason: 'cancelled' })
  const cancelled = acp.snapshots().find(f => f.instance_id === 'agy:main')
  assert.equal(cancelled.payload.primary_state, 'idle')
  assert.deepEqual(cancelled.payload.pending_blockers, [])
  assert.deepEqual(acp.result(11, { outcome: { outcome: 'cancelled' } }), [])
  acp.request(13, 'session/prompt', { sessionId: 'other' })
  acp.request(14, 'session/close', { sessionId: 'other' })
  acp.result(14, {})
  assert.deepEqual(acp.result(13, { stopReason: 'end_turn' }), [])
  assert.deepEqual(acp.result(12, { outcome: { outcome: 'cancelled' } }), [])
  assert.deepEqual(acp.snapshots().map(f => f.instance_id), ['agy:main'])
})

test('Host-local IDs can be scoped and partial mirrors leave blocker replacement to a complete source', () => {
  const acp = mirror({ scope: 'editor', complete: false })
  const [hint] = permission(acp, 'A', 'child')
  assert.equal(hint.instance_id, 'agy:acp:editor:child')
  acp.update('parent', { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'unknown' } })
  const [snapshot] = acp.snapshots()
  assert.equal(snapshot.payload.primary_state, 'waiting_input')
  assert.equal(snapshot.payload.topology.parent_instance_id, 'agy:acp:editor:parent')
  assert.ok(!('pending_blockers' in snapshot.payload))
  assert.ok(snapshot.payload.blind_spots.includes('approval_state'))
  assert.ok(snapshot.payload.blind_spots.includes('user_question'))
  assert.deepEqual(acp.request({}, 'session/prompt', { sessionId: 'child' }), [])
  assert.deepEqual(acp.request(2, 'session/prompt', { sessionId: '' }), [])
  assert.deepEqual(acp.update({}, { sessionUpdate: 'agent_message_chunk' }), [])
  assert.deepEqual(acp.observe({ method: 'elicitation/complete' }), [])
})

test('A JSON-RPC error resolves the matching client request only when its direction is unambiguous', () => {
  const acp = mirror()
  const failed = id => acp.observe({ id, error: { code: -32602, message: 'PRIVATE' } })
  const [permissionRequest] = permission(acp, 1)
  const [resolution] = failed(1)
  assert.equal(resolution.type, 'hitl.resolved')
  assert.equal(resolution.payload.blocker_id, permissionRequest.payload.blocker_id)
  assert.equal(resolution.payload.resolution, 'unknown')
  acp.request(2, 'session/prompt', { sessionId: 'root' })
  permission(acp, 2, 'child')
  assert.deepEqual(failed(2), [])
  assert.equal(acp.result(2, { stopReason: 'cancelled' })[0].instance_id, 'agy:root')
  assert.equal(failed(2)[0].instance_id, 'agy:child')
})

test('Only a confirmed running swarm_wait parks the member, even when ACP splits the tool update', () => {
  const acp = mirror()
  const tool = (sessionUpdate, status, name) => acp.update('worker', { sessionUpdate, toolCallId: 'w', status, name })
  assert.equal(tool('tool_call', 'pending', 'swarm_wait')[0].type, 'turn.activity')
  const [parked] = tool('tool_call_update', 'in_progress')
  assert.equal(parked.type, 'idle.entered')
  assert.equal(parked.payload.reason, 'waiting_peer')
  assert.equal(acp.snapshots()[0].payload.reason, 'waiting_peer')
  assert.equal(tool('tool_call_update', 'completed')[0].type, 'turn.activity')
  assert.equal(tool('tool_call', 'in_progress', 'swarm')[0].type, 'turn.activity')
  assert.equal(hook('PreToolUse', { toolCall: { name: 'swarm', args: { action: 'kill' } } })[0].type, 'turn.activity')
})

test('A lost child state retains confirmed requests only, leaving other sources to reestablish activity', () => {
  const acp = mirror()
  const update = state => acp.update('main', { sessionUpdate: 'subagent_update', sessionId: 'child', state })
  update({ state: 'requires_action' })
  update({ state: 'unknown' })
  assert.deepEqual(acp.snapshots(), [])
  update({ state: 'running' })
  update(null)
  assert.deepEqual(acp.snapshots(), [])
})

test('ACP advertises missing capabilities and liveness gaps even on a reconnect', () => {
  const acp = mirror()
  acp.request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
  acp.request(2, 'session/new', {})
  const [session] = acp.result(2, { sessionId: 'main' })
  const [snapshot] = acp.snapshots()
  for (const gap of ['user_question', 'subagent_topology', 'background_tasks', 'process_liveness', 'transient_retry']) {
    assert.ok(session.payload.blind_spots.includes(gap))
    assert.ok(snapshot.payload.blind_spots.includes(gap))
  }
})
