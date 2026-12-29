import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MonitorCore } from '../src/core.js'
import { serve } from '../src/host.js'
import { probeProcess } from '../src/process.js'
import { readFrame, validFrame, validReadModel } from '../src/schema.js'
import { applyPlan, planSetup } from '../src/setup/index.js'
import { listen } from '../src/transport.js'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

async function installHermesPlugin(t) {
  const homeDir = await mkdtemp('/tmp/am-hermes-home-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const hermesHome = join(homeDir, '.hermes')
  const plan = await planSetup({
    homeDir,
    env: { HOME: homeDir, HERMES_HOME: hermesHome },
    repoDir: REPO_ROOT,
    harnesses: ['hermes'],
  })
  await applyPlan(plan)
  return {
    homeDir,
    hermesHome,
    pluginInit: join(hermesHome, 'plugins', 'agent-monitor', '__init__.py'),
  }
}

async function createUdsMonitor(t) {
  const dir = await mkdtemp('/tmp/am-hermes-sock-')
  const socketPath = join(dir, 'ingest.sock')
  const frames = []
  const errors = []
  const core = new MonitorCore()
  let endpoint

  async function open() {
    endpoint = await listen({
      ingest(raw, connId) {
        const res = readFrame(raw)
        if (res.error) {
          errors.push(res.error)
          return
        }
        frames.push(res.frame)
        core.ingest(res.frame, connId)
      },
      eof(connId) {
        core.eof(connId)
      },
      record(err) {
        errors.push(err)
      },
    }, { path: socketPath })
  }

  async function close() {
    await endpoint?.close()
    endpoint = undefined
  }

  t.after(async () => {
    await close()
    await rm(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
    assert.ok(frames.every(f => validFrame(f)), 'All emitted frames must pass validFrame')
    assert.ok(validReadModel(core.snapshot()), 'MonitorCore snapshot must pass validReadModel')
  })

  await open()
  return { socketPath, frames, core, open, close }
}

function runPythonScript(script, { env = {}, cwd = REPO_ROOT } = {}) {
  return new Promise((resolve, reject) => {
    // -I (isolated mode) prevents user site-packages and PYTHONPATH so zero third-party deps can load.
    const child = spawn('python3', ['-I', '-c', script], {
      cwd,
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      resolve({ code, pid: child.pid, stdout, stderr })
    })
  })
}

test('Hermes pure-stdlib plugin emits schema-valid multi-turn lifecycle, clarify HITL, approval_state blind spot, exclusive PID, and zero content leaks over real UDS', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  const script = `
import importlib.util, json, os, sys, time

class FakeCtx:
    def __init__(self):
        self.hooks = {}
        self.unload_cbs = []
    def process_role(self):
        return "cli"
    def current_cron_execution(self):
        return None
    def register_hook(self, name, cb, **kwargs):
        self.hooks.setdefault(name, []).append(cb)
    def on_unload(self, cb):
        self.unload_cbs.append(cb)
    def fire(self, name, **kwargs):
        results = []
        for cb in self.hooks.get(name, []):
            results.append(cb(**kwargs))
        return results
    def unload(self):
        for cb in list(self.unload_cbs):
            cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ctx = FakeCtx()
assert mod.register(ctx) is None

# Turn 1: start -> working -> regular tool (no approval guess) -> clarify HITL -> finish
assert all(r is None for r in ctx.fire("on_session_start", session_id="sess-1", model="claude-sonnet-4", platform="cli", title="Hermes Feature Work"))
time.sleep(0.05)
assert all(r is None for r in ctx.fire("pre_llm_call", session_id="sess-1", turn_id="t1", user_message="TOP_SECRET_USER_PROMPT", model="claude-sonnet-4", platform="cli"))
assert all(r is None for r in ctx.fire("pre_tool_call", session_id="sess-1", tool_name="terminal", tool_call_id="tc-1", args={"command": "rm -rf /tmp/SECRET_ARG"}))
assert all(r is None for r in ctx.fire("post_tool_call", session_id="sess-1", tool_name="terminal", tool_call_id="tc-1", result="SECRET_TOOL_OUTPUT", status="ok"))

assert all(r is None for r in ctx.fire("pre_tool_call", session_id="sess-1", tool_name="clarify", tool_call_id="tc-clarify", args={"questions": [{"question": "SECRET_QUESTION_BODY"}]}))
time.sleep(0.05)
assert all(r is None for r in ctx.fire("post_tool_call", session_id="sess-1", tool_name="clarify", tool_call_id="tc-clarify", result="SECRET_ANSWER", status="ok"))
assert all(r is None for r in ctx.fire("post_llm_call", session_id="sess-1", turn_id="t1", assistant_response="SECRET_ASSISTANT_REPLY", platform="cli"))
assert all(r is None for r in ctx.fire("on_session_end", session_id="sess-1", completed=True, failed=False, interrupted=False, turn_exit_reason="completed", platform="cli"))

# Turn 2: interrupted -> idle (user_interrupted)
assert all(r is None for r in ctx.fire("pre_llm_call", session_id="sess-1", turn_id="t2", user_message="SECRET_T2", platform="cli"))
assert all(r is None for r in ctx.fire("on_session_end", session_id="sess-1", completed=False, failed=False, interrupted=True, turn_exit_reason="interrupted", platform="cli"))

# Turn 3: error -> error (api_error)
assert all(r is None for r in ctx.fire("pre_llm_call", session_id="sess-1", turn_id="t3", user_message="SECRET_T3", platform="cli"))
assert all(r is None for r in ctx.fire("on_session_end", session_id="sess-1", completed=False, failed=True, interrupted=False, turn_exit_reason="api_error", error="SECRET_ERROR_BODY", platform="cli"))

# Turn 4: recover -> finalize -> unload
assert all(r is None for r in ctx.fire("pre_llm_call", session_id="sess-1", turn_id="t4", user_message="SECRET_T4", platform="cli"))
assert all(r is None for r in ctx.fire("on_session_finalize", session_id="sess-1", platform="cli"))
ctx.unload()
print(json.dumps({"pid": os.getpid()}))
`

  const result = await runPythonScript(script, {
    env: {
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: monitor.socketPath,
      AGENT_MONITOR_DISABLED: '',
      HERMES_INTERACTIVE: '1',
    },
  })
  assert.equal(result.code, 0, result.stderr)
  const { pid } = JSON.parse(result.stdout.trim())

  await t.waitFor(() => {
    assert.equal(monitor.frames.at(-1)?.type, 'adapter.bye')
  })

  // Verify sequence of semantic events and protocol invariants
  const hello = monitor.frames.find(f => f.type === 'adapter.hello')
  assert.ok(hello, 'Expected adapter.hello')
  assert.equal(hello.harness, 'hermes')
  assert.equal(hello.source_kind, 'extension')
  assert.deepEqual(hello.payload.default_blind_spots, ['approval_state'])

  const started = monitor.frames.find(f => f.type === 'instance.started')
  assert.ok(started, 'Expected instance.started')
  assert.equal(started.instance_id, 'hermes:sess-1')
  assert.equal(started.payload.process.pid, pid)
  assert.equal(started.payload.process.shared, false)
  assert.equal(started.payload.metadata.title, 'Hermes Feature Work')
  assert.equal(started.payload.metadata.model, 'claude-sonnet-4')
  assert.ok(started.payload.metadata.cwd)
  assert.ok(started.payload.blind_spots.includes('approval_state'))

  const instanceFrames = monitor.frames.filter(f => f.instance_id === 'hermes:sess-1')
  assert.deepEqual(instanceFrames.map(f => f.type), [
    'instance.started',
    'turn.started',     // t1
    'turn.activity',    // terminal
    'hitl.requested',   // clarify
    'hitl.resolved',    // clarify resolved
    'turn.ended',       // t1 completed (no duplicate from on_session_end!)
    'turn.started',     // t2
    'turn.interrupted', // t2 interrupted
    'turn.started',     // t3
    'error.occurred',   // t3 api_error
    'turn.started',     // t4
    'instance.ended',   // finalize
  ])

  const hitlReq = instanceFrames.find(f => f.type === 'hitl.requested')
  assert.equal(hitlReq.payload.kind, 'user_question')
  assert.equal(hitlReq.payload.tool_name, 'clarify')
  // Never guesses permission_approval for terminal tool
  assert.equal(instanceFrames.some(f => f.type === 'hitl.requested' && f.payload.kind === 'permission_approval'), false)

  const errFrame = instanceFrames.find(f => f.type === 'error.occurred')
  assert.equal(errFrame.payload.kind, 'api_error')
  assert.equal(errFrame.payload.fatal, false)

  const endFrame = instanceFrames.find(f => f.type === 'instance.ended')
  assert.equal(endFrame.payload.reason, 'exited')

  // Replay exact frame trace step-by-step into fresh MonitorCore to assert every canonical state transition
  const replay = new MonitorCore()
  const states = []
  for (const frame of monitor.frames) {
    replay.ingest(frame, 'conn-1')
    const snap = replay.snapshot()
    assert.ok(validReadModel(snap))
    const session = snap.sessions.find(s => s.session_id === 'hermes:sess-1')
    if (session && frame.instance_id === 'hermes:sess-1') {
      const inst = session.instances[0]
      states.push(`${inst.primary_state}:${inst.reason}:${inst.lifecycle}`)
    }
  }
  assert.deepEqual(states, [
    'idle:initialized:alive',
    'working:running:alive',
    'working:running:alive',
    'waiting_input:user_question:alive',
    'working:running:alive',
    'finished:turn_completed:alive',
    'working:running:alive',
    'idle:user_interrupted:alive',
    'working:running:alive',
    'error:api_error:alive',
    'working:running:alive',
    'finished:exited:ended',
  ])

  // Final snapshot preserves blind_spots and process.shared === false
  const finalSession = monitor.core.snapshot().sessions.find(s => s.session_id === 'hermes:sess-1')
  assert.ok(finalSession)
  assert.equal(finalSession.harness, 'hermes')
  assert.equal(finalSession.instances[0].process.shared, false)
  assert.ok(finalSession.instances[0].blind_spots.includes('approval_state'))

  // Strict zero content leak check across every single frame on the wire
  const wireText = JSON.stringify(monitor.frames)
  assert.doesNotMatch(wireText, /SECRET|TOP_SECRET/)
})

test('Hermes plugin aggregates delegate_task subagents via explicit parent_instance_id without leaking goals or summaries', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  const script = `
import importlib.util, time

class FakeCtx:
    def __init__(self):
        self.hooks = {}
        self.unload_cbs = []
    def process_role(self):
        return "tui"
    def register_hook(self, name, cb, **kwargs):
        self.hooks.setdefault(name, []).append(cb)
    def on_unload(self, cb):
        self.unload_cbs.append(cb)
    def fire(self, name, **kwargs):
        for cb in self.hooks.get(name, []):
            assert cb(**kwargs) is None
    def unload(self):
        for cb in list(self.unload_cbs):
            cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FakeCtx()
mod.register(ctx)

ctx.fire("on_session_open", session_id="main", platform="tui", reason="startup")
ctx.fire("pre_llm_call", session_id="main", turn_id="t1", model="claude-sonnet-4", platform="tui")
ctx.fire("pre_tool_call", session_id="main", tool_name="delegate_task", tool_call_id="del-1", args={"goal": "SECRET_DELEGATE_ARG"})

# Child 1 with child_session_id -> triggers clarify inside child, then finishes cleanly
ctx.fire("subagent_start", parent_session_id="main", parent_turn_id="t1", child_session_id="child-1", child_subagent_id="sa-1", child_role="researcher", child_goal="SECRET_CHILD_GOAL_1")
ctx.fire("pre_llm_call", session_id="child-1", parent_session_id="main", turn_id="ct1", platform="tui")
ctx.fire("pre_tool_call", session_id="child-1", tool_name="clarify", tool_call_id="c-clarify", args={"questions": [{"question": "SECRET_CHILD_QUESTION"}]})
ctx.fire("post_tool_call", session_id="child-1", tool_name="clarify", tool_call_id="c-clarify", status="ok")
ctx.fire("on_session_end", session_id="child-1", completed=True, failed=False, interrupted=False, turn_exit_reason="completed", platform="tui")
ctx.fire("subagent_stop", parent_session_id="main", parent_turn_id="t1", child_session_id="child-1", child_role="researcher", child_summary="SECRET_CHILD_SUMMARY_1", child_status="completed")

# Child 2 without child_session_id (only child_subagent_id) -> fails
ctx.fire("subagent_start", parent_session_id="main", parent_turn_id="t1", child_session_id=None, child_subagent_id="sa-2", child_role="verifier", child_goal="SECRET_CHILD_GOAL_2")
ctx.fire("subagent_stop", parent_session_id="main", parent_turn_id="t1", child_session_id=None, child_subagent_id="sa-2", child_summary="SECRET_CHILD_SUMMARY_2", child_status="failed")

ctx.fire("post_tool_call", session_id="main", tool_name="delegate_task", tool_call_id="del-1", status="ok")
ctx.fire("on_session_end", session_id="main", completed=True, failed=False, interrupted=False, turn_exit_reason="completed", platform="tui")
time.sleep(0.05)
ctx.unload()
`

  const res = await runPythonScript(script, {
    env: {
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: monitor.socketPath,
      AGENT_MONITOR_DISABLED: '',
      // Note: stdin/stdout are piped (non-TTY), proving role="tui" works without TTY!
    },
  })
  assert.equal(res.code, 0, res.stderr)

  await t.waitFor(() => assert.equal(monitor.frames.at(-1)?.type, 'adapter.bye'))

  // Replay step-by-step to verify child aggregation, waiting_input bubble-up, and explicit parent_instance_id
  const replay = new MonitorCore()
  let sawChildClarifyBubbleUp = false
  for (const frame of monitor.frames) {
    replay.ingest(frame, 'conn-1')
    const snap = replay.snapshot()
    assert.ok(validReadModel(snap))
    const main = snap.sessions.find(s => s.session_id === 'hermes:main')
    if (main && frame.instance_id === 'hermes:child-1' && frame.type === 'hitl.requested') {
      assert.equal(snap.sessions.length, 1, 'Child subagent must aggregate into parent session, not split')
      assert.equal(main.aggregated_state, 'waiting_input')
      assert.ok(main.attention_instances.includes('hermes:child-1'))
      sawChildClarifyBubbleUp = true
    }
  }
  assert.equal(sawChildClarifyBubbleUp, true)

  const snap = monitor.core.snapshot()
  assert.equal(snap.sessions.length, 1)
  const mainSession = snap.sessions[0]
  assert.equal(mainSession.session_id, 'hermes:main')
  assert.equal(mainSession.instances.length, 3)

  const child1 = mainSession.instances.find(i => i.instance_id === 'hermes:child-1')
  const child2 = mainSession.instances.find(i => i.instance_id === 'hermes:subagent:sa-2')
  assert.equal(child1?.parent_instance_id, 'hermes:main')
  assert.equal(child1?.role, 'subagent')
  assert.equal(child1?.member_name, 'researcher')
  assert.equal(child1?.lifecycle, 'ended')
  assert.equal(child2?.parent_instance_id, 'hermes:main')
  assert.equal(child2?.primary_state, 'error')
  assert.equal(child2?.lifecycle, 'ended')

  assert.doesNotMatch(JSON.stringify(monitor.frames), /SECRET_/)
})

