import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MonitorCore } from '../src/core.js'
import { validFrame, validReadModel } from '../src/schema.js'
import { serve } from '../src/serve.js'
import { listen } from '../src/transport.js'

const PLUGIN_DIR = fileURLToPath(new URL('../src/adapters/openclaw-plugin/', import.meta.url))
const PLUGIN_ENTRY = fileURLToPath(new URL('../src/adapters/openclaw-plugin/index.js', import.meta.url))

function createHostApi() {
  const hooks = new Map()
  return {
    hooks,
    on(name, handler) {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push(handler)
    },
    emit(name, event, ctx) {
      const results = []
      for (const handler of hooks.get(name) ?? []) {
        results.push(handler(event, ctx))
      }
      return results
    },
  }
}

async function setupPluginHarness(t, options = {}) {
  const dir = mkdtempSync('/tmp/am-oc-')
  const socketPath = join(dir, 'ingest.sock')
  const frames = []
  let core
  let endpoint
  const cleanups = []

  async function bindServer() {
    core = new MonitorCore()
    endpoint = await listen({
      ingest(frame, id) {
        frames.push(frame)
        core.ingest(frame, id)
      },
      eof(id) { core.eof(id) },
      record(error) { assert.fail(`Unexpected wire error: ${error}`) },
    }, { path: socketPath })
  }

  await bindServer()

  t.after(async () => {
    for (const fn of cleanups) await fn?.()
    await endpoint?.close()
    rmSync(dir, { recursive: true, force: true })
    assert.ok(frames.every(frame => validFrame(frame)), 'Every emitted frame must satisfy v1 frame schema')
    assert.ok(validReadModel(core.snapshot()), 'MonitorCore read model must satisfy v1 read-model schema')
  })

  const mod = await import(PLUGIN_ENTRY)
  const api = createHostApi()
  const pluginOptions = {
    socketPath,
    env: { AGENT_MONITOR_SOCKET: socketPath, AGENT_MONITOR_DISABLED: '' },
    argv: ['node', '/usr/local/bin/openclaw', 'tui', '--local'],
    stdinIsTTY: true,
    stdoutIsTTY: true,
    cwd: '/workspace/openclaw-app',
    onCleanup(fn) { cleanups.push(fn) },
    ...options,
  }
  const registerResult = mod.default.register(api, pluginOptions)
  assert.equal(registerResult, undefined, 'register(api) must return undefined synchronously')

  const sessionRow = key => core.snapshot().sessions.find(s => s.session_id === 'openclaw:' + key)

  return {
    mod,
    api,
    frames,
    socketPath,
    get core() { return core },
    sessionRow,
    async reconnect() {
      await endpoint.close()
      await bindServer()
    },
    async expectState(key, state, reason) {
      await t.waitFor(() => {
        const row = sessionRow(key)
        assert.equal(row?.aggregated_state, state)
        if (reason !== undefined) assert.equal(row?.root_reason, reason)
      })
    },
  }
}

