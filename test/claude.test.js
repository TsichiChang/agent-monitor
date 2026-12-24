import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hook, scan as rawScan } from '../src/adapters/claude.js'

async function scan(options) {
  const result = await rawScan(options)
  assert.equal(result.scope, 'full')
  assert.ok(Array.isArray(result.snapshots))
  return result.snapshots
}
import { encodeFrame } from '../src/wire.js'
import { MonitorCore } from '../src/core.js'
import { readFrame, validReadModel } from '../src/schema.js'

const session = 'e63a47a8-3156-4027-a2d1-7618daf003a5'
const main = 'claude:' + session

function frame(message, source_kind = 'hook') {
  const line = encodeFrame({
    protocol_version: '1.0', harness: 'claude', adapter_id: 'claude-' + source_kind,
    source_kind, event_id: 'e1', occurred_at: '2026-12-12T00:00:00.000Z', ...message,
  })
  assert.ok(line, 'expected a valid v1 message')
  assert.doesNotMatch(line, /PRIVATE/)
  const result = readFrame(JSON.parse(line))
  assert.ok(result.frame, result.error)
  return result.frame
}

function observe(hook_event_name, fields = {}) {
  return hook({
    session_id: session, hook_event_name, cwd: '/work', permission_mode: 'default',
    transcript_path: '/PRIVATE/session.jsonl', ...fields,
  }).map(message => frame(message))
}

function sessions(frames) {
  const core = new MonitorCore()
  for (const [n, event] of frames.entries()) core.ingest({ ...event, event_id: String(n) })
  const snapshot = core.snapshot()
  assert.ok(validReadModel(snapshot))
  return snapshot.sessions
}

test('Claude starts or resumes the same session with display metadata and hook blind spots', () => {
  for (const source of ['startup', 'resume']) {
    const [start] = observe('SessionStart', {
      source, model: 'opus', session_title: 'Parser', permission_suggestions: ['PRIVATE'],
    })
    assert.equal(start.type, 'instance.started')
    assert.equal(start.instance_id, main)
    assert.deepEqual(start.payload.metadata, { cwd: '/work', model: 'opus', title: 'Parser' })
    assert.ok(start.payload.blind_spots.includes('process_liveness'))
    assert.ok(start.payload.blind_spots.includes('transient_retry'))
    assert.ok(start.payload.blind_spots.includes('background_tasks'))
  }
})

test('A prompt survives compaction, optional background shell work and a scheduled wakeup', () => {
  const events = [
    ...observe('UserPromptSubmit', { prompt: 'PRIVATE', prompt_id: 'p1' }),
    ...observe('PreCompact', { trigger: 'auto' }),
    ...observe('PostCompact', { compact_summary: 'PRIVATE' }),
    ...observe('SessionStart', { source: 'compact' }),
    ...observe('Stop', {
      last_assistant_message: 'PRIVATE' + '答'.repeat(1500) + ' Bearer PRIVATE.23 继续吗？',
      background_tasks: [{ type: 'shell', status: 'running', id: 't1', command: 'PRIVATE' }],
      session_crons: [{ id: 'cron', prompt: 'PRIVATE', recurring: true }],
    }),
    ...observe('SessionEnd', { reason: 'prompt_input_exit' }),
  ]
  assert.deepEqual(events.map(e => e.type), [
    'turn.started', 'compact.started', 'compact.ended', 'turn.ended', 'instance.ended',
  ])
  assert.equal(events[0].payload.turn_id, 'p1')
  assert.equal(events[3].truncated, true)
  assert.match(events[3].payload.last_assistant_excerpt, /Bearer \[REDACTED\] 继续吗？$/)
  assert.equal(events[4].payload.reason, 'exited')
})

test('Invalid identities and unknown hooks are ignored, malformed display fields stay off the wire', () => {
  for (const session_id of [undefined, '', '  ', 4, ['s'], {}, '长'.repeat(84)]) {
    assert.deepEqual(observe('SessionStart', { session_id }), [])
  }
  assert.deepEqual(hook(null), [])
  assert.deepEqual(observe('constructor'), [])
  assert.deepEqual(observe('MessageDisplay', { delta: 'PRIVATE' }), [])
  assert.deepEqual(observe('UserPromptSubmit', { prompt_id: ['PRIVATE'] })[0].payload, {})
  const [start] = observe('SessionStart', { model: '', session_title: { data: 'PRIVATE' } })
  assert.deepEqual(start.payload.metadata, { cwd: '/work' })
  assert.deepEqual(observe('Stop', { last_assistant_message: ['PRIVATE'] })[0].payload, {})
})

