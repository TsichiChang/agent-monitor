import assert from 'node:assert/strict'
import test from 'node:test'
import * as codex from '../src/adapters/codex.js'
import { createDaemonObserver } from '../src/adapters/codex/daemon.js'
import { encodeFrame } from '../src/wire.js'
import { readFrame } from '../src/schema.js'

function frames(messages, source_kind = 'hook') {
  return messages.map((message, i) => {
    const line = encodeFrame({
      protocol_version: '1.0', adapter_id: 'codex-' + source_kind, harness: 'codex',
      source_kind, occurred_at: '2026-12-12T01:00:00.000Z', event_id: String(i), ...message
    })
    assert.ok(line, JSON.stringify(message))
    const parsed = JSON.parse(line)
    assert.ok(readFrame(parsed).frame)
    assert.deepEqual(Object.keys(parsed.payload).sort(), Object.keys(message.payload).sort(),
      'Only v1 payload fields should enter the encoder')
    return parsed
  })
}

function hook(hook_event_name, fields = {}) {
  return frames(codex.hook({ session_id: 'root', hook_event_name, ...fields }))
}

test('Codex Hook tracks a root session, submits a turn and leaves automatic approvals alone', () => {
  const [start] = hook('SessionStart', { source: 'startup', cwd: '/repo', model: 'gpt', preview: 'private' })
  assert.equal(start.type, 'instance.started')
  assert.equal(start.instance_id, 'codex:root')
  assert.deepEqual(start.payload.metadata, { cwd: '/repo', model: 'gpt' })
  for (const blind of ['approval_state', 'user_question', 'transient_retry', 'background_tasks', 'process_liveness']) {
    assert.ok(start.payload.blind_spots.includes(blind))
  }
  const [submit] = hook('UserPromptSubmit', { turn_id: 't1', prompt: 'private' })
  assert.equal(submit.type, 'turn.started')
  assert.deepEqual(submit.payload, { turn_id: 't1' })
  assert.deepEqual(hook('PermissionRequest', { tool_input: { text: 'private' } }), [])
  assert.deepEqual(hook('SessionStart', { source: 'compact' }), [])
  const [end] = hook('SessionEnd', { reason: 'other' })
  assert.equal(end.type, 'instance.ended')
  assert.deepEqual(end.payload, { reason: 'exited' })
})

test('Subagent hooks use the child thread ID and only hint at the shared root', () => {
  const input = { agent_id: 'nested', agent_type: 'review', turn_id: 't2' }
  const [registered, started] = hook('SubagentStart', input)
  assert.equal(registered.instance_id, 'codex:nested')
  assert.deepEqual(registered.payload.topology, {
    session_hint: 'codex:root', participation: 'participant', role: 'review'
  })
  assert.ok(registered.payload.blind_spots.includes('subagent_topology'))
  assert.equal(started.type, 'turn.started')
  assert.equal(started.instance_id, 'codex:nested')
  assert.deepEqual(started.payload, { turn_id: 't2' })
  const [done] = hook('SubagentStop', { ...input, last_assistant_message: 'Done' })
  assert.equal(done.type, 'turn.ended')
  assert.equal(done.instance_id, 'codex:nested')
  assert.deepEqual(done.payload, { turn_id: 't2', last_assistant_excerpt: 'Done' })
  const [linked] = hook('SubagentStart', { ...input, parent_thread_id: 'middle' })
  assert.equal(linked.payload.topology.parent_instance_id, 'codex:middle')
  assert.equal(linked.payload.topology.link_confidence, 'explicit')
  assert.deepEqual(hook('SubagentStop'), [])
  assert.deepEqual(hook('UserPromptSubmit', { agent_type: 'worker' }), [])
  assert.equal(hook('UserPromptSubmit', { thread_id: 'specific' })[0].instance_id, 'codex:specific')
})