test('Hermes plugin reconnects preserving clarify blocker and epoch, matches live probeProcess, isolates exceptions, and streams through serve()', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  // Spawn an interactive Python driver controlled via stdin lines so we can probe live PID & cycle UDS server
  const driverScript = `
import importlib.util, json, os, sys

class FlakyCtx:
    def __init__(self):
        self.hooks = {}
        self.unload_cbs = []
        self.throw_cron = False
    def process_role(self):
        return "cli"
    def current_cron_execution(self):
        if self.throw_cron:
            raise RuntimeError("boom in cron probe")
        return None
    def register_hook(self, name, cb, **kwargs):
        self.hooks.setdefault(name, []).append(cb)
    def on_unload(self, cb):
        self.unload_cbs.append(cb)
    def fire(self, name, **kwargs):
        for cb in self.hooks.get(name, []):
            res = cb(**kwargs)
            assert res is None, f"Hook {name} returned non-None: {res!r}"
    def unload(self):
        for cb in list(self.unload_cbs):
            cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FlakyCtx()
mod.register(ctx)

print(json.dumps({"ready": True, "pid": os.getpid()}), flush=True)
for line in sys.stdin:
    cmd = json.loads(line)
    op = cmd["op"]
    if op == "fire":
        ctx.fire(cmd["hook"], **cmd.get("kwargs", {}))
    elif op == "throw_cron":
        ctx.throw_cron = cmd["value"]
    elif op == "bad_pre_tool":
        # Non-serializable object & weird types must NEVER raise out of fail-closed pre_tool_call
        ctx.fire("pre_tool_call", session_id=12345, tool_name=object(), tool_call_id=object(), args={"bad": object()})
    elif op == "unload":
        ctx.unload()
        break
    print(json.dumps({"ok": op}), flush=True)
`

  const child = spawn('python3', ['-I', '-c', driverScript], {
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: monitor.socketPath,
      AGENT_MONITOR_DISABLED: '',
      HERMES_INTERACTIVE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const outLines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(() => {
    try { child.kill('SIGKILL') } catch {}
  })

  const ready = JSON.parse((await outLines.next()).value)
  assert.equal(ready.ready, true)
  const sendCmd = async payload => {
    child.stdin.write(`${JSON.stringify(payload)}\n`)
    const reply = JSON.parse((await outLines.next()).value)
    assert.equal(reply.ok, payload.op)
  }

  // Start session, verify pre_tool_call + on_tool_start deduplication, and trigger clarify
  await sendCmd({ op: 'fire', hook: 'on_session_start', kwargs: { session_id: 'live-1', model: 'gpt-5', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'pre_llm_call', kwargs: { session_id: 'live-1', turn_id: 't1', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'live-1', tool_name: 'read_file', tool_call_id: 'dup-1' } })
  await sendCmd({ op: 'fire', hook: 'on_tool_start', kwargs: { session_id: 'live-1', tool_name: 'read_file', tool_call_id: 'dup-1' } })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'live-1', tool_name: 'clarify', tool_call_id: 'ask-1' } })
  await sendCmd({ op: 'fire', hook: 'on_tool_start', kwargs: { session_id: 'live-1', tool_name: 'clarify', tool_call_id: 'ask-1' } })

  // Wait until clarify hitl.requested lands on UDS
  await t.waitFor(() => assert.equal(monitor.frames.at(-1)?.type, 'hitl.requested'))
  const startFrame = monitor.frames.find(f => f.type === 'instance.started')
  assert.equal(startFrame.payload.process.pid, ready.pid)
  assert.equal(startFrame.payload.process.shared, false)
  // Verify real probeProcess confirms live Python process matches reported started_at!
  assert.equal(probeProcess(startFrame.payload.process), true)

  // Verify pre_tool_call + on_tool_start deduplicated both read_file and clarify
  assert.equal(monitor.frames.filter(f => f.type === 'turn.activity').length, 1)
  assert.equal(monitor.frames.filter(f => f.type === 'hitl.requested').length, 1)

  // Exception isolation: malformed kwargs & throwing ctx helper never raise
  await sendCmd({ op: 'bad_pre_tool' })
  await sendCmd({ op: 'throw_cron', value: true })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'live-1', tool_name: 'bash', tool_call_id: 'after-cron-err' } })
  await sendCmd({ op: 'throw_cron', value: false })

  // Reconnect test: close UDS server, reopen it, verify reconnect replays waiting_input snapshot with same epoch & higher seq
  const originalHello = monitor.frames.find(f => f.type === 'adapter.hello')
  const prevCount = monitor.frames.length
  const maxSeqBefore = Math.max(...monitor.frames.map(f => f.seq))
  await monitor.close()
  await monitor.open()

  await t.waitFor(() => {
    const newFrames = monitor.frames.slice(prevCount)
    assert.ok(newFrames.some(f => f.type === 'adapter.sync_end'))
  })

  const reconnected = monitor.frames.slice(prevCount)
  const reHello = reconnected.find(f => f.type === 'adapter.hello')
  const reSyncStart = reconnected.find(f => f.type === 'adapter.sync_start')
  const reSnap = reconnected.find(f => f.type === 'state.snapshot')
  assert.equal(reHello.payload.adapter_epoch, originalHello.payload.adapter_epoch)
  assert.ok(reHello.seq > maxSeqBefore)
  assert.equal(reSyncStart.payload.reason, 'reconnect')
  assert.equal(reSnap.instance_id, 'hermes:live-1')
  assert.equal(reSnap.payload.primary_state, 'waiting_input')
  assert.equal(reSnap.payload.pending_blockers.length, 1)
  assert.equal(reSnap.payload.pending_blockers[0].kind, 'user_question')
  assert.ok(reSnap.payload.blind_spots.includes('approval_state'))

  // agent_loop_stopped + on_session_reset keeps channel open for next session, then legacy on_session_end closes it
  await sendCmd({ op: 'fire', hook: 'agent_loop_stopped', kwargs: { session_id: 'live-1', platform: 'cli', reason: 'user_stop' } })
  await sendCmd({ op: 'fire', hook: 'on_session_reset', kwargs: { session_id: 'live-1', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'on_session_start', kwargs: { session_id: 'live-2', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'on_session_end', kwargs: { session_id: 'live-2', platform: 'cli' } })
  child.stdin.write(`${JSON.stringify({ op: 'unload' })}\n`)

  await new Promise(resolve => child.once('close', resolve))
  assert.equal(stderr, '')
  await t.waitFor(() => assert.equal(monitor.frames.at(-1)?.type, 'adapter.bye'))

  const endedIds = monitor.frames.filter(f => f.type === 'instance.ended').map(f => f.instance_id)
  assert.deepEqual(endedIds, ['hermes:live-1', 'hermes:live-2'])

  // End-to-end real serve() NDJSON check
  const serveDir = await mkdtemp('/tmp/am-hermes-serve-')
  const serveSock = join(serveDir, 'ingest.sock')
  const parentInput = new PassThrough()
  const output = new PassThrough()
  const serveLines = createInterface({ input: output })[Symbol.asyncIterator]()
  const serving = serve({ path: serveSock, parentInput, output })
  t.after(async () => {
    parentInput.end()
    await serving
    output.end()
    await rm(serveDir, { recursive: true, force: true })
  })

  // Drain initial empty snapshot from serve()
  const initialSnap = JSON.parse((await serveLines.next()).value)
  assert.ok(validReadModel(initialSnap))
  assert.equal(initialSnap.sessions.length, 0)

  const serveScript = `
import importlib.util, time
class Ctx:
    def __init__(self): self.h = {}; self.u = []
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = Ctx()
mod.register(ctx)
for cb in ctx.h.get("on_session_start", []): cb(session_id="serve-1", model="claude-sonnet-4", platform="tui")
for cb in ctx.h.get("pre_llm_call", []): cb(session_id="serve-1", turn_id="t1", platform="tui")
time.sleep(0.1)
for cb in ctx.u: cb()
`
  const serveRes = await runPythonScript(serveScript, {
    env: {
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: serveSock,
      AGENT_MONITOR_DISABLED: '',
      HERMES_GATEWAY_SESSION: '1',
    },
  })
  assert.equal(serveRes.code, 0, serveRes.stderr)

  let sawWorkingHermes = false
  for (let i = 0; i < 12; i++) {
    const nextLine = await serveLines.next()
    if (nextLine.done) break
    const snap = JSON.parse(nextLine.value)
    assert.ok(validReadModel(snap))
    const session = snap.sessions.find(s => s.session_id === 'hermes:serve-1')
    if (session?.aggregated_state === 'working') {
      assert.equal(session.harness, 'hermes')
      assert.equal(session.instances[0].process.shared, false)
      assert.ok(session.instances[0].blind_spots.includes('approval_state'))
      sawWorkingHermes = true
      break
    }
  }
  assert.equal(sawWorkingHermes, true)
})