test('Only an explicit main-session user interrupt ends the turn as interrupted', () => {
  const interrupt = { source: 'user', reason: 'stop', via: 'terminal' }
  for (const reason of ['stop', 'rewind', 'permission_denied']) {
    const [event] = observe('Interrupt', { ...interrupt, reason })
    assert.equal(event.type, 'turn.interrupted')
    assert.equal(event.instance_id, main)
  }
  for (const fields of [
    { source: 'system' }, { source: 'session' }, { reason: 'other' },
    { via: 'client', source: 'system' }, { agent_id: 'sub1' },
  ]) assert.deepEqual(observe('Interrupt', { ...interrupt, ...fields }), [])
})

test('A Claude client stop interrupts work and clears a pending approval without a scan', () => {
  const start = observe('UserPromptSubmit', { prompt_id: 'p1' })
  const approval = observe('PermissionRequest', { tool_name: 'Bash', tool_use_id: 't1' })
  const interrupt = observe('Interrupt', { source: 'user', reason: 'stop', via: 'client', prompt_id: 'p1' })
  for (const pending of [[], approval]) {
    const events = [...start, ...pending, ...interrupt]
    const [group] = sessions(events)
    assert.equal(group.aggregated_state, 'idle')
    assert.equal(group.root_reason, 'user_interrupted')
    assert.deepEqual(group.instances[0].pending_blockers, [])
  }
})

test('StopFailure reports the exhausted API request while keeping the session alive', () => {
  const [failure] = observe('StopFailure', {
    error: 'rate_limit', error_details: 'PRIVATE', last_assistant_message: 'PRIVATE',
    background_tasks: [{ type: 'subagent', status: 'running' }],
  })
  assert.equal(failure.type, 'error.occurred')
  assert.deepEqual(failure.payload, { kind: 'api_error', fatal: false, error_code: 'rate_limit' })
  assert.equal(observe('StopFailure', { error: 'quota_exhausted' })[0].payload.kind, 'quota_exhausted')
  const [quota] = observe('StopFailure', {
    error: 'billing_error', error_details: 'Your credit balance is too low to access the Anthropic API. PRIVATE',
  })
  assert.equal(quota.payload.kind, 'quota_exhausted')
  assert.equal(observe('StopFailure', { error: 'PRIVATE raw error' })[0].payload.error_code, undefined)
})

test('Ordinary tool progress and recoverable failures expose just the tool name', () => {
  for (const name of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    const events = observe(name, {
      tool_name: 'Read', tool_use_id: 'toolu_123', tool_input: { file_path: 'PRIVATE' },
      tool_response: { content: 'PRIVATE' }, error: 'PRIVATE',
    })
    const activity = events.find(e => e.type === 'turn.activity')
    assert.deepEqual(activity.payload, { tool_name: 'Read' })
  }
  assert.deepEqual(observe('PreToolUse', { tool_name: {} }), [])
  assert.deepEqual(observe('PostToolUseFailure', {
    tool_name: 'Bash', tool_use_id: 'toolu_1', is_interrupt: true, error: 'PRIVATE',
  }), [])
})

test('Tool questions, plan approval and a permission carrying a native ID close only that call', () => {
  for (const [name, tool_name, kind, result] of [
    ['PreToolUse', 'AskUserQuestion', 'user_question', 'PostToolUse'],
    ['PreToolUse', 'ExitPlanMode', 'permission_approval', 'PostToolUseFailure'],
    ['PermissionRequest', 'Bash', 'permission_approval', 'PermissionDenied'],
  ]) {
    const call = { tool_name, tool_use_id: 'toolu_a', tool_input: { command: 'PRIVATE' } }
    const [request] = observe(name, call)
    assert.equal(request.type, 'hitl.requested')
    assert.equal(request.payload.kind, kind)
    assert.equal(request.payload.blocker_id, 'tool:toolu_a')
    const events = observe(result, { ...call, reason: 'PRIVATE', error: 'PRIVATE' })
    const closed = events.find(e => e.type === 'hitl.resolved')
    assert.equal(closed.payload.blocker_id, request.payload.blocker_id)
    assert.equal(closed.payload.clear_all, undefined)
    if (result === 'PermissionDenied') assert.equal(closed.payload.resolution, 'denied')
  }
  for (const permission_mode of ['dontAsk', 'bypassPermissions']) {
    assert.deepEqual(observe('PermissionRequest', { tool_name: 'Bash', permission_mode }), [])
  }
})