test('Tool and sampling hooks disclose progress only, including failed and cancelled attempts', () => {
  for (const event of ['PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PostToolUse']) {
    const [message] = hook(event, {
      agent_id: 'child', turn_id: 't1', tool_name: 'Bash', tool_input: 'private',
      tool_response: 'private', status: 'failed', error: 'private', token_usage: { total: 888 }
    })
    assert.equal(message.type, 'turn.activity')
    assert.equal(message.instance_id, 'codex:child')
    assert.deepEqual(message.payload, event.endsWith('ToolUse')
      ? { turn_id: 't1', tool_name: 'Bash' } : { turn_id: 't1' })
  }
  assert.equal(hook('PostModelRequest', { status: 'cancelled' })[0].type, 'turn.activity')
  assert.equal(hook('PreCompact')[0].type, 'compact.started')
  assert.equal(hook('PostCompact')[0].type, 'compact.ended')
  assert.equal(hook('Interrupt')[0].type, 'turn.interrupted')
  assert.deepEqual(hook('PostModelRequest', { source: { subagent: { other: 'guardian' } } }), [])
  assert.deepEqual(hook('PreModelRequest', { source: { subAgent: 'compact' } }), [])
  assert.deepEqual(hook('PostToolUse', { review_only: true }), [])
  assert.deepEqual(hook('SessionEnd', { agent_id: 'child' }), [])
})

test('Stop and legacy completion expose only the redacted final excerpt when the turn settles', () => {
  const last = '开'.repeat(1600) + ' Bearer private 结束'
  const [stop] = hook('Stop', { turn_id: 't1', stop_hook_active: true, last_assistant_message: last })
  assert.equal(stop.type, 'turn.ended')
  assert.equal(stop.truncated, true)
  assert.ok(Buffer.byteLength(stop.payload.last_assistant_excerpt) <= 4096)
  assert.match(stop.payload.last_assistant_excerpt, /^开+ Bearer \[REDACTED\] 结束$/)
  assert.deepEqual(hook('Stop', { decision: 'block' }), [])
  const [legacy] = frames(codex.hook({
    type: 'agent-turn-complete', 'thread-id': 'old', 'turn-id': 't3',
    'last-assistant-message': 'done', 'input-messages': ['private']
  }))
  assert.equal(legacy.instance_id, 'codex:old')
  assert.equal(legacy.type, 'turn.ended')
  assert.deepEqual(legacy.payload, { turn_id: 't3', last_assistant_excerpt: 'done' })
  for (const input of [null, 5, {}, { session_id: {} }, { session_id: '无'.repeat(100) }]) {
    assert.deepEqual(codex.hook({ hook_event_name: 'Stop', ...input }), [])
  }
})

function mirror() {
  assert.equal(codex.mirrorSourceKind, 'daemon')
  assert.equal(typeof codex.createMirror, 'function')
  const observer = createDaemonObserver()
  const observe = input => frames(observer.observe(input), 'daemon')
  return {
    observe,
    rpc: (method, params, id) => observe({ method, params, id }),
    status: (threadId, type, ...activeFlags) =>
      observe({ method: 'thread/status/changed', params: { threadId, status: { type, activeFlags } } }),
    snapshots: () => frames(observer.snapshots(), 'daemon')
  }
}