test('Hermes plugin stays completely silent (zero frames) in gateway, serve, worker, cron, one-shot CLI, non-TTY, disabled, and IM platform contexts', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  const silentCases = [
    { name: 'AGENT_MONITOR_DISABLED=1', env: { AGENT_MONITOR_DISABLED: '1', HERMES_INTERACTIVE: '1' } },
    { name: '_HERMES_GATEWAY=1', env: { _HERMES_GATEWAY: '1', HERMES_INTERACTIVE: '1' } },
    { name: 'HERMES_KANBAN_TASK', env: { HERMES_KANBAN_TASK: 'task-42', HERMES_INTERACTIVE: '1' } },
    { name: 'role=gateway', role: 'gateway', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'role=serve', role: 'serve', env: { HERMES_GATEWAY_SESSION: '1' } },
    { name: 'role=worker', role: 'worker', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv gateway', argv: ['hermes', 'gateway', 'run'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv serve', argv: ['hermes', 'serve'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv cron', argv: ['hermes', 'cron', 'run'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'cron execution ctx', cron: true, env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv chat -q', argv: ['hermes', 'chat', '-q', 'summarize'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv --query=', argv: ['hermes', '--query=hello'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv --query-file', argv: ['hermes', '--query-file', 'prompt.txt'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv -z', argv: ['hermes', '-z'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv --oneshot', argv: ['hermes', '--oneshot'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'argv --source tool', argv: ['hermes', '--source', 'tool'], env: { HERMES_INTERACTIVE: '1' } },
    { name: 'non-TTY without interactive/tui env', env: {} },
    { name: 'IM platform telegram', platform: 'telegram', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'IM platform discord', platform: 'discord', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'IM platform slack', platform: 'slack', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'IM platform whatsapp', platform: 'whatsapp', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'IM platform cron', platform: 'cron', env: { HERMES_INTERACTIVE: '1' } },
    { name: 'IM platform webhook', platform: 'webhook', env: { HERMES_INTERACTIVE: '1' } },
  ]

  for (const sc of silentCases) {
    const script = `
import importlib.util, sys
${sc.argv ? `sys.argv = ${JSON.stringify(sc.argv)}` : ''}
class Ctx:
    def __init__(self): self.h = {}; self.u = []
    def process_role(self): return ${JSON.stringify(sc.role ?? 'cli')}
    def current_cron_execution(self): return ${sc.cron ? '{"job": "nightly"}' : 'None'}
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = Ctx()
mod.register(ctx)
plat = ${JSON.stringify(sc.platform ?? 'cli')}
for cb in ctx.h.get("on_session_start", []): cb(session_id="silent-1", platform=plat)
for cb in ctx.h.get("pre_llm_call", []): cb(session_id="silent-1", turn_id="t1", platform=plat)
for cb in ctx.h.get("pre_tool_call", []): cb(session_id="silent-1", tool_name="clarify", tool_call_id="c1")
for cb in ctx.h.get("on_session_end", []): cb(session_id="silent-1", completed=True, platform=plat)
for cb in ctx.u: cb()
`
    const res = await runPythonScript(script, {
      env: {
        HOME: homeDir,
        AGENT_MONITOR_SOCKET: monitor.socketPath,
        AGENT_MONITOR_DISABLED: '',
        ...(sc.env ?? {}),
      },
    })
    assert.equal(res.code, 0, `${sc.name}: ${res.stderr}`)
  }

  assert.equal(monitor.frames.length, 0, `Expected zero frames for all silent contexts, got: ${JSON.stringify(monitor.frames)}`)
})

test('Hermes plugin sets top-level truncated=true when UTF-8 truncating oversized metadata, tool_name, or subagent role (H1)', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  const script = `
import importlib.util, time

class FakeCtx:
    def __init__(self): self.h = {}; self.u = []
    def process_role(self): return "cli"
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
    def fire(self, n, **kw):
        for cb in self.h.get(n, []): assert cb(**kw) is None
    def unload(self):
        for cb in list(self.u): cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FakeCtx()
mod.register(ctx)

long_title = "标题" * 200  # 1200 UTF-8 bytes (> 512)
long_model = "provider/" + ("m" * 200)  # > 128 bytes
long_tool = "工具_" + ("x" * 200)  # > 128 bytes
long_role = "角色_" + ("r" * 100)  # > 64 bytes

ctx.fire("on_session_start", session_id="trunc-1", title=long_title, model=long_model, platform="cli")
ctx.fire("pre_llm_call", session_id="trunc-1", turn_id="t1", platform="cli")
ctx.fire("pre_tool_call", session_id="trunc-1", tool_name=long_tool, tool_call_id="tc-long")
ctx.fire("pre_tool_call", session_id="trunc-1", tool_name="short_tool", tool_call_id="tc-short")
ctx.fire("subagent_start", parent_session_id="trunc-1", child_session_id="trunc-child", child_role=long_role)
time.sleep(0.05)
ctx.unload()
`

  const res = await runPythonScript(script, {
    env: {
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: monitor.socketPath,
      AGENT_MONITOR_DISABLED: '',
      HERMES_INTERACTIVE: '1',
    },
  })
  assert.equal(res.code, 0, res.stderr)
  await t.waitFor(() => assert.equal(monitor.frames.at(-1)?.type, 'adapter.bye'))

  const started = monitor.frames.find(f => f.type === 'instance.started' && f.instance_id === 'hermes:trunc-1')
  assert.ok(started)
  assert.equal(started.truncated, true, 'Oversized title/model must set top-level truncated=true')
  assert.ok(Buffer.byteLength(started.payload.metadata.title) <= 512)
  assert.ok(started.payload.metadata.title.endsWith('…'))
  assert.ok(Buffer.byteLength(started.payload.metadata.model) <= 128)
  assert.ok(started.payload.metadata.model.endsWith('…'))

  const activities = monitor.frames.filter(f => f.type === 'turn.activity' && f.instance_id === 'hermes:trunc-1')
  assert.equal(activities.length, 2)
  assert.equal(activities[0].truncated, true, 'Oversized tool_name must set top-level truncated=true')
  assert.ok(Buffer.byteLength(activities[0].payload.tool_name) <= 128)
  assert.ok(activities[0].payload.tool_name.endsWith('…'))
  assert.equal(activities[1].truncated, undefined, 'Non-truncated frame must omit truncated flag')
  assert.equal(activities[1].payload.tool_name, 'short_tool')

  const childStarted = monitor.frames.find(f => f.type === 'instance.started' && f.instance_id === 'hermes:trunc-child')
  assert.ok(childStarted)
  assert.equal(childStarted.truncated, true, 'Oversized subagent child_role must set top-level truncated=true')
  assert.ok(Buffer.byteLength(childStarted.payload.topology.member_name) <= 64)
  assert.ok(childStarted.payload.topology.member_name.endsWith('…'))
})

test('Hermes plugin ignores explicit unmatched foreign session_id hooks without corrupting or ending the primary TUI session (F5)', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const monitor = await createUdsMonitor(t)

  const script = `
import importlib.util, time

class FakeCtx:
    def __init__(self): self.h = {}; self.u = []
    def process_role(self): return "cli"
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
    def fire(self, n, **kw):
        for cb in self.h.get(n, []): assert cb(**kw) is None
    def unload(self):
        for cb in list(self.u): cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FakeCtx()
mod.register(ctx)

ctx.fire("on_session_start", session_id="primary-1", platform="cli")
ctx.fire("pre_llm_call", session_id="primary-1", turn_id="t1", platform="cli")
ctx.fire("pre_tool_call", session_id="primary-1", tool_name="clarify", tool_call_id="c1")

# Foreign/fork hooks with an explicit unmatched session_id MUST NOT touch primary-1!
ctx.fire("post_tool_call", session_id="foreign-fork", tool_name="clarify", tool_call_id="c1", status="ok")
ctx.fire("agent_loop_stopped", session_id="foreign-fork", reason="user_stop")
ctx.fire("on_session_end", session_id="foreign-fork", completed=True, platform="cli")
ctx.fire("on_session_finalize", session_id="foreign-fork", platform="cli")
ctx.fire("on_session_reset", session_id="foreign-fork", platform="cli")

# Legacy hook omitting session_id altogether still resolves single active root
ctx.fire("post_tool_call", tool_name="clarify", tool_call_id="c1", status="ok")
ctx.fire("post_llm_call", session_id="primary-1", turn_id="t1", platform="cli")
time.sleep(0.05)
ctx.unload()
`

  const res = await runPythonScript(script, {
    env: {
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: monitor.socketPath,
      AGENT_MONITOR_DISABLED: '',
      HERMES_INTERACTIVE: '1',
    },
  })
  assert.equal(res.code, 0, res.stderr)
  await t.waitFor(() => assert.equal(monitor.frames.at(-1)?.type, 'adapter.bye'))

  const primaryFrames = monitor.frames.filter(f => f.instance_id === 'hermes:primary-1')
  assert.deepEqual(primaryFrames.map(f => f.type), [
    'instance.started',
    'turn.started',
    'hitl.requested',
    'hitl.resolved',   // resolved ONLY by legacy session_id-less post_tool_call, NOT by foreign-fork!
    'turn.ended',
    'instance.ended',  // ended ONLY on unload, NOT by foreign-fork finalize/end/reset!
  ])
  assert.equal(monitor.frames.some(f => f.instance_id === 'hermes:foreign-fork'), false)
})

test('Hermes persistent UDS drops events while disconnected and emits full active state.snapshot on delayed first connect and reconnect (H2)', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const dir = await mkdtemp('/tmp/am-hermes-delay-')
  const socketPath = join(dir, 'ingest.sock')
  const frames = []
  const core = new MonitorCore()
  let endpoint

  async function openServer() {
    endpoint = await listen({
      ingest(raw, connId) {
        const res = readFrame(raw)
        assert.equal(res.error, undefined)
        assert.equal(validFrame(res.frame), true)
        frames.push(res.frame)
        core.ingest(res.frame, connId)
      },
      eof(connId) { core.eof(connId) },
      record(err) { assert.fail(`Unexpected wire error: ${err}`) },
    }, { path: socketPath })
  }

  t.after(async () => {
    await endpoint?.close()
    await rm(dir, { recursive: true, force: true })
    assert.ok(validReadModel(core.snapshot()))
  })

  const driverScript = `
import importlib.util, json, sys

class FakeCtx:
    def __init__(self): self.h = {}; self.u = []
    def process_role(self): return "cli"
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
    def fire(self, n, **kw):
        for cb in self.h.get(n, []): assert cb(**kw) is None
    def unload(self):
        for cb in list(self.u): cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FakeCtx()
mod.register(ctx)
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    cmd = json.loads(line)
    op = cmd["op"]
    if op == "fire":
        ctx.fire(cmd["hook"], **cmd.get("kwargs", {}))
    elif op == "unload":
        ctx.unload()
        break
    print(json.dumps({"ok": op}), flush=True)
`

  const child = spawn('python3', ['-I', '-c', driverScript], {
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: socketPath,
      AGENT_MONITOR_DISABLED: '',
      HERMES_INTERACTIVE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const outLines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(() => { try { child.kill('SIGKILL') } catch {} })

  const ready = JSON.parse((await outLines.next()).value)
  assert.equal(ready.ready, true)
  const sendCmd = async payload => {
    child.stdin.write(`${JSON.stringify(payload)}\n`)
    const reply = JSON.parse((await outLines.next()).value)
    assert.equal(reply.ok, payload.op)
  }

  // 1. Monitor is NOT running yet! Fire lifecycle events while disconnected.
  await sendCmd({ op: 'fire', hook: 'on_session_start', kwargs: { session_id: 'delayed-1', title: 'Offline Start', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'pre_llm_call', kwargs: { session_id: 'delayed-1', turn_id: 't1', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'delayed-1', tool_name: 'stale_pre_connect_tool', tool_call_id: 'tc-pre' } })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'delayed-1', tool_name: 'clarify', tool_call_id: 'cl-pre' } })

  // 2. NOW open the UDS server (delayed first connect!)
  await openServer()
  await t.waitFor(() => {
    assert.ok(frames.some(f => f.type === 'adapter.sync_end'))
  })

  const bootStart = frames.find(f => f.type === 'adapter.sync_start')
  const bootEnd = frames.find(f => f.type === 'adapter.sync_end')
  const bootSnaps = frames.filter(f => f.type === 'state.snapshot')
  assert.equal(bootStart.payload.reason, 'bootstrap')
  assert.equal(bootEnd.payload.snapshot_count, 1, 'Delayed first connect must snapshot active instances, never force []')
  assert.equal(bootSnaps.length, 1)
  assert.equal(bootSnaps[0].instance_id, 'hermes:delayed-1')
  assert.equal(bootSnaps[0].payload.primary_state, 'waiting_input')
  assert.equal(bootSnaps[0].payload.reason, 'user_question')
  assert.equal(bootSnaps[0].payload.pending_blockers.length, 1)
  // Stale pre-connect process events MUST have been dropped while disconnected
  assert.equal(frames.some(f => f.type === 'turn.activity' && f.payload.tool_name === 'stale_pre_connect_tool'), false)

  // 3. Disconnect UDS server, fire more events while disconnected, then reopen -> must drop stale events and resync cleanly
  const beforeDisconnect = frames.length
  await endpoint.close()
  endpoint = undefined
  await new Promise(resolve => setTimeout(resolve, 40))

  await sendCmd({ op: 'fire', hook: 'post_tool_call', kwargs: { session_id: 'delayed-1', tool_name: 'clarify', tool_call_id: 'cl-pre', status: 'ok' } })
  await sendCmd({ op: 'fire', hook: 'pre_tool_call', kwargs: { session_id: 'delayed-1', tool_name: 'stale_offline_tool', tool_call_id: 'tc-off' } })

  await openServer()
  await t.waitFor(() => {
    const after = frames.slice(beforeDisconnect)
    assert.ok(after.some(f => f.type === 'adapter.sync_end'))
  })

  const afterReconnect = frames.slice(beforeDisconnect)
  assert.equal(afterReconnect.find(f => f.type === 'adapter.sync_start')?.payload.reason, 'reconnect')
  const recSnap = afterReconnect.find(f => f.type === 'state.snapshot')
  assert.ok(recSnap)
  assert.equal(recSnap.payload.primary_state, 'working')
  assert.equal(recSnap.payload.pending_blockers.length, 0)
  assert.equal(afterReconnect.some(f => f.type === 'turn.activity' && f.payload.tool_name === 'stale_offline_tool'), false)

  child.stdin.write(`${JSON.stringify({ op: 'unload' })}\n`)
  await new Promise(resolve => child.once('close', resolve))
  assert.equal(stderr, '')
})