test('Concurrent ID-less permission prompts stay distinct across independent hook invocations', () => {
  const request = (fields = {}) => observe('PermissionRequest', {
    tool_name: 'Bash', prompt_id: 'p1', tool_input: { command: 'PRIVATE 1', options: { x: 1 } },
    ...fields,
  })[0].payload.blocker_id
  const first = request()
  assert.ok(first)
  assert.equal(first, request({ tool_input: { options: { x: 1 }, command: 'PRIVATE 1' } }))
  assert.notEqual(first, request({ prompt_id: 'p2' }))
  assert.notEqual(first, request({ session_id: 'second' }))
  assert.notEqual(first, request({ tool_input: { command: 'PRIVATE 2' } }))
  for (const fields of [
    { tool_name: 'Read', tool_use_id: 'other' },
    { tool_name: 'Bash', tool_use_id: 'another', tool_input: { command: 'PRIVATE 1', options: { x: 1 } } },
  ]) {
    const events = observe('PostToolUse', { prompt_id: 'p1', ...fields })
    assert.ok(events.every(e => e.payload.blocker_id !== first && !e.payload.clear_all))
  }
})

test('A complete batch can correlate a unique permission, while ambiguous calls remain pending', () => {
  const call = { tool_name: 'Bash', tool_input: { command: 'PRIVATE' } }
  const other = { tool_name: 'Bash', tool_input: { command: 'PRIVATE other' } }
  const [request] = observe('PermissionRequest', { prompt_id: 'p', ...call })
  const closed = observe('PostToolBatch', {
    prompt_id: 'p', tool_calls: [
      { ...call, tool_use_id: 'a', tool_response: 'PRIVATE' },
      { ...other, tool_use_id: 'b' }, { ...other, tool_use_id: 'c' },
    ],
  })
  const matches = closed.filter(e => e.type === 'hitl.resolved')
  assert.deepEqual(matches.map(e => e.payload.blocker_id), [request.payload.blocker_id])
  assert.deepEqual(observe('PostToolBatch', { tool_calls: [{ ...call, tool_use_id: 'a' }] }), [])
  assert.deepEqual(observe('PostToolBatch', { prompt_id: 'p', tool_calls: [null, {}] }), [])
})

test('MCP elicitation keeps server IDs distinct and sends only the decision', () => {
  const request = { mcp_server_name: 'files', elicitation_id: 'r1', mode: 'url', url: 'PRIVATE' }
  const [login] = observe('Elicitation', { ...request, message: 'PRIVATE' })
  assert.equal(login.type, 'hitl.requested')
  assert.equal(login.payload.kind, 'auth_or_trust')
  const [other] = observe('Elicitation', { ...request, mcp_server_name: 'second' })
  assert.notEqual(login.payload.blocker_id, other.payload.blocker_id)
  for (const [action, resolution] of [['accept', 'answered'], ['decline', 'denied'], ['cancel', 'dismissed']]) {
    const [result] = observe('ElicitationResult', { ...request, action, content: { answer: 'PRIVATE' } })
    assert.equal(result.type, 'hitl.resolved')
    assert.deepEqual(result.payload, { blocker_id: login.payload.blocker_id, resolution })
  }
  const form = { mcp_server_name: 'files', mode: 'form', prompt_id: 'p1' }
  const [question] = observe('Elicitation', { ...form, message: 'PRIVATE', requested_schema: {} })
  assert.equal(question.payload.kind, 'user_question')
  assert.ok(question.payload.blocker_id)
  assert.deepEqual(observe('ElicitationResult', { ...form, action: 'accept' }), [])
  for (const action of ['constructor', ['accept'], { toString: 0 }]) {
    assert.deepEqual(observe('ElicitationResult', { ...request, action }), [])
  }
})

test('An interactive tool dialogue has one blocker even when PermissionRequest follows PreToolUse', () => {
  for (const tool_name of ['AskUserQuestion', 'ExitPlanMode']) {
    const fields = { tool_name, tool_input: { questions: ['PRIVATE'] } }
    const requested = [
      ...observe('PreToolUse', { ...fields, tool_use_id: 'toolu_1' }),
      ...observe('PermissionRequest', fields),
    ]
    assert.equal(requested.length, 1)
    assert.equal(requested[0].payload.blocker_id, 'tool:toolu_1')
  }
})

test('Subagent work keeps a stable identity and awaits explicit evidence of its immediate parent', () => {
  const child = { agent_id: 'sub2', agent_type: 'Explore' }
  const events = [
    ...observe('SubagentStart', child),
    ...observe('PermissionRequest', { ...child, tool_name: 'Bash', tool_input: { command: 'PRIVATE' } }),
    ...observe('SubagentStop', { ...child, last_assistant_message: 'PRIVATE' }),
    ...observe('SubagentStart', child),
  ]
  assert.deepEqual(events.map(e => e.type), [
    'instance.started', 'turn.started', 'hitl.requested', 'instance.ended', 'instance.started', 'turn.started',
  ])
  assert.ok(events.every(e => e.instance_id === main + ':sub2'))
  assert.equal(events[0].payload.topology.parent_instance_id, undefined)
  const grouped = sessions([...observe('SessionStart'), ...events.slice(0, 3)])
  assert.deepEqual(grouped.map(s => [s.root_instance_id, s.instances.length, s.aggregated_state]), [
    [main, 2, 'waiting_input'],
  ])
  assert.equal(events[3].payload.reason, 'exited')
  const [idle] = observe('TeammateIdle', { agent_id: 'member', teammate_name: 'alice' })
  assert.equal(idle.instance_id, main + ':member')
  assert.equal(idle.type, 'idle.entered')
  assert.equal(idle.payload.reason, 'waiting_peer')
  const [pane] = observe('TeammateIdle', { teammate_name: 'alice' })
  assert.equal(pane.instance_id, main)
})