test('A mirrored Thread identifies its parent, filters maintenance and survives reconnect until close', () => {
  const { rpc, status, snapshots } = mirror()
  const thread = {
    id: 'child', sessionId: 'root', status: { type: 'idle' }, cwd: '/repo', preview: 'private',
    updatedAt: 1700000000, source: { subAgent: { thread_spawn: { parent_thread_id: 'middle' } } },
    agentRole: 'guardian'
  }
  const [start] = rpc('thread/started', { thread })
  assert.equal(start.type, 'instance.started')
  assert.equal(start.instance_id, 'codex:child')
  assert.equal(start.payload.topology.parent_instance_id, 'codex:middle')
  assert.equal(start.payload.topology.link_confidence, 'explicit')
  assert.equal(start.payload.topology.role, 'guardian')
  assert.deepEqual(start.payload.metadata, { cwd: '/repo' })
  assert.deepEqual(rpc('thread/started', { thread: {
    id: 'internal', source: { subAgent: { other: 'guardian' } }
  } }), [])
  assert.deepEqual(status('internal', 'active'), [])
  const [live] = status('child', 'active')
  assert.equal(live.type, 'state.snapshot')
  assert.equal(live.payload.primary_state, 'working')
  assert.equal(live.payload.lifecycle, 'alive')
  assert.equal(live.payload.reason, undefined)
  assert.deepEqual(snapshots(), [live])
  assert.equal(rpc('thread/closed', { threadId: 'child' })[0].payload.reason, 'exited')
  assert.deepEqual(snapshots(), [])
  assert.deepEqual(status('child', 'notLoaded'), [])
  const [reopened] = rpc('thread/started', { thread })
  assert.equal(reopened.instance_id, start.instance_id)
})

test('Optional user input corrects an inferred wait and stays optional across repeated flags', () => {
  const { status, rpc, snapshots } = mirror()
  const [inferred] = status('root', 'active', 'waitingOnUserInput')
  assert.equal(inferred.payload.primary_state, 'waiting_input')
  assert.equal(inferred.payload.reason, 'user_question')
  assert.equal(inferred.payload.confidence, 'inferred')
  assert.ok(inferred.payload.blind_spots.includes('user_question'))
  assert.equal(inferred.payload.pending_blockers, undefined)
  const [known] = rpc('item/tool/requestUserInput', {
    threadId: 'root', isBlocking: false, questions: [{ question: 'private' }]
  }, 4)
  for (const current of [known, ...status('root', 'active', 'waitingOnUserInput'), ...snapshots()]) {
    assert.equal(current.payload.primary_state, 'working')
    assert.equal(current.payload.confidence, 'authoritative')
    assert.deepEqual(current.payload.pending_blockers, [])
  }
  const [both] = status('root', 'active', 'waitingOnUserInput', 'waitingOnApproval')
  assert.equal(both.payload.primary_state, 'waiting_input')
  assert.equal(both.payload.reason, 'unknown')
  assert.equal(both.payload.pending_blockers, undefined)
  assert.deepEqual(rpc('serverRequest/resolved', { threadId: 'root', requestId: 4 }), [])
  assert.equal(status('root', 'active', 'waitingOnUserInput')[0].payload.confidence, 'inferred')
  assert.deepEqual(status('root', 'active')[0].payload.pending_blockers, [])
})

test('Resolving one approval preserves concurrent typed IDs and adjacent threads on reconnect', () => {
  const { rpc, snapshots, status } = mirror()
  const request = 'item/commandExecution/requestApproval'
  const params = { threadId: 'child', command: 'private', turnId: 't1' }
  const [first] = rpc(request, params, 7)
  const [second] = rpc('item/fileChange/requestApproval', params, '7')
  const [parent] = rpc('item/permissions/requestApproval', { threadId: 'parent' }, 7)
  const [otherDaemon] = mirror().rpc(request, params, 7)
  assert.equal(first.type, 'hitl.requested')
  assert.equal(first.payload.kind, 'permission_approval')
  assert.equal(first.instance_id, 'codex:child')
  const ids = [first, second, parent, otherDaemon].map(m => m.payload.blocker_id)
  assert.equal(new Set(ids).size, 4)
  assert.ok(ids.every(id => id && Buffer.byteLength(id) <= 128))
  assert.deepEqual(rpc(request, params, 7), [])
  assert.deepEqual(rpc('serverRequest/resolved', { threadId: 'other', requestId: 7 }), [])
  const [part] = status('child', 'active', 'waitingOnApproval', 'waitingOnUserInput')
  assert.equal(part.payload.reason, 'permission_approval')
  assert.equal(part.payload.pending_blockers, undefined)
  const [resolved] = rpc('serverRequest/resolved', { threadId: 'child', requestId: 7 })
  assert.equal(resolved.type, 'hitl.resolved')
  assert.deepEqual(resolved.payload, { blocker_id: ids[0], resolution: 'unknown' })
  status('child', 'active', 'waitingOnApproval')
  const [child, root] = snapshots()
  assert.equal(child.payload.primary_state, 'waiting_input')
  assert.deepEqual(child.payload.pending_blockers, [second.payload])
  assert.deepEqual(root.payload.pending_blockers, [parent.payload])
  const [last] = rpc('serverRequest/resolved', { threadId: 'child', requestId: '7' })
  assert.equal(last.payload.blocker_id, ids[1])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  assert.deepEqual(rpc('serverRequest/resolved', { threadId: 'child', requestId: '7' }), [])
})