test('OpenClaw plugin directory ships valid native manifest, package.json and zero-SDK ESM exports', async () => {
  const manifest = JSON.parse(await readFile(join(PLUGIN_DIR, 'openclaw.plugin.json'), 'utf8'))
  assert.equal(manifest.id, 'agent-monitor')
  assert.equal(typeof manifest.name, 'string')
  assert.equal(typeof manifest.version, 'string')
  assert.equal(typeof manifest.description, 'string')
  assert.deepEqual(manifest.configSchema, {
    type: 'object',
    additionalProperties: false,
    properties: {},
  })

  const pkg = JSON.parse(await readFile(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.openclaw, { extensions: ['./index.js'] })
  assert.equal(pkg.dependencies, undefined)

  const mod = await import(PLUGIN_ENTRY)
  assert.equal(mod.default.id, 'agent-monitor')
  assert.equal(mod.default.name, 'Agent Monitor')
  assert.equal(typeof mod.default.register, 'function')
  assert.equal(typeof mod.register, 'function')
})

test('OpenClaw local TUI plugin observes full --local lifecycle including compaction, error, abort, exit and reconnect without leaking content', async t => {
  const h = await setupPluginHarness(t)
  const key = 'agent:main:main'
  const ctx = {
    agentId: 'main',
    sessionId: 'sess-local-1',
    sessionKey: key,
    workspaceDir: '/workspace/openclaw-app',
    modelProviderId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
  }

  // Start local session
  h.api.emit('session_start', { sessionId: 'sess-local-1', sessionKey: key, title: 'Fix billing' }, {
    agentId: 'main',
    sessionId: 'sess-local-1',
    sessionKey: key,
  })
  await h.expectState(key, 'idle', 'initialized')

  let inst = h.sessionRow(key).instances[0]
  assert.equal(inst.harness, 'openclaw')
  assert.equal(inst.process.pid, process.pid)
  assert.equal(inst.process.shared, false)
  assert.deepEqual(inst.blind_spots, ['approval_state'])
  assert.equal(inst.metadata.cwd, '/workspace/openclaw-app')
  assert.equal(inst.metadata.title, 'Fix billing')

  // before_agent_run & before_tool_call are fail-closed gates: must return undefined synchronously
  const beforeRunReturns = h.api.emit('before_agent_run', {
    prompt: 'PRIVATE_USER_PROMPT',
    messages: [{ role: 'user', content: 'PRIVATE_MESSAGE' }],
    systemPrompt: 'PRIVATE_SYSTEM',
  }, { ...ctx, runId: 'run-1' })
  assert.deepEqual(beforeRunReturns, [undefined])
  await h.expectState(key, 'working', 'running')

  inst = h.sessionRow(key).instances[0]
  assert.equal(inst.metadata.workspace_root, '/workspace/openclaw-app')
  assert.equal(inst.metadata.model, 'anthropic/claude-sonnet-4-5')

  const beforeToolReturns = h.api.emit('before_tool_call', {
    toolName: 'exec',
    params: { command: 'echo PRIVATE_TOOL_PARAM' },
    runId: 'run-1',
    toolCallId: 'tc-1',
  }, { ...ctx, toolName: 'exec', toolCallId: 'tc-1' })
  assert.deepEqual(beforeToolReturns, [undefined])
  h.api.emit('after_tool_call', {
    toolName: 'exec',
    params: { command: 'echo PRIVATE_TOOL_PARAM' },
    result: 'PRIVATE_TOOL_RESULT',
    runId: 'run-1',
    toolCallId: 'tc-1',
    durationMs: 42,
  }, { ...ctx, toolName: 'exec', toolCallId: 'tc-1' })

  // Compaction transitions to working (compacting) and restores working (running)
  h.api.emit('before_compaction', { messageCount: 40, tokenCount: 90000 }, ctx)
  await h.expectState(key, 'working', 'compacting')

  // Reconnect during compaction must replay compacting state with shared: false and approval_state blind spot
  await h.reconnect()
  await h.expectState(key, 'working', 'compacting')
  inst = h.sessionRow(key).instances[0]
  assert.equal(inst.process.shared, false)
  assert.deepEqual(inst.blind_spots, ['approval_state'])

  h.api.emit('after_compaction', { messageCount: 12, tokenCount: 20000, compactedCount: 28 }, ctx)
  await h.expectState(key, 'working', 'running')

  // Normal completion -> finished (turn_completed)
  h.api.emit('agent_end', {
    runId: 'run-1',
    messages: [{ role: 'assistant', content: 'PRIVATE_ASSISTANT_TEXT' }],
    success: true,
    durationMs: 500,
  }, { ...ctx, runId: 'run-1' })
  await h.expectState(key, 'finished', 'turn_completed')

  // Run error -> error (without leaking raw error text)
  h.api.emit('before_agent_run', { prompt: 'PRIVATE_2', messages: [] }, { ...ctx, runId: 'run-2' })
  await h.expectState(key, 'working', 'running')
  h.api.emit('agent_end', {
    runId: 'run-2',
    messages: [],
    success: false,
    error: 'Upstream API failed: PRIVATE_ERROR_DETAIL',
  }, { ...ctx, runId: 'run-2' })
  await h.expectState(key, 'error')
  assert.equal(h.sessionRow(key).instances[0].error_message, undefined)

  // Abort via run_stopped + subsequent agent_end({ success: false }) -> idle (user_interrupted), NOT error
  h.api.emit('before_agent_run', { prompt: 'PRIVATE_3', messages: [] }, { ...ctx, runId: 'run-3' })
  await h.expectState(key, 'working', 'running')
  h.api.emit('run_stopped', {
    source: 'client',
    sessions: [{ agentId: 'main', sessionKey: key }],
    runIds: ['run-3'],
  }, { agentId: 'main', sessionKey: key })
  await h.expectState(key, 'idle', 'user_interrupted')
  h.api.emit('agent_end', {
    runId: 'run-3',
    messages: [],
    success: false,
    error: 'Run aborted: PRIVATE_ABORT_TEXT',
  }, { ...ctx, runId: 'run-3' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h.sessionRow(key).aggregated_state, 'idle')
  assert.equal(h.sessionRow(key).root_reason, 'user_interrupted')

  // Defensive abort via agent_end({ success: false, aborted: true }) without prior run_stopped
  h.api.emit('before_agent_run', { prompt: 'PRIVATE_4', messages: [] }, { ...ctx, runId: 'run-4' })
  await h.expectState(key, 'working', 'running')
  h.api.emit('agent_end', {
    runId: 'run-4',
    messages: [],
    success: false,
    aborted: true,
  }, { ...ctx, runId: 'run-4' })
  await h.expectState(key, 'idle', 'user_interrupted')

  // Malformed hook events must never throw or return non-undefined
  assert.deepEqual(h.api.emit('before_agent_run', null, undefined), [undefined])
  assert.deepEqual(h.api.emit('before_tool_call', undefined, null), [undefined])

  // Session exit -> lifecycle ended + graceful adapter.bye on shutdown
  h.api.emit('session_end', { sessionId: 'sess-local-1', sessionKey: key, messageCount: 8, reason: 'shutdown' }, {
    agentId: 'main',
    sessionId: 'sess-local-1',
    sessionKey: key,
  })
  await t.waitFor(() => assert.equal(h.sessionRow(key)?.instances[0].lifecycle, 'ended'))
  await t.waitFor(() => assert.equal(h.frames.at(-1)?.type, 'adapter.bye'))

  // Zero private content leak anywhere on the wire
  const serialized = JSON.stringify(h.frames)
  assert.doesNotMatch(serialized, /PRIVATE_/)
})

test('OpenClaw plugin activates for chat and terminal aliases and stays 100% silent for Gateway, non-local tui, agent, cron, non-TTY and disabled env', async t => {
  for (const argv of [
    ['node', '/usr/local/bin/openclaw', 'chat'],
    ['node', '/usr/local/bin/openclaw', 'terminal'],
    ['openclaw', '--profile', 'dev', 'tui', '--local'],
  ]) {
    const h = await setupPluginHarness(t, { argv })
    h.api.emit('session_start', { sessionId: 's1', sessionKey: 'agent:main:chat' }, { sessionId: 's1', sessionKey: 'agent:main:chat' })
    await h.expectState('agent:main:chat', 'idle', 'initialized')
  }

  const silentCases = [
    { name: 'gateway argv', argv: ['node', '/usr/local/bin/openclaw', 'gateway', 'run'], stdinIsTTY: true, stdoutIsTTY: true },
    { name: 'default gateway-backed tui without --local', argv: ['node', '/usr/local/bin/openclaw', 'tui'], stdinIsTTY: true, stdoutIsTTY: true },
    { name: 'openclaw agent one-shot', argv: ['node', '/usr/local/bin/openclaw', 'agent', '-m', 'hi'], stdinIsTTY: true, stdoutIsTTY: true },
    { name: 'openclaw agent --local one-shot', argv: ['node', '/usr/local/bin/openclaw', 'agent', '--local', '-m', 'hi'], stdinIsTTY: true, stdoutIsTTY: true },
    { name: 'openclaw cron', argv: ['node', '/usr/local/bin/openclaw', 'cron', 'run'], stdinIsTTY: true, stdoutIsTTY: true },
    { name: 'non-TTY stdin', argv: ['node', '/usr/local/bin/openclaw', 'tui', '--local'], stdinIsTTY: false, stdoutIsTTY: true },
    { name: 'non-TTY stdout', argv: ['node', '/usr/local/bin/openclaw', 'chat'], stdinIsTTY: true, stdoutIsTTY: false },
    { name: 'AGENT_MONITOR_DISABLED=1', argv: ['node', '/usr/local/bin/openclaw', 'chat'], stdinIsTTY: true, stdoutIsTTY: true, env: { AGENT_MONITOR_DISABLED: '1' } },
  ]

  for (const scenario of silentCases) {
    const h = await setupPluginHarness(t, scenario)
    h.api.emit('session_start', { sessionId: 's-silent', sessionKey: 'agent:main:silent' }, { sessionId: 's-silent', sessionKey: 'agent:main:silent' })
    h.api.emit('before_agent_run', { prompt: 'hello', messages: [] }, { sessionId: 's-silent', sessionKey: 'agent:main:silent', runId: 'r1' })
    h.api.emit('agent_end', { runId: 'r1', messages: [], success: true }, { sessionId: 's-silent', sessionKey: 'agent:main:silent', runId: 'r1' })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(h.frames.length, 0, `${scenario.name} must emit 0 frames`)
  }

  // Runtime gateway_start hook silences plugin completely with 0 frames emitted
  const gw = await setupPluginHarness(t, { argv: ['node', '/usr/local/bin/openclaw', 'chat'] })
  gw.api.emit('gateway_start', { port: 18789 }, {})
  gw.api.emit('session_start', { sessionId: 'gw-s1', sessionKey: 'agent:main:telegram' }, { sessionId: 'gw-s1', sessionKey: 'agent:main:telegram' })
  gw.api.emit('before_agent_run', { prompt: 'hi', messages: [] }, { sessionId: 'gw-s1', sessionKey: 'agent:main:telegram', runId: 'r-gw' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(gw.frames.length, 0, 'Plugin loaded in Gateway (gateway_start fired) must emit 0 frames')
})

test('OpenClaw plugin aggregates sessions_spawn subagents via explicit parent_instance_id and supports both targetSessionKey and childSessionKey', async t => {
  const h = await setupPluginHarness(t, { argv: ['node', '/usr/local/bin/openclaw', 'chat'] })
  const parentKey = 'agent:main:main'
  const childA = 'agent:main:subagent:researcher'
  const childB = 'agent:main:subagent:verifier'

  h.api.emit('session_start', { sessionId: 'parent-1', sessionKey: parentKey }, { sessionId: 'parent-1', sessionKey: parentKey })
  await h.expectState(parentKey, 'idle', 'initialized')

  // Defensive model_call_started transitions to working even if before_agent_run did not fire
  h.api.emit('model_call_started', {
    runId: 'run-parent-1',
    callId: 'call-1',
    sessionKey: parentKey,
    provider: 'openai',
    model: 'gpt-5',
  }, { sessionKey: parentKey, runId: 'run-parent-1' })
  await h.expectState(parentKey, 'working', 'running')
  assert.equal(h.sessionRow(parentKey).instances[0].metadata.model, 'openai/gpt-5')

  // Spawn child A using standard event.childSessionKey + ctx.requesterSessionKey
  h.api.emit('subagent_spawned', {
    runId: 'sub-run-a',
    childSessionKey: childA,
    agentId: 'researcher',
    label: 'Investigate schema',
    mode: 'run',
    threadRequested: false,
    resolvedProvider: 'anthropic',
    resolvedModel: 'claude-haiku',
  }, {
    runId: 'sub-run-a',
    childSessionKey: childA,
    requesterSessionKey: parentKey,
  })

  // Spawn child B using alternate event.targetSessionKey + event.parentSessionKey
  h.api.emit('subagent_spawned', {
    runId: 'sub-run-b',
    targetSessionKey: childB,
    parentSessionKey: parentKey,
    agentId: 'verifier',
    mode: 'run',
    threadRequested: false,
  }, {
    runId: 'sub-run-b',
  })

  await t.waitFor(() => {
    const row = h.sessionRow(parentKey)
    assert.equal(row?.instances.length, 3)
  })
  assert.equal(h.sessionRow(childA), undefined, 'Child A must aggregate under parent session')
  assert.equal(h.sessionRow(childB), undefined, 'Child B must aggregate under parent session')

  const findInst = id => h.sessionRow(parentKey).instances.find(i => i.instance_id === 'openclaw:' + id)
  const findStartFrame = id => h.frames.find(f => f.type === 'instance.started' && f.instance_id === 'openclaw:' + id)
  assert.equal(findInst(childA).parent_instance_id, 'openclaw:' + parentKey)
  assert.equal(findStartFrame(childA)?.payload.topology.link_confidence, 'explicit')
  assert.equal(findInst(childA).primary_state, 'working')
  assert.equal(findInst(childA).process.shared, false)
  assert.deepEqual(findInst(childA).blind_spots, ['approval_state'])
  assert.equal(findInst(childA).metadata.title, 'Investigate schema')
  assert.equal(findInst(childA).metadata.model, 'anthropic/claude-haiku')

  assert.equal(findInst(childB).parent_instance_id, 'openclaw:' + parentKey)
  assert.equal(findStartFrame(childB)?.payload.topology.link_confidence, 'explicit')
  assert.equal(findInst(childB).primary_state, 'working')

  // Reconnect preserves subagent topology & working aggregation
  await h.reconnect()
  await t.waitFor(() => assert.equal(h.sessionRow(parentKey)?.instances.length, 3))
  assert.equal(findInst(childA).parent_instance_id, 'openclaw:' + parentKey)

  // End child A cleanly using event.targetSessionKey
  h.api.emit('subagent_ended', {
    targetSessionKey: childA,
    targetKind: 'subagent',
    reason: 'completed',
    outcome: 'ok',
    runId: 'sub-run-a',
  }, { requesterSessionKey: parentKey })
  await t.waitFor(() => {
    const instA = findInst(childA)
    assert.equal(instA?.lifecycle, 'ended')
    assert.equal(instA?.primary_state, 'finished')
    assert.equal(instA?.reason, 'exited')
  })

  // End child B with error using event.childSessionKey (defensive alias)
  h.api.emit('subagent_ended', {
    childSessionKey: childB,
    targetKind: 'subagent',
    reason: 'failed',
    outcome: 'error',
    error: 'PRIVATE_SUBAGENT_ERROR',
    runId: 'sub-run-b',
  }, { requesterSessionKey: parentKey })
  await t.waitFor(() => {
    const instB = findInst(childB)
    assert.equal(instB?.lifecycle, 'ended')
    assert.equal(instB?.primary_state, 'error')
  })
  assert.doesNotMatch(JSON.stringify(h.frames), /PRIVATE_SUBAGENT_ERROR/)
})

test('OpenClaw plugin streams schema-valid snapshots end-to-end through serve() over real UDS', async t => {
  const dir = mkdtempSync('/tmp/am-oc-serve-')
  const socketPath = join(dir, 'ingest.sock')
  const parentInput = new PassThrough()
  const output = new PassThrough()
  const lines = createInterface({ input: output })[Symbol.asyncIterator]()
  const serving = serve({ path: socketPath, parentInput, output })
  const snapshots = []
  let closePlugin

  t.after(async () => {
    await closePlugin?.()
    parentInput.end()
    await serving
    output.end()
    rmSync(dir, { recursive: true, force: true })
  })

  const first = JSON.parse((await lines.next()).value)
  assert.ok(validReadModel(first))
  assert.deepEqual(first.sessions, [])

  const mod = await import(PLUGIN_ENTRY)
  const api = createHostApi()
  mod.register(api, {
    socketPath,
    env: { AGENT_MONITOR_SOCKET: socketPath, AGENT_MONITOR_DISABLED: '' },
    argv: ['node', '/usr/local/bin/openclaw', 'tui', '--local'],
    stdinIsTTY: true,
    stdoutIsTTY: true,
    cwd: '/workspace/demo',
    onCleanup(fn) { closePlugin = fn },
  })

  async function nextSnapshotMatching(predicate) {
    while (true) {
      const { value, done } = await lines.next()
      assert.equal(done, false, 'serve() stream ended unexpectedly')
      const snap = JSON.parse(value)
      assert.ok(validReadModel(snap))
      snapshots.push(snap)
      if (predicate(snap)) return snap
    }
  }

  const key = 'agent:main:serve-check'
  api.emit('session_start', { sessionId: 's-serve', sessionKey: key }, { sessionId: 's-serve', sessionKey: key })
  api.emit('before_agent_run', { prompt: 'PRIVATE_PROMPT', messages: [] }, { sessionId: 's-serve', sessionKey: key, runId: 'r-1' })

  const workingSnap = await nextSnapshotMatching(s =>
    s.sessions.some(row => row.session_id === 'openclaw:' + key && row.aggregated_state === 'working'),
  )
  const session = workingSnap.sessions.find(row => row.session_id === 'openclaw:' + key)
  assert.equal(session.harness, 'openclaw')
  assert.equal(session.instances[0].process.shared, false)
  assert.deepEqual(session.instances[0].blind_spots, ['approval_state'])

  api.emit('agent_end', { runId: 'r-1', messages: [], success: true }, { sessionId: 's-serve', sessionKey: key, runId: 'r-1' })
  const finishedSnap = await nextSnapshotMatching(s =>
    s.sessions.some(row => row.session_id === 'openclaw:' + key && row.aggregated_state === 'finished'),
  )
  assert.equal(finishedSnap.sessions.find(row => row.session_id === 'openclaw:' + key).root_reason, 'turn_completed')
  assert.doesNotMatch(JSON.stringify(snapshots), /PRIVATE_PROMPT/)
})

test('OpenClaw plugin UTF-8 truncates oversized title, model, and tool_name with truncated=true instead of dropping them (H3)', async t => {
  const h = await setupPluginHarness(t)
  const key = 'agent:main:oversized'
  const longTitle = '标题'.repeat(200) // 1200 UTF-8 bytes (> 512)
  const longModel = 'm'.repeat(200)    // > 128 bytes
  const longTool = '工具_' + 'x'.repeat(200) // > 128 bytes

  h.api.emit('session_start', {
    sessionId: 's-over',
    sessionKey: key,
    title: longTitle,
    provider: 'anthropic',
    model: longModel,
  }, {
    sessionId: 's-over',
    sessionKey: key,
    modelProviderId: 'anthropic',
    modelId: longModel,
  })
  h.api.emit('before_agent_run', { prompt: 'hi', messages: [] }, { sessionId: 's-over', sessionKey: key, runId: 'run-over' })
  h.api.emit('before_tool_call', { toolName: longTool, runId: 'run-over' }, { sessionId: 's-over', sessionKey: key, toolName: longTool })

  await t.waitFor(() => {
    assert.ok(h.frames.some(f => f.type === 'turn.activity' && f.instance_id === 'openclaw:' + key))
  })

  const started = h.frames.find(f => f.type === 'instance.started' && f.instance_id === 'openclaw:' + key)
  assert.ok(started)
  assert.equal(started.truncated, true, 'Oversized title/model must be UTF-8 truncated with truncated=true')
  assert.ok(started.payload.metadata.title?.endsWith('…'))
  assert.ok(Buffer.byteLength(started.payload.metadata.title) <= 512)
  assert.ok(started.payload.metadata.model?.endsWith('…'))
  assert.ok(Buffer.byteLength(started.payload.metadata.model) <= 128)

  const activity = h.frames.find(f => f.type === 'turn.activity' && f.instance_id === 'openclaw:' + key)
  assert.ok(activity)
  assert.equal(activity.truncated, true, 'Oversized tool_name must be UTF-8 truncated with truncated=true')
  assert.ok(activity.payload.tool_name?.endsWith('…'))
  assert.ok(Buffer.byteLength(activity.payload.tool_name) <= 128)
})

test('OpenClaw plugin session_end recursively ends active child subagents and closes channel on shutdown (F10)', async t => {
  const h = await setupPluginHarness(t)
  const rootKey = 'agent:main:root-shutdown'
  const childKey = 'agent:main:subagent:child-1'
  const grandChildKey = 'agent:main:subagent:grandchild-1'

  h.api.emit('session_start', { sessionId: 'root-s', sessionKey: rootKey }, { sessionId: 'root-s', sessionKey: rootKey })
  h.api.emit('subagent_spawned', { childSessionKey: childKey, runId: 'r-c1' }, { requesterSessionKey: rootKey })
  h.api.emit('subagent_spawned', { childSessionKey: grandChildKey, runId: 'r-gc1' }, { requesterSessionKey: childKey })

  await t.waitFor(() => {
    assert.equal(h.sessionRow(rootKey)?.instances.length, 3)
  })

  // Root exits via shutdown while child & grandchild are still running
  h.api.emit('session_end', { sessionId: 'root-s', sessionKey: rootKey, reason: 'shutdown' }, { sessionId: 'root-s', sessionKey: rootKey })

  await t.waitFor(() => {
    assert.equal(h.frames.at(-1)?.type, 'adapter.bye', 'Channel must close with adapter.bye once children and root are ended')
  })

  const endedIds = h.frames.filter(f => f.type === 'instance.ended').map(f => f.instance_id)
  assert.ok(endedIds.includes('openclaw:' + grandChildKey), 'Grandchild subagent must emit instance.ended')
  assert.ok(endedIds.includes('openclaw:' + childKey), 'Child subagent must emit instance.ended')
  assert.ok(endedIds.includes('openclaw:' + rootKey), 'Root session must emit instance.ended')
  const row = h.sessionRow(rootKey)
  assert.ok(row.instances.every(i => i.lifecycle === 'ended'))
})