test('Internal helpers and malformed child identities cannot end or reassign the main session', () => {
  for (const agent_type of ['', 'prompt_suggestion', 'prompt-suggestions', 'btw', '/btw', 'web-fetch']) {
    const fields = { agent_id: 'side', agent_type }
    assert.deepEqual(observe('SubagentStart', fields), [])
    assert.deepEqual(observe('PreToolUse', { ...fields, tool_name: 'Bash' }), [])
    assert.deepEqual(observe('SubagentStop', fields), [])
    const background_tasks = [{ type: 'subagent', status: 'running', id: 'noise', agent_type }]
    assert.equal(observe('Stop', { background_tasks })[0].type, 'turn.ended')
  }
  for (const agent_id of [undefined, '', [], {}, '  ', '字'.repeat(80)]) {
    assert.deepEqual(observe('SubagentStop', { agent_id, agent_type: 'Explore' }), [])
  }
  assert.deepEqual(observe('Stop', { agent_id: {} }), [])
  assert.deepEqual(observe('UserPromptSubmit', { prompt: '/btw PRIVATE' }), [])
})

test('A nested foreground Agent call waits on its caller and links the returned child explicitly', () => {
  const call = {
    agent_id: 'parent', tool_name: 'Agent', tool_use_id: 'toolu_child',
    tool_input: { subagent_type: 'Explore', prompt: 'PRIVATE', run_in_background: false },
  }
  const [waiting] = observe('PreToolUse', call)
  assert.equal(waiting.type, 'subagent_wait.started')
  assert.equal(waiting.instance_id, main + ':parent')
  const result = observe('PostToolUse', {
    ...call, tool_response: { status: 'completed', agentId: 'nested', content: 'PRIVATE' },
  })
  assert.equal(result.find(e => e.type === 'subagent_wait.ended').instance_id, main + ':parent')
  const child = result.find(e => e.type === 'topology.linked')
  assert.equal(child.instance_id, main + ':nested')
  assert.deepEqual(child.payload, { link_confidence: 'explicit', parent_instance_id: main + ':parent' })
  const failed = observe('PostToolUseFailure', { ...call, error: 'PRIVATE' })
  assert.ok(failed.some(e => e.type === 'subagent_wait.ended'))
  assert.ok(failed.every(e => e.type !== 'error.occurred' && e.type !== 'topology.linked'))
})

test('A running background subagent drives the session until the callback starts another turn', () => {
  const call = { tool_name: 'Agent', tool_input: { run_in_background: true, prompt: 'PRIVATE' } }
  const launch = [
    ...observe('PreToolUse', call),
    ...observe('PostToolUse', { ...call, tool_response: { status: 'async_launched', agentId: 'bg' } }),
  ]
  assert.ok(launch.every(e => !e.type.startsWith('subagent_wait.')))
  assert.equal(launch.find(e => e.type === 'topology.linked').payload.parent_instance_id, main)
  const task = { type: 'subagent', id: 'bg', status: 'running', agent_type: 'Explore' }
  const [idle] = observe('Stop', { background_tasks: [task], last_assistant_message: 'PRIVATE' })
  assert.equal(idle.type, 'idle.entered')
  assert.equal(idle.payload.reason, 'waiting_subagent')
  const [next] = observe('UserPromptSubmit', { prompt: '<task-notification>PRIVATE</task-notification>' })
  assert.equal(next.type, 'turn.started')
  assert.equal(next.instance_id, main)
  for (const other of [{ ...task, status: 'completed' }, { ...task, type: 'monitor' }, null]) {
    assert.equal(observe('Stop', { background_tasks: [other] })[0].type, 'turn.ended')
  }
})

function fixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-monitor-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = join(dir, 'claude')
  writeFileSync(command, `#!/bin/sh
[ "$*" = "agents --json --all" ] || exit 1
cat "$CLAUDE_CONFIG_DIR/agents.json"
`, { mode: 0o700 })
  const update = value => writeFileSync(join(dir, 'agents.json'), JSON.stringify(value))
  update(rows)
  return { command, configDir: dir, update }
}