test('Blocking questions and MCP requests retain their purpose without leaking content or request IDs', () => {
  const { rpc, snapshots } = mirror()
  const params = { threadId: 'x', turnId: 't1', questions: ['private'], url: 'private', message: 'private' }
  const [ask] = rpc('item/tool/requestUserInput', { ...params, isBlocking: true }, 'private')
  assert.equal(ask.payload.kind, 'user_question')
  assert.deepEqual(rpc('item/tool/requestUserInput', { ...params, isBlocking: false }, 1), [])
  assert.deepEqual(rpc('item/tool/requestUserInput', params, 2), [])
  const mcp = 'mcpServer/elicitation/request'
  const [auth] = rpc(mcp, { ...params, mode: 'url' }, 3)
  const [form] = rpc(mcp, { ...params, mode: 'form' }, 4)
  const [approval] = rpc(mcp, { ...params, mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call' } }, 5)
  assert.deepEqual([auth, form, approval].map(m => m.payload.kind),
    ['auth_or_trust', 'user_question', 'permission_approval'])
  const anonymous = { ...params, itemId: 'a', isBlocking: true }
  const [missing] = rpc('item/tool/requestUserInput', anonymous)
  assert.ok(missing.payload.blocker_id)
  assert.deepEqual(rpc('item/tool/requestUserInput', anonymous), [])
  const [other] = rpc('item/tool/requestUserInput', { ...anonymous, itemId: 'b' })
  assert.notEqual(missing.payload.blocker_id, other.payload.blocker_id)
  const [state] = snapshots()
  assert.equal(state.payload.pending_blockers.length, 6)
  assert.doesNotMatch(JSON.stringify(state), /private/)
})

test('A mirrored turn closes once with its final answer and idle keeps the last known outcome', () => {
  const { rpc, snapshots, status } = mirror()
  const start = { threadId: 'r', turn: { id: 'a', status: 'inProgress', startedAt: 1700000000 } }
  const [running] = rpc('turn/started', start)
  assert.equal(running.type, 'turn.started')
  assert.equal(running.payload.turn_id, 'a')
  assert.deepEqual(rpc('turn/started', start), [])
  const item = (type, fields) => rpc('item/completed', {
    threadId: 'r', turnId: 'a', item: { type, ...fields }
  })
  const [tool] = item('commandExecution', { command: 'private', aggregatedOutput: 'private' })
  assert.equal(tool.type, 'turn.activity')
  assert.deepEqual(tool.payload, { turn_id: 'a', tool_name: 'commandExecution' })
  assert.deepEqual(rpc('item/agentMessage/delta', { threadId: 'r', delta: 'private' }), [])
  item('agentMessage', { phase: 'commentary', text: 'private' })
  item('agentMessage', { phase: 'final_answer', text: 'All done' })
  const done = { threadId: 'r', turn: { id: 'a', status: 'completed', items: [] } }
  const [result] = rpc('turn/completed', done)
  assert.equal(result.type, 'turn.ended')
  assert.deepEqual(result.payload, { turn_id: 'a', last_assistant_excerpt: 'All done' })
  assert.deepEqual(rpc('turn/completed', done), [])
  assert.deepEqual(status('r', 'idle'), [])
  const [cached] = snapshots()
  assert.equal(cached.payload.primary_state, 'finished')
  assert.equal(cached.payload.reason, 'turn_completed')
  assert.doesNotMatch(JSON.stringify(cached), /private|All done/)
  rpc('turn/started', { threadId: 'r', turn: { id: 'b' } })
  assert.deepEqual(rpc('turn/completed', done), [])
  const [interrupt] = rpc('turn/completed', { threadId: 'r', turn: { id: 'b', status: 'interrupted' } })
  assert.equal(interrupt.type, 'turn.interrupted')
  assert.deepEqual(interrupt.payload, { turn_id: 'b' })
  assert.equal(snapshots()[0].payload.reason, 'user_interrupted')
})

test('Retries end on same-turn progress, and terminal turn errors remain recoverable', () => {
  const { rpc, status, snapshots } = mirror()
  const request = { threadId: 'x', turnId: 't1' }
  rpc('turn/started', { threadId: 'x', turn: { id: 't1' } })
  const error = { codexErrorInfo: 'rateLimitExceeded', message: 'private' }
  const [retry] = rpc('error', { ...request, error, willRetry: true })
  assert.equal(retry.type, 'retry.started')
  assert.deepEqual(retry.payload, { error_code: 'rateLimitExceeded' })
  assert.equal(snapshots()[0].payload.reason, 'retrying')
  const [progress, item] = rpc('item/started', { ...request, item: { type: 'reasoning' } })
  assert.equal(progress.type, 'retry.ended')
  assert.equal(item.type, 'turn.activity')
  const [failure] = rpc('turn/completed', { threadId: 'x', turn: {
    id: 't1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'private' }
  } })
  assert.equal(failure.type, 'error.occurred')
  assert.equal(failure.payload.kind, 'quota_exhausted')
  assert.equal(failure.payload.fatal, false)
  assert.deepEqual(status('x', 'idle'), [])
  assert.equal(snapshots()[0].payload.reason, 'quota_exhausted')
  rpc('turn/started', { threadId: 'x', turn: { id: 't2' } })
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  const [failed] = rpc('error', {
    threadId: 'x', turnId: 't2', error: { codexErrorInfo: { httpConnectionFailed: {} } }, willRetry: false
  })
  assert.equal(failed.payload.kind, 'api_error')
  assert.equal(snapshots()[0].payload.lifecycle, 'alive')
  assert.equal(status('other', 'systemError')[0].payload.primary_state, 'error')
})

test('V2 spawn links the child once and keeps its pending approval attached after the parent finishes', () => {
  const { rpc, status, snapshots } = mirror()
  const item = { type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }
  const params = { threadId: 'root', turnId: 't', item }
  rpc('turn/started', { threadId: 'root', turn: { id: 't' } })
  const start = rpc('item/started', params)
  status('child', 'active')
  const end = rpc('item/completed', params)
  const links = [...start, ...end].filter(m => m.type === 'topology.linked')
  assert.equal(links.length, 1)
  assert.equal(links[0].instance_id, 'codex:child')
  assert.deepEqual(links[0].payload, { parent_instance_id: 'codex:root', link_confidence: 'explicit' })

  rpc('turn/completed', { threadId: 'root', turn: { id: 't', status: 'completed' } })
  rpc('item/permissions/requestApproval', { threadId: 'child' }, 4)
  const [root, child] = snapshots()
  assert.equal(root.payload.primary_state, 'finished')
  assert.equal(child.payload.primary_state, 'waiting_input')
  assert.equal(child.payload.topology.parent_instance_id, 'codex:root')
  assert.equal(child.payload.pending_blockers.length, 1)
})

test('V2 activity and legacy spawn share one link and leave the child lifecycle to its own thread', () => {
  const { rpc, status, snapshots } = mirror()
  status('child', 'active')
  const item = { type: 'subAgentActivity', agentThreadId: 'child' }
  const activity = (threadId, kind) => rpc('item/completed', { threadId, item: { ...item, kind } })
  activity('peer', 'interacted')
  assert.equal(snapshots()[0].payload.topology, undefined)
  const events = [
    ...activity('parent', 'started'),
    ...rpc('item/completed', { threadId: 'parent', item: {
      type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child'],
    } }),
    ...activity('peer', 'interrupted'),
    ...activity('parent', 'completed'),
  ]
  assert.equal(events.filter(m => m.type === 'topology.linked').length, 1)
  const [child] = snapshots()
  assert.equal(child.payload.topology.parent_instance_id, 'codex:parent')
  assert.equal(child.payload.primary_state, 'working')
  assert.equal(child.payload.lifecycle, 'alive')
})

test('Compaction and synchronous waits close, and only a successful spawn links the child', () => {
  const { rpc, snapshots, status } = mirror()
  status('child', 'active')
  const item = (stage, fields) => rpc('item/' + stage, {
    threadId: 'root', turnId: 't', item: { type: 'collabAgentToolCall', receiverThreadIds: ['child'], ...fields }
  })
  assert.equal(item('started', { type: 'contextCompaction' })[0].type, 'compact.started')
  assert.equal(item('completed', { type: 'contextCompaction' })[0].type, 'compact.ended')
  assert.equal(rpc('thread/compacted', { threadId: 'root', turnId: 't' })[0].type, 'compact.ended')
  const [wait] = item('started', { tool: 'wait' })
  assert.equal(wait.type, 'subagent_wait.started')
  assert.deepEqual(wait.payload.child_instance_ids, ['codex:child'])
  assert.equal(snapshots()[1].payload.reason, 'waiting_subagent')
  assert.equal(item('completed', { tool: 'wait', status: 'completed' })[0].type, 'subagent_wait.ended')
  assert.equal(item('completed', { tool: 'sendMessage', status: 'completed' }).length, 1)
  assert.equal(item('completed', { tool: 'spawnAgent', status: 'failed' }).length, 1)
  assert.equal(snapshots()[0].payload.topology, undefined)
  const [activity, link] = item('completed', {
    tool: 'spawnAgent', status: 'completed', senderThreadId: 'root', prompt: 'private'
  })
  assert.equal(activity.type, 'turn.activity')
  assert.equal(link.type, 'topology.linked')
  assert.equal(link.instance_id, 'codex:child')
  assert.equal(link.payload.parent_instance_id, 'codex:root')
  assert.equal(link.payload.link_confidence, 'explicit')
  assert.equal(snapshots()[0].payload.topology.parent_instance_id, 'codex:root')
  rpc('item/permissions/requestApproval', { threadId: 'child' }, 3)
  item('completed', { tool: 'wait', agentsStates: { child: { status: 'running' } } })
  assert.equal(snapshots()[0].payload.primary_state, 'waiting_input')
  const [, end] = item('completed', { tool: 'closeAgent', status: 'completed' })
  assert.equal(end.type, 'instance.ended')
  assert.equal(end.instance_id, 'codex:child')
  assert.equal(snapshots().length, 1)
})

test('Existing client reads hydrate resident threads and correlate the latest turn without replaying history', () => {
  const { rpc, observe, status, snapshots } = mirror()
  const thread = {
    id: 'fork', forkedFromId: 'root', sessionId: 'root', preview: 'private',
    updatedAt: 1700000000, status: { type: 'idle' }, turns: []
  }
  assert.deepEqual(observe({ id: 1, result: { thread: { ...thread, status: { type: 'notLoaded' } } } }), [])
  assert.deepEqual(snapshots(), [])
  const [cold] = observe({ id: 2, result: { thread } })
  assert.equal(cold.type, 'state.snapshot')
  assert.equal(cold.payload.primary_state, 'idle')
  assert.deepEqual(cold.payload.topology, { forked_from: 'codex:root' })
  assert.equal(cold.occurred_at, '2023-11-14T22:13:20.000Z')
  assert.ok(cold.payload.blind_spots.includes('turn_boundary'))
  assert.ok(cold.payload.blind_spots.includes('transient_retry'))
  const list = { threadId: 'fork', sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' }
  assert.deepEqual(rpc('thread/turns/list', list, 3), [])
  const result = { data: [{ id: 'turn', status: 'completed', completedAt: 1700000001 }] }
  assert.deepEqual(observe({ id: '3', result }), [])
  const [known] = observe({ id: 3, result })
  assert.equal(known.type, 'state.snapshot')
  assert.equal(known.payload.primary_state, 'finished')
  assert.equal(known.occurred_at, '2023-11-14T22:13:21.000Z')
  assert.deepEqual(status('fork', 'idle'), [])
  rpc('thread/turns/list', list, 4)
  rpc('turn/started', { threadId: 'fork', turn: { id: 'next' } })
  assert.deepEqual(observe({ id: 4, result }), [])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
  assert.deepEqual(status('fork', 'notLoaded'), [])
  assert.deepEqual(snapshots(), [])
  assert.deepEqual(rpc('thread/turns/list', list, 5), [])
  assert.deepEqual(observe({ id: 5, result }), [])
})

test('Background compaction sampling never wakes an idle thread', () => {
  for (const event of ['PreModelRequest', 'PostModelRequest']) {
    assert.deepEqual(hook(event, { kind: 'background_compaction', thread_id: 'root' }), [])
    assert.equal(hook(event, { kind: 'sampling', thread_id: 'child' })[0].instance_id, 'codex:child')
  }
})

test('An idle notification before turn/completed does not discard the answer or accept an older turn', () => {
  const { rpc, status, snapshots } = mirror()
  const threadId = 'root'
  rpc('turn/started', { threadId, turn: { id: 'new' } })
  rpc('item/completed', {
    threadId, turnId: 'new', item: { type: 'agentMessage', phase: 'final_answer', text: 'done' }
  })
  status(threadId, 'idle')
  assert.deepEqual(rpc('turn/completed', { threadId, turn: { id: 'old', status: 'completed' } }), [])
  const [message] = rpc('turn/completed', { threadId, turn: { id: 'new', status: 'completed' } })
  assert.equal(message.payload.last_assistant_excerpt, 'done')
  assert.equal(snapshots()[0].payload.reason, 'turn_completed')
})

test('A spawn observed before the child status keeps the direct edge through reconnect', () => {
  const { rpc, status, snapshots } = mirror()
  rpc('item/completed', { threadId: 'origin', turnId: 't', item: {
    type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'origin',
    receiverThreadIds: ['child'], status: 'completed'
  } })
  assert.deepEqual(snapshots().map(s => s.instance_id), ['codex:origin'])
  status('child', 'active')
  const [child] = snapshots().filter(s => s.instance_id === 'codex:child')
  assert.equal(child.payload.topology.parent_instance_id, 'codex:origin')
  rpc('thread/started', { thread: { id: 'child', sessionId: 'root', threadSource: 'subagent' } })
  const [current] = snapshots().filter(s => s.instance_id === 'codex:child')
  assert.equal(current.payload.topology.parent_instance_id, 'codex:origin')
})

test('Malformed events stay out of snapshots and an older read cannot replace a live approval', () => {
  const { rpc, observe, snapshots } = mirror()
  for (const input of [null, [], { method: 'thread/started', params: {} },
    { method: 'item/started', params: { threadId: [], item: {} } },
    { method: 'item/commandExecution/requestApproval', params: { threadId: 'r' }, id: {} },
    { method: 'turn/completed', params: { threadId: 'r', turn: { id: 't', status: 'other' } } },
    { method: 'thread/status/changed', params: { threadId: '界'.repeat(84), status: { type: 'idle' } } }]) {
    assert.deepEqual(observe(input), [])
  }
  assert.deepEqual(snapshots(), [])
  rpc('thread/read', { threadId: 'r', includeTurns: false }, 12)
  rpc('turn/started', { threadId: 'r', turn: { id: 'new' } })
  const [approval] = rpc('item/permissions/requestApproval', { threadId: 'r', turnId: 'new' }, 0)
  const [before] = snapshots()
  observe({ id: 12, result: { thread: {
    id: 'r', status: { type: 'active', activeFlags: [] }, updatedAt: 1700000000, cwd: '/repo'
  } } })
  const [after] = snapshots()
  assert.equal(after.payload.primary_state, 'waiting_input')
  assert.deepEqual(after.payload.pending_blockers, [approval.payload])
  assert.equal(after.payload.metadata.cwd, '/repo')
  assert.equal(after.occurred_at, before.occurred_at)
})

test('Only persistent visibility gaps belong on startup when the daemon supplies turn notifications', () => {
  const { rpc, status, snapshots } = mirror()
  const [start] = rpc('thread/started', { thread: { id: 'root', status: { type: 'idle' } } })
  assert.deepEqual(start.payload.blind_spots.sort(), ['background_tasks', 'process_liveness'])
  const [coarse] = status('root', 'active', 'waitingOnUserInput')
  assert.ok(coarse.payload.blind_spots.includes('turn_boundary'))
  assert.ok(coarse.payload.blind_spots.includes('transient_retry'))
  rpc('turn/started', { threadId: 'root', turn: { id: 't1' } })
  assert.deepEqual(snapshots()[0].payload.blind_spots.sort(), ['background_tasks', 'process_liveness'])
})

test('A partial host mirror keeps other sources’ blockers intact when some requests are missing', async () => {
  const observer = await codex.createMirror({ complete: false })
  const rpc = (method, params, id) => frames(observer.observe({ method, params, id }), 'daemon')
  const status = { type: 'active', activeFlags: ['waitingOnUserInput'] }
  rpc('thread/status/changed', { threadId: 'x', status })
  rpc('item/tool/requestUserInput', { threadId: 'x', isBlocking: false }, 0)
  const [inferred] = frames(observer.snapshots(), 'daemon')
  assert.equal(inferred.payload.primary_state, 'waiting_input')
  assert.equal(inferred.payload.confidence, 'inferred')
  assert.equal(inferred.payload.pending_blockers, undefined)
  const [known] = rpc('item/permissions/requestApproval', { threadId: 'x' }, 'ask')
  assert.equal(known.payload.kind, 'permission_approval')
  const [partial] = frames(observer.snapshots(), 'daemon')
  assert.equal(partial.payload.reason, 'permission_approval')
  assert.equal(partial.payload.pending_blockers, undefined)
  assert.ok(partial.payload.blind_spots.includes('approval_state'))
})

test('A delayed daemon read links a verified parent without publishing the old idle state', () => {
  const { status, observe, snapshots } = mirror()
  status('child', 'active')
  const late = { id: 9, result: { thread: {
    id: 'child', parentThreadId: 'parent', status: { type: 'idle' }, updatedAt: 1700000000
  } } }
  const [link] = observe(late)
  assert.equal(link.type, 'topology.linked')
  assert.equal(link.instance_id, 'codex:child')
  assert.equal(link.payload.parent_instance_id, 'codex:parent')
  assert.equal(link.payload.link_confidence, 'explicit')
  assert.deepEqual(observe(late), [])
  assert.equal(snapshots()[0].payload.primary_state, 'working')
})