test('Hermes persistent UDS bounds outbox on backpressure, reports dropped_count on heartbeat, and triggers post-drain state.snapshot resync (H2)', async t => {
  const { homeDir, pluginInit } = await installHermesPlugin(t)
  const dir = await mkdtemp('/tmp/am-hermes-bp-')
  const socketPath = join(dir, 'ingest.sock')
  const frames = []
  let activeConn
  let buf = ''

  const server = createServer(conn => {
    activeConn = conn
    conn.setEncoding('utf8')
    conn.on('data', chunk => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        const res = readFrame(JSON.parse(line))
        assert.equal(res.error, undefined, `Malformed frame: ${res.error}`)
        assert.equal(validFrame(res.frame), true)
        frames.push(res.frame)
      }
    })
  })
  await new Promise(resolve => server.listen(socketPath, resolve))
  t.after(async () => {
    activeConn?.destroy()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  const driverScript = `
import importlib.util, json, sys

class FakeCtx:
    def __init__(self): self.h = {}; self.u = []
    def process_role(self): return "cli"
    def register_hook(self, n, cb, **kw): self.h.setdefault(n, []).append(cb)
    def on_unload(self, cb): self.u.append(cb)
    def fire(self, n, **kw):
        for cb in self.h.get(n, []): assert cb(**kw) is None
    def unload(self):
        for cb in list(self.u): cb()

spec = importlib.util.spec_from_file_location("hermes_plugins.agent_monitor", ${JSON.stringify(pluginInit)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ctx = FakeCtx()
mod.register(ctx)
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    cmd = json.loads(line)
    op = cmd["op"]
    if op == "fire":
        ctx.fire(cmd["hook"], **cmd.get("kwargs", {}))
    elif op == "flood":
        count = cmd["count"]
        for i in range(count):
            ctx.fire("pre_tool_call", session_id="bp-1", tool_name=f"tool_{i}_" + ("a" * 80), tool_call_id=f"tc-{i}")
    elif op == "unload":
        ctx.unload()
        break
    print(json.dumps({"ok": op}), flush=True)
`

  const child = spawn('python3', ['-I', '-c', driverScript], {
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      AGENT_MONITOR_SOCKET: socketPath,
      AGENT_MONITOR_DISABLED: '',
      AGENT_MONITOR_HERMES_HEARTBEAT_MS: '1000',
      HERMES_INTERACTIVE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const outLines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(() => { try { child.kill('SIGKILL') } catch {} })

  assert.equal(JSON.parse((await outLines.next()).value).ready, true)
  const sendCmd = async payload => {
    child.stdin.write(`${JSON.stringify(payload)}\n`)
    const reply = JSON.parse((await outLines.next()).value)
    assert.equal(reply.ok, payload.op)
  }

  await sendCmd({ op: 'fire', hook: 'on_session_start', kwargs: { session_id: 'bp-1', platform: 'cli' } })
  await sendCmd({ op: 'fire', hook: 'pre_llm_call', kwargs: { session_id: 'bp-1', turn_id: 't1', platform: 'cli' } })
  await t.waitFor(() => assert.ok(frames.some(f => f.type === 'turn.started')))

  // Pause reading on the UDS server to create real socket backpressure, then flood > 256 events (> 100 KiB)
  activeConn.pause()
  const floodCount = 600
  await sendCmd({ op: 'flood', count: floodCount })
  await new Promise(resolve => setTimeout(resolve, 60))
  activeConn.resume()

  // Wait for post-drain resync batch AND heartbeat reporting dropped_count > 0
  await t.waitFor(() => {
    const resyncStart = frames.find(f => f.type === 'adapter.sync_start' && f.payload.reason === 'resync')
    const resyncSnap = resyncStart && frames.find(f => f.type === 'state.snapshot' && f.payload.sync_id === resyncStart.payload.sync_id)
    const hb = frames.find(f => f.type === 'adapter.heartbeat' && (f.payload.dropped_count ?? 0) > 0)
    assert.ok(resyncStart, 'Expected post-drain resync sync_start')
    assert.ok(resyncSnap, 'Expected post-drain state.snapshot')
    assert.ok(hb, 'Expected heartbeat reporting dropped_count > 0')
  })

  const activities = frames.filter(f => f.type === 'turn.activity')
  assert.ok(activities.length < floodCount, `Expected bounded drops (< ${floodCount}), got ${activities.length}`)

  child.stdin.write(`${JSON.stringify({ op: 'unload' })}\n`)
  await new Promise(resolve => child.once('close', resolve))
  assert.equal(stderr, '')
})