test('A scan uses the full hook identity and original status time, keeping CLI-only details private', async t => {
  const options = fixture(t, [{
    kind: 'interactive', status: 'waiting', waitingFor: 'sandbox request', sessionId: session,
    name: 'Parser', cwd: '/work', startedAt: 100, statusUpdatedAt: 1770076800123, detail: 'PRIVATE',
  }])
  const [message] = await scan(options)
  const snapshot = frame(message, 'poller')
  assert.equal(snapshot.type, 'state.snapshot')
  assert.equal(snapshot.instance_id, main)
  assert.equal(snapshot.occurred_at, '2026-02-03T00:00:00.123Z')
  const { payload } = snapshot
  assert.equal(payload.primary_state, 'waiting_input')
  assert.equal(payload.reason, 'permission_approval')
  assert.equal(payload.lifecycle, 'alive')
  assert.equal(payload.confidence, 'authoritative')
  assert.equal(payload.pending_blockers, undefined)
  assert.ok(payload.blind_spots.includes('approval_state'))
  assert.ok(payload.blind_spots.includes('subagent_topology'))
  assert.deepEqual(payload.metadata, { cwd: '/work', title: 'Parser' })
})

test('Cold scans include live and resumable work, leaving short IDs and completed history out', async t => {
  const rows = [
    { sessionId: 'i1', kind: 'interactive', status: 'busy' },
    { sessionId: 'i2', kind: 'interactive', status: 'idle' },
    { sessionId: 'i3', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt' },
    { sessionId: 'i4', kind: 'interactive', status: 'waiting', waitingFor: 'input needed' },
    { sessionId: 'i5', kind: 'interactive', status: 'waiting', waitingFor: 'dialog open' },
    { sessionId: 'b1', kind: 'background', state: 'working', status: 'idle' },
    { sessionId: 'b2', kind: 'background', state: 'blocked' },
    { sessionId: 'b3', kind: 'background', state: 'working' },
    { sessionId: 'b4', kind: 'background', state: 'done', status: 'idle' },
    { sessionId: 'b5', kind: 'background', state: 'failed', status: 'idle' },
    { id: 'shortid', kind: 'background', state: 'working' },
    ...['done', 'failed', 'stopped'].map(state => ({ sessionId: state, kind: 'background', state })),
  ]
  const options = fixture(t, rows)
  const started = '2026-12-12T01:02:03.123Z'
  const snapshots = await scan({ ...options, now: () => Date.parse(started) })
  const actual = snapshots.map(message => {
    const { instance_id, occurred_at, payload } = frame(message, 'poller')
    assert.equal(occurred_at, started)
    assert.equal(payload.lifecycle, 'alive')
    assert.equal(payload.pending_blockers, undefined)
    assert.ok(payload.blind_spots.includes('process_liveness'))
    return [instance_id, payload.primary_state, payload.reason]
  })
  assert.deepEqual(actual, [
    ['claude:i1', 'working', 'unknown'],
    ['claude:i2', 'idle', 'unknown'],
    ['claude:i3', 'waiting_input', 'permission_approval'],
    ['claude:i4', 'waiting_input', 'user_question'],
    ['claude:i5', 'waiting_input', 'unknown'],
    ['claude:b1', 'idle', 'unknown'],
    ['claude:b2', 'waiting_input', 'unknown'],
    ['claude:b3', 'working', 'unknown'],
    ['claude:b4', 'finished', 'turn_completed'],
    ['claude:b5', 'error', 'unknown'],
  ])
  assert.equal(snapshots.find(s => s.instance_id === 'claude:b3').payload.confidence, 'inferred')
})

test('Unavailable, malformed or partial scans throw without disclosing CLI content', async t => {
  const valid = { kind: 'interactive', sessionId: 'session', status: 'busy' }
  const options = fixture(t, [])
  assert.deepEqual(await scan(options), [])
  for (const rows of [
    {}, [null], [valid, {}], [{ ...valid, status: 'PRIVATE' }], [{ ...valid, sessionId: {} }],
    [{ ...valid, sessionId: '长'.repeat(100) }], [{ kind: 'background', sessionId: 'id', state: 'PRIVATE' }],
  ]) {
    options.update(rows)
    await assert.rejects(scan(options), error => !error.message.includes('PRIVATE'))
  }
  for (const script of ['echo PRIVATE', 'echo PRIVATE >&2; exit 1']) {
    writeFileSync(options.command, '#!/bin/sh\n' + script + '\n')
    await assert.rejects(scan(options), error => !error.message.includes('PRIVATE'))
  }
  await assert.rejects(scan({ command: join(options.configDir, 'missing') }))
})

test('Only matched session registrations provide a status timestamp and confirm the OS process', async t => {
  const rows = [41, 42, 43, 44].map(pid => ({
    pid, sessionId: 's' + pid, kind: 'interactive', status: 'busy', startedAt: 1234,
  }))
  const options = fixture(t, rows)
  mkdirSync(join(options.configDir, 'sessions'))
  for (const row of rows.slice(0, 3)) {
    writeFileSync(join(options.configDir, 'sessions', row.pid + '.json'), JSON.stringify({
      ...row, sessionId: row.pid === 42 ? 'PRIVATE' : row.sessionId, version: '2.1.346',
      procStart: row.pid === 43 ? 'Tue Feb 03 00:00:59 2026' : 'Tue Feb 03 00:00:00 2026',
      statusUpdatedAt: 1770076800123, messagingSocketPath: 'PRIVATE',
    }))
  }
  const fingerprint = pid => ({ pid, started_at: '2026-02-03T00:00:00.000Z', shared: false })
  const results = await scan({ ...options, fingerprint, now: () => 1770076900000 })
  const [match, different, reused, absent] = results.map(message => frame(message, 'poller'))
  assert.deepEqual(match.payload.process, { pid: 41, started_at: '2026-02-03T00:00:00.000Z', shared: false })
  assert.equal(match.occurred_at, '2026-02-03T00:00:00.123Z')
  assert.equal(match.payload.metadata.harness_version, '2.1.346')
  assert.equal(match.payload.blind_spots.includes('process_liveness'), false)
  for (const snapshot of [different, reused]) {
    assert.equal(snapshot.payload.process, undefined)
    assert.ok(snapshot.payload.blind_spots.includes('process_liveness'))
    assert.equal(snapshot.occurred_at, '2026-02-03T00:01:40.000Z')
  }
  assert.equal(absent.payload.process.pid, 44)
})

test('Repeated scans reconcile newly exited jobs once and preserve evidence across failed reads', async t => {
  const jobs = ['done', 'failed', 'stopped'].map(state => ({
    kind: 'background', state, sessionId: 'previously-live-' + state,
  }))
  const list = fixture(t, jobs.map(row => ({ ...row, state: 'working', status: 'busy' })))
  assert.equal((await scan(list)).length, 3)
  list.update({ partial: true })
  await assert.rejects(scan(list))
  list.update([...jobs, { sessionId: 'old', kind: 'background', state: 'failed' }])
  const snapshots = await scan(list)
  assert.deepEqual(snapshots.map(message => {
    const { primary_state, lifecycle, reason } = frame(message, 'poller').payload
    return [primary_state, lifecycle, reason]
  }), [
    ['finished', 'ended', 'exited'],
    ['error', 'ended', 'unknown'],
    ['finished', 'ended', 'unknown'],
  ])
  assert.deepEqual(await scan(list), [])
})

test('A modern Agent launch can default to background when no foreground choice is supplied', () => {
  const call = { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', prompt: 'PRIVATE' } }
  assert.equal(observe('PreToolUse', call)[0].type, 'turn.activity')
  const result = observe('PostToolUse', {
    ...call, tool_response: { status: 'async_launched', agentId: 'bg' },
  })
  assert.ok(result.every(e => !e.type.startsWith('subagent_wait.')))
  assert.equal(result.find(e => e.type === 'topology.linked').instance_id, main + ':bg')
})

test('A resumed interactive session wins over a retired background row with the same full ID', async t => {
  const live = { kind: 'interactive', sessionId: 'resumed', status: 'busy' }
  const retired = { kind: 'background', sessionId: 'resumed', state: 'failed' }
  const snapshots = await scan(fixture(t, [live, retired]))
  assert.deepEqual(snapshots.map(s => frame(s, 'poller').payload.primary_state), ['working'])
})

test('Team configuration joins only confirmed live members and keeps each full session ID', async t => {
  const options = fixture(t, [session, 'pane', 'unrelated'].map(sessionId => ({
    kind: 'interactive', sessionId, status: 'idle', cwd: '/work',
  })))
  const team = join(options.configDir, 'teams', 'session-' + session.slice(0, 8))
  mkdirSync(team, { recursive: true })
  writeFileSync(join(team, 'config.json'), JSON.stringify({
    leadSessionId: session, members: [
      { name: 'lead', agentType: 'team-lead', sessionId: session },
      { name: 'bob', agentType: 'reviewer', sessionId: 'pane', prompt: 'PRIVATE' },
      { name: 'offline', sessionId: 'old' },
      { name: 'unrelated', agentId: 'unrelated' },
    ],
  }))
  const snapshots = (await scan(options)).map(message => frame(message, 'poller'))
  assert.deepEqual(snapshots.map(s => s.instance_id), [main, 'claude:pane', 'claude:unrelated'])
  const [lead, pane, unrelated] = snapshots.map(s => s.payload.topology)
  assert.equal(lead.group_id, 'claude:team:' + session)
  assert.equal(pane.group_id, lead.group_id)
  assert.equal(pane.link_confidence, 'explicit')
  assert.equal(pane.parent_instance_id, undefined)
  assert.equal(pane.member_name, 'bob')
  assert.equal(unrelated, undefined)
  assert.deepEqual(sessions(snapshots).map(s => [s.root_instance_id, s.instances.length]), [
    [main, 2], ['claude:unrelated', 1],
  ])
})

test('Explicit termination evidence distinguishes a stopped child and a crash from normal exit', () => {
  const child = { agent_id: 'failed', agent_type: 'Explore' }
  const [failure] = observe('SubagentStop', { ...child, status: 'failed', last_assistant_message: 'PRIVATE' })
  assert.equal(failure.instance_id, main + ':failed')
  assert.equal(failure.type, 'error.occurred')
  assert.deepEqual(failure.payload, { kind: 'unknown', fatal: true })
  const [cancelled] = observe('SubagentStop', { ...child, reason: 'cancelled' })
  assert.equal(cancelled.payload.reason, 'cancelled')
  const [crash] = observe('SessionEnd', { reason: 'crashed' })
  assert.equal(crash.payload.reason, 'crashed')
})

test('A bad optional timestamp falls back to scan start without losing a live row', async t => {
  const row = { kind: 'interactive', sessionId: 's', pid: 45, status: 'idle' }
  const options = fixture(t, [row])
  mkdirSync(join(options.configDir, 'sessions'))
  writeFileSync(join(options.configDir, 'sessions', '45.json'), JSON.stringify({
    ...row, statusUpdatedAt: 'PRIVATE', version: 123,
  }))
  const [snapshot] = await scan({ ...options, now: () => 1770076900000, fingerprint: () => undefined })
  assert.equal(frame(snapshot, 'poller').occurred_at, '2026-02-03T00:01:40.000Z')
})

test('Mid-turn attach recovers a running child only from the current Agent call and its metadata', async t => {
  const options = fixture(t, [{
    sessionId: session, kind: 'interactive', status: 'busy', pid: 77, cwd: '/work',
    startedAt: 1770076800000, statusUpdatedAt: 1770076800123,
  }])
  const project = join(options.configDir, 'projects', '-work')
  const children = join(project, session, 'subagents')
  mkdirSync(children, { recursive: true })
  const records = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old', name: 'Agent' }] } },
    { type: 'user', turnOrigin: 'human', message: { content: 'PRIVATE' } },
    { type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'new', name: 'Agent', input: { prompt: 'PRIVATE' } },
      { type: 'tool_use', id: 'done', name: 'Agent' },
      { type: 'tool_use', id: 'returned', name: 'Agent' },
    ] } },
    { type: 'user', toolUseResult: { status: 'completed' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'returned' }] } },
    { type: 'system', subtype: 'turn_duration', pendingBackgroundAgentCount: 1 },
  ]
  const save = () => writeFileSync(join(project, session + '.jsonl'), records.map((record, n) => JSON.stringify({
    ...record, sessionId: session, timestamp: '2026-02-03T00:00:0' + n + '.000Z',
  })).join('\n'))
  save()
  for (const toolUseId of ['old', 'new', 'done', 'returned', 'unrelated']) {
    writeFileSync(join(children, 'agent-' + toolUseId + '.meta.json'), JSON.stringify({
      toolUseId, agentType: 'Explore', spawnDepth: 1, description: 'PRIVATE',
      finished: toolUseId === 'done' ? true : undefined,
    }))
  }
  const fingerprint = pid => ({ pid, started_at: '2026-02-03T00:00:00.000Z', shared: false })
  const result = await scan({ ...options, fingerprint })
  assert.deepEqual(result.map(m => m.instance_id), [main, main + ':new'])
  const [parent, child] = result.map(m => frame(m, 'poller'))
  assert.equal(parent.payload.primary_state, 'idle')
  assert.equal(parent.payload.reason, 'waiting_subagent')
  assert.equal(parent.occurred_at, '2026-02-03T00:00:04.000Z')
  assert.equal(child.payload.topology.parent_instance_id, main)
  assert.equal(child.payload.primary_state, 'working')
  assert.equal(child.payload.confidence, 'inferred')
  assert.equal(child.payload.process.shared, true)
  assert.equal(child.payload.process.pid, 77)
  records.at(-1).pendingBackgroundAgentCount = 0
  save()
  assert.deepEqual((await scan({ ...options, fingerprint })).map(m => m.instance_id), [main])
})

test('A mid-turn scan follows a live nested Agent call to its direct parent', async t => {
  const options = fixture(t, [{
    sessionId: session, kind: 'interactive', status: 'busy', pid: 77, cwd: '/work',
  }])
  const project = join(options.configDir, 'projects', '-work')
  const folder = join(project, session, 'subagents')
  mkdirSync(folder, { recursive: true })
  function transcript(file, records) {
    writeFileSync(file, records.map((record, i) => JSON.stringify({
      sessionId: session, timestamp: '2026-02-03T00:00:0' + i + '.000Z', ...record,
    })).join('\n'))
  }
  const call = id => ({ type: 'tool_use', name: 'Agent', id })
  transcript(join(project, session + '.jsonl'), [
    { type: 'user', turnOrigin: 'human' },
    { type: 'assistant', message: { content: [call('spawn-branch')] } },
    { type: 'system', subtype: 'turn_duration', pendingBackgroundAgentCount: 1 },
  ])
  transcript(join(folder, 'agent-branch.jsonl'), [
    { type: 'assistant', agentId: 'branch', message: { content: [call('old-call')] } },
    { type: 'user', agentId: 'branch' },
    { type: 'assistant', agentId: 'branch', message: { content: [call('spawn-leaf')] } },
  ])
  for (const [id, parentAgentId, toolUseId] of [
    ['branch', undefined, 'spawn-branch'],
    ['leaf', 'branch', 'spawn-leaf'],
    ['orphan', 'unknown', 'spawn-leaf'],
    ['stale', 'branch', 'old-call'],
  ]) {
    writeFileSync(join(folder, 'agent-' + id + '.meta.json'), JSON.stringify({ parentAgentId, toolUseId }))
  }
  const fingerprint = pid => ({ pid, started_at: '2026-02-03T00:00:00.000Z', shared: false })
  const result = await scan({ ...options, fingerprint })
  assert.equal(result.length, 3)
  const [group] = sessions(result.map(m => frame(m, 'poller')))
  assert.deepEqual(group.instances.map(i => [i.instance_id, i.parent_instance_id]), [
    [main, null], [main + ':branch', main], [main + ':leaf', main + ':branch'],
  ])
  assert.equal(group.root_reason, 'waiting_subagent')
  assert.equal(group.aggregated_state, 'working')
})

test('A verified failure from the current turn survives attach alongside the active root', async t => {
  const options = fixture(t, [{ sessionId: session, kind: 'interactive', status: 'busy', pid: 77, cwd: '/work' }])
  const project = join(options.configDir, 'projects', '-work')
  const children = join(project, session, 'subagents')
  mkdirSync(children, { recursive: true })
  const timestamp = '2026-02-03T00:01:00.000Z'
  const records = [
    { type: 'user', turnOrigin: 'human', timestamp, sessionId: session },
    { type: 'assistant', timestamp, sessionId: session, message: {
      content: [{ type: 'tool_use', id: 'failure-call', name: 'Agent' }],
    } },
  ]
  writeFileSync(join(project, session + '.jsonl'), records.map(r => JSON.stringify(r)).join('\n'))
  writeFileSync(join(children, 'agent-failed.meta.json'), JSON.stringify({ toolUseId: 'failure-call', finished: true }))
  writeFileSync(join(children, 'agent-failed.jsonl'), JSON.stringify({
    sessionId: session, agentId: 'failed', timestamp: '2026-02-03T00:01:05.000Z',
    type: 'assistant', isApiErrorMessage: true, message: { content: 'PRIVATE' },
  }))
  const fingerprint = pid => ({ pid, started_at: '2026-02-03T00:00:00.000Z', shared: false })
  const result = await scan({ ...options, fingerprint })
  const [parent, failed] = result.map(m => frame(m, 'poller'))
  assert.equal(parent.payload.primary_state, 'working')
  assert.equal(failed.instance_id, main + ':failed')
  assert.equal(failed.payload.primary_state, 'error')
  assert.equal(failed.payload.lifecycle, 'ended')
  assert.equal(failed.payload.reason, 'api_error')
  assert.equal(failed.occurred_at, '2026-02-03T00:01:05.000Z')
})

test('An isolated config directory has its own cold-start boundary', async t => {
  const job = { sessionId: 'job-in-two-profiles', kind: 'background' }
  await scan(fixture(t, [{ ...job, state: 'working' }]))
  assert.deepEqual(await scan(fixture(t, [{ ...job, state: 'done' }])), [])
})

test('An ordinary batch leaves the read model working without a missing-approval diagnostic', () => {
  const call = { tool_name: 'Read', tool_use_id: 'read', tool_input: { file_path: 'PRIVATE' } }
  const events = [
    ...observe('SessionStart'),
    ...observe('UserPromptSubmit', { prompt_id: 'p' }),
    ...observe('PreToolUse', call),
    ...observe('PostToolUse', call),
  ]
  for (const batch of [[], observe('PostToolBatch', { prompt_id: 'p', tool_calls: [call] })]) {
    const [session] = sessions([...events, ...batch])
    assert.equal(session.aggregated_state, 'working')
    assert.equal(session.instances[0].diagnostics, undefined)
  }
})
