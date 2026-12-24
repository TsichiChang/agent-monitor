import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import * as codex from '../src/adapters/codex.js'
import { parseLinuxProcLocks, parseLsofWriters } from '../src/adapters/codex/scan.js'
import { readFrame } from '../src/schema.js'
import { listen } from '../src/transport.js'
import { encodeFrame } from '../src/wire.js'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codex-writers-'))
  const locks = join(home, 'thread-writer-locks')
  mkdirSync(locks)
  const state = new DatabaseSync(join(home, 'state_5.sqlite'))
  state.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT, thread_source TEXT,
      cwd TEXT, model TEXT, cli_version TEXT, updated_at INTEGER, history_mode TEXT, preview TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);
  `)
  t.after(() => {
    if (state.isOpen) state.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, locks, state }
}

// Exercise the OS boundary with real flock owners in an isolated CODEX_HOME.
async function hold(t, locks, ...ids) {
  const writer = process.platform === 'darwin'
    ? spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e', `
my @handles;
for my $name (@ARGV) {
  my $file = "$name.lock";
  if ($name eq 'shared') {
    open(my $touch, '>>', $file) or die $!;
    close($touch);
    open(my $fh, '<', $file) or die $!;
    flock($fh, LOCK_SH) or die $!;
    push @handles, $fh;
  } else {
    open(my $fh, '+>', $file) or die $!;
    if ($name ne 'opened') {
      flock($fh, LOCK_EX) or die $!;
    }
    push @handles, $fh;
  }
}
$| = 1;
print "ready\\n";
local $/;
<STDIN>;
`, ...ids], { cwd: locks })
    : spawn('python3', ['-I', '-S', '-c', `
import fcntl, sys
handles = []
for name in sys.argv[1:]:
  if name == 'shared':
    open(name + '.lock', 'a').close()
    f = open(name + '.lock', 'r')
    fcntl.flock(f, fcntl.LOCK_SH)
  else:
    f = open(name + '.lock', 'w')
    if name != 'opened':
      fcntl.flock(f, fcntl.LOCK_EX)
  handles.append(f)
print('ready', flush=True)
sys.stdin.read()
`, ...ids], { cwd: locks })
  const closed = once(writer, 'close')
  const release = async () => {
    writer.stdin.end()
    await closed
  }
  release.pid = writer.pid
  t.after(release)
  await Promise.race([once(writer.stdout, 'data'), closed.then(([code]) => assert.fail('lock owner exited: ' + code))])
  return release
}

async function scanResult(home, options = {}) {
  const result = await codex.scan({ home, ...options })
  assert.ok(result && Array.isArray(result.snapshots))
  assert.ok(result.scope === 'full' || result.scope === 'partial')
  const snapshots = result.snapshots.map((message, index) => {
    assert.equal(message.type, 'state.snapshot')
    const data = encodeFrame({
      protocol_version: '1.0', harness: 'codex', adapter_id: 'codex-scan', source_kind: 'poller',
      event_id: String(index), ...message
    })
    assert.ok(data)
    assert.ok(readFrame(JSON.parse(data)).frame)
    return message
  }).sort((a, b) => a.instance_id.localeCompare(b.instance_id))
  return { snapshots, scope: result.scope }
}

async function scan(home) {
  const { snapshots, scope } = await scanResult(home)
  assert.equal(scope, 'full')
  return snapshots
}

test('Missing lock or state data aborts a scan, while a successful empty scan leaves no files', async t => {
  const { home, locks, state } = fixture(t)
  state.close()
  await assert.rejects(scan(join(home, 'missing')))
  writeFileSync(join(locks, 'orphan.lock'), '')
  await hold(t, locks, 'opened', 'shared', '.coordination')
  const files = readdirSync(home)
  assert.deepEqual(await scan(home), [])
  assert.deepEqual(readdirSync(home), files)
  rmSync(join(home, 'state_5.sqlite'))
  await assert.rejects(scan(home))
  assert.deepEqual(readdirSync(home), ['thread-writer-locks'])
})

function addThread(state, id, path = null, source = 'cli', mode = 'paginated') {
  state.prepare(`INSERT INTO threads VALUES (?, ?, ?, NULL, '/repo', 'model', '0.177.3',
    1700000000, ?, 'private')`).run(id, path, source, mode)
}

function history(home) {
  const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  db.exec(`
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
      error_json TEXT, started_at INTEGER, completed_at INTEGER);
  `)
  return db
}

test('Exclusive writer locks select the latest live turns, skip maintenance and disappear on release', async t => {
  const { home, locks, state } = fixture(t)
  const turns = history(home)
  for (const id of ['root', 'child', 'old', 'shared', 'opened', 'orphan']) {
    addThread(state, id)
    turns.prepare(`INSERT INTO thread_turns VALUES (?, 'current', 2, 'inProgress', NULL, 1700000002, NULL)`).run(id)
  }
  addThread(state, 'internal', null, '{"subagent":{"other":"guardian"}}')
  turns.exec(`INSERT INTO thread_turns VALUES ('root', 'previous', 1, 'completed', NULL, 1700000000, 1700000001)`)
  turns.close()
  state.exec(`INSERT INTO thread_spawn_edges VALUES ('root', 'child', 'open'), ('root', 'old', 'open')`)
  writeFileSync(join(locks, 'orphan.lock'), '')
  const release = await hold(t, locks, 'root', 'child', 'opened', 'shared', 'internal', '.coordination')
  const active = await scan(home)
  assert.deepEqual(active.map(m => m.instance_id), ['codex:child', 'codex:root'])
  const [child, root] = active
  assert.equal(root.occurred_at, '2023-11-14T22:13:22.000Z')
  assert.equal(root.payload.primary_state, 'working')
  assert.equal(root.payload.confidence, 'inferred')
  assert.equal(root.payload.lifecycle, 'alive')
  assert.equal(root.payload.pending_blockers, undefined)
  for (const spot of ['approval_state', 'user_question', 'transient_retry', 'background_tasks']) {
    assert.ok(root.payload.blind_spots.includes(spot))
  }
  assert.deepEqual(root.payload.metadata, { cwd: '/repo', model: 'model', harness_version: '0.177.3' })
  assert.equal(child.payload.topology.parent_instance_id, 'codex:root')
  assert.equal(child.payload.topology.link_confidence, 'explicit')
  assert.doesNotMatch(JSON.stringify(active), /private/)
  await release()
  assert.deepEqual(await scan(home), [])
})

test('Projected completions, failures and historical interruptions remain alive under the writer lock', async t => {
  const { home, locks, state } = fixture(t)
  const turns = history(home)
  const ids = ['completed', 'failed', 'interrupted']
  for (const id of ids) {
    addThread(state, id)
    const error = id === 'failed' ? '{"codexErrorInfo":"sandboxError","message":"private"}' : null
    turns.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, ?, 1700000000, 1700000020)').run(id, id, id, error)
  }
  turns.close()
  await hold(t, locks, ...ids)
  const states = await scan(home)
  assert.deepEqual(states.map(m => [m.payload.primary_state, m.payload.reason]), [
    ['finished', 'turn_completed'], ['error', 'runtime_error'], ['idle', 'unknown']
  ])
  for (const message of states) {
    assert.equal(message.payload.lifecycle, 'alive')
    assert.equal(message.payload.pending_blockers, undefined)
    assert.equal(message.occurred_at, '2023-11-14T22:13:40.000Z')
  }
  assert.doesNotMatch(JSON.stringify(states), /private/)
})

function rollout(id, ...events) {
  return [
    { timestamp: '2026-12-12T01:00:00Z', type: 'session_meta', payload: { id } },
    ...events.map((payload, index) => ({ timestamp: '2026-12-12T01:00:0' + (index + 1) + '.123Z',
      type: 'event_msg', payload }))
  ].map(entry => JSON.stringify(entry) + '\n').join('')
}

test('Legacy Rollout boundaries identify empty threads, explicit interruptions and failed completions', async t => {
  const { home, locks, state } = fixture(t)
  const start = { type: 'task_started', turn_id: 'abc' }
  const done = { type: 'task_complete', turn_id: 'abc', last_agent_message: 'private' }
  const turns = {
    fresh: [], running: [start], done: [start, done],
    aborted: [start, { type: 'turn_aborted', turn_id: 'abc', reason: 'interrupted' }],
    error: [start, { ...done, error: { codex_error_info: 'usage_limit_exceeded', message: 'private' } }]
  }
  for (const [id, events] of Object.entries(turns)) {
    const path = join(home, id + '.jsonl')
    writeFileSync(path, rollout(id, ...events))
    addThread(state, id, path, 'cli', 'legacy')
  }
  await hold(t, locks, ...Object.keys(turns))
  const results = await scan(home)
  const byId = Object.fromEntries(results.map(m => [m.instance_id, m.payload]))
  assert.equal(byId['codex:fresh'].reason, 'initialized')
  assert.equal(byId['codex:running'].primary_state, 'working')
  assert.equal(byId['codex:done'].reason, 'turn_completed')
  assert.equal(byId['codex:aborted'].reason, 'user_interrupted')
  assert.equal(byId['codex:error'].reason, 'quota_exhausted')
  assert.equal(results[0].occurred_at, '2026-12-12T01:00:02.123Z')
  assert.doesNotMatch(JSON.stringify(results), /private/)
})

test('Unprojected Rollout boundaries supersede a lagging SQLite turn and retain the native timestamp', async t => {
  const { home, locks, state } = fixture(t)
  const turns = history(home)
  turns.exec(`
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER);
    INSERT INTO thread_turns VALUES ('x', 'old', 1, 'completed', NULL, 1700000000, 1700000020);
  `)
  const path = join(home, 'live.jsonl')
  addThread(state, 'x', path)
  const before = rollout('x', { type: 'task_complete', turn_id: 'old', last_agent_message: '测试' })
  const started = JSON.stringify({ timestamp: '2026-12-12T01:00:05.000Z', type: 'event_msg',
    payload: { type: 'task_started', turn_id: 'new' } }) + '\n'
  const oldFinish = JSON.stringify({ timestamp: '2026-12-12T01:00:06.000Z', type: 'event_msg',
    payload: { type: 'task_complete', turn_id: 'old' } }) + '\n'
  writeFileSync(path, before + started + oldFinish)
  turns.prepare("INSERT INTO thread_history_projection_state VALUES ('x', ?)").run(Buffer.byteLength(before))
  turns.close()
  await hold(t, locks, 'x')
  const [working] = await scan(home)
  assert.equal(working.payload.primary_state, 'working')
  assert.equal(working.occurred_at, '2026-12-12T01:00:05.000Z')
  writeFileSync(path, before + started + JSON.stringify({ timestamp: '2026-12-12T01:00:08.000Z',
    type: 'event_msg', payload: { type: 'task_complete', turn_id: 'new' } }) + '\n')
  const [finished] = await scan(home)
  assert.equal(finished.payload.reason, 'turn_completed')
  assert.equal(finished.occurred_at, '2026-12-12T01:00:08.000Z')
})

test('An unindexed writer or unreadable history aborts the full scan', async t => {
  const { home, locks, state } = fixture(t)
  await hold(t, locks, 'x')
  await assert.rejects(scan(home), /Unindexed Codex writer/)
  const path = join(home, 'thread.jsonl')
  addThread(state, 'x', path, 'cli', 'legacy')
  await assert.rejects(scan(home))
  writeFileSync(path, rollout('other'))
  await assert.rejects(scan(home), /Mismatched/)
  writeFileSync(path, rollout('x') + '{"type":"event_msg","payload":{"type":"task_started"')
  await assert.rejects(scan(home))
  writeFileSync(path, '{"type":"response_item","payload":{"content":"private"}}\n')
  await assert.rejects(scan(home))
})

test('Only closed failed children from the live parent’s current turn rejoin the scan as ended', async t => {
  const { home, locks, state } = fixture(t)
  const turns = history(home)
  addThread(state, 'parent')
  turns.exec(`INSERT INTO thread_turns VALUES ('parent', 'new', 2, 'inProgress', NULL, 1700000000, NULL)`)
  for (const [id, status, when] of [
    ['failed', 'failed', 1700000004], ['old', 'failed', 1699999900],
    ['done', 'completed', 1700000002], ['unloaded', 'inProgress', null]
  ]) {
    addThread(state, id)
    state.prepare("INSERT INTO thread_spawn_edges VALUES ('parent', ?, 'closed')").run(id)
    turns.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, NULL, ?, ?)').run(id, id, status, when, when)
  }
  await hold(t, locks, 'parent')
  const active = await scan(home)
  assert.deepEqual(active.map(m => m.instance_id), ['codex:failed', 'codex:parent'])
  assert.equal(active[0].payload.primary_state, 'error')
  assert.equal(active[0].payload.lifecycle, 'ended')
  assert.equal(active[0].payload.topology.parent_instance_id, 'codex:parent')
  turns.exec("UPDATE thread_turns SET status = 'completed', completed_at = 1700000020 WHERE thread_id = 'parent'")
  turns.close()
  assert.deepEqual((await scan(home)).map(m => m.instance_id), ['codex:parent'])
})

test('A partial Rollout write fails cold scans cleanly and degrades a known live turn once', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'live.jsonl')
  addThread(state, 'x', path, 'cli', 'legacy')
  await hold(t, locks, 'x')
  writeFileSync(path, rollout('x') + '{"type":"event_msg","payload":private_partial')
  await assert.rejects(scan(home), error => !error.message.includes('private_partial') && !('unreadableTurn' in error))
  writeFileSync(path, rollout('x') + '{"typ')
  await assert.rejects(scan(home), error => !('unreadableTurn' in error))

  // Given a previously readable live snapshot, scan returns a structured degraded partial result once.
  writeFileSync(path, rollout('x', { type: 'task_started', turn_id: 't1' }))
  const initial = await scanResult(home)
  assert.equal(initial.scope, 'full')
  const [live] = initial.snapshots
  writeFileSync(path, rollout('x', { type: 'task_started', turn_id: 't1' }) + '{"type":"event_msg"')
  const degraded = await scanResult(home, { previousSnapshots: initial.snapshots })
  assert.equal(degraded.scope, 'partial')
  assert.equal(degraded.snapshots.length, 1)
  assert.equal(degraded.snapshots[0].occurred_at, live.occurred_at)
  assert.equal(degraded.snapshots[0].payload.primary_state, 'working')
  assert.equal(degraded.snapshots[0].payload.confidence, 'inferred')
  assert.ok(degraded.snapshots[0].payload.blind_spots.includes('turn_boundary'))
  // A second unreadable scan does not indefinitely re-degrade the already degraded snapshot.
  await assert.rejects(scanResult(home, { previousSnapshots: degraded.snapshots }))
})

test('A subagent with a missing parent keeps its identity and declares the topology gap', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'child.jsonl')
  writeFileSync(path, rollout('child', { type: 'task_started', turn_id: 't1' }))
  addThread(state, 'child', path, 'cli', 'legacy')
  state.exec("UPDATE threads SET thread_source = 'subagent' WHERE id = 'child'")
  await hold(t, locks, 'child')
  const [child] = await scan(home)
  assert.equal(child.instance_id, 'codex:child')
  assert.equal(child.payload.topology.parent_instance_id, undefined)
  assert.ok(child.payload.blind_spots.includes('subagent_topology'))
})

test('A writer index can only supply a regular Rollout file as history', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'settings.json')
  addThread(state, 'x', path, 'cli', 'legacy')
  writeFileSync(path, rollout('x'))
  await hold(t, locks, 'x')
  await assert.rejects(scan(home))
})

// Advance the real CLI by one polling interval after each observed batch.
async function scanner(t, home, command = 'watch') {
  const dir = mkdtempSync('/tmp/monitor-watch-')
  const path = join(dir, 'in.sock')
  const frames = []
  const endpoint = await listen({
    ingest(frame) { frames.push(frame) },
    eof() {},
    record: assert.fail,
  }, { path })
  const clock = `
    import { mock } from 'node:test'
    import { syncBuiltinESMExports } from 'node:module'
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    syncBuiltinESMExports()
    process.on('message', ms => mock.timers.tick(ms))
  `
  const child = fork(new URL('../bin/agent-monitor.js', import.meta.url), [command, 'codex'], {
    env: { ...process.env, CODEX_HOME: home, AGENT_MONITOR_SOCKET: path, AGENT_MONITOR_DISABLED: '0' },
    execArgv: command === 'watch' ? ['--import', 'data:text/javascript,' + encodeURIComponent(clock)] : [],
  })
  const closed = once(child, 'exit')
  t.after(async () => {
    if (child.connected) child.disconnect()
    if (child.exitCode === null) child.kill()
    await closed
    await endpoint.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function batch() {
    await t.waitFor(() => assert.ok(frames.some(f => ['adapter.sync_end', 'adapter.bye'].includes(f.type))),
      { timeout: 3000 })
    return frames.splice(0)
  }
  return { batch, advance(ms = 5000) { child.send(ms) } }
}

test('a transient unindexed writer does not hide indexed sessions or trigger full reconciliation', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'live.jsonl')
  addThread(state, 'live', path, 'cli', 'legacy')
  writeFileSync(path, rollout('live', { type: 'task_started', turn_id: 'a' }))
  const releaseTransient = await hold(t, locks, 'transient')
  await hold(t, locks, 'live')
  const direct = await scanResult(home)
  assert.equal(direct.scope, 'partial')
  assert.deepEqual(direct.snapshots.map(row => row.instance_id), ['codex:live'])

  for (const command of ['scan', 'watch']) {
    const monitor = await scanner(t, home, command)
    const partial = await monitor.batch()
    assert.equal(partial.find(f => f.type === 'adapter.sync_start').payload.scope, 'partial')
    assert.equal(partial.at(-1).payload.scope, 'partial')
    const rows = partial.filter(f => f.type === 'state.snapshot')
    assert.deepEqual(rows.map(r => [r.instance_id, r.payload.primary_state]), [['codex:live', 'working']])
    if (command === 'watch') {
      await releaseTransient()
      monitor.advance()
      assert.equal((await monitor.batch()).at(-1).payload.scope, 'full')
    }
  }
})

test('Codex watch keeps the last turn through a partial write and resumes full scans on recovery', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'live.jsonl')
  addThread(state, 'x', path, 'cli', 'legacy')
  const start = { type: 'task_started', turn_id: 't' }
  writeFileSync(path, rollout('x', start))
  await hold(t, locks, 'x')
  const watcher = await scanner(t, home)
  const first = await watcher.batch()
  const last = first.find(f => f.type === 'state.snapshot')
  assert.equal(last.payload.primary_state, 'working')

  writeFileSync(path, rollout('x', start) + '{"type":"event_msg"')
  watcher.advance()
  const partial = await watcher.batch()
  assert.equal(partial.at(-1).payload.scope, 'partial')
  const previous = partial.find(f => f.type === 'state.snapshot')
  assert.equal(previous.occurred_at, last.occurred_at)
  assert.equal(previous.payload.primary_state, 'working')
  assert.ok(previous.payload.blind_spots.includes('turn_boundary'))

  writeFileSync(path, rollout('x', start, { type: 'task_complete', turn_id: 't' }))
  watcher.advance()
  const recovered = await watcher.batch()
  assert.equal(recovered.at(-1).payload.scope, 'full')
  const finished = recovered.find(f => f.type === 'state.snapshot')
  assert.equal(finished.payload.reason, 'turn_completed')
  assert.ok(!finished.payload.blind_spots.includes('turn_boundary'))
})

test('a watcher with unreadable data lets leases expire and keeps polling for recovery', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'live.jsonl')
  addThread(state, 'x', path, 'cli', 'legacy')
  writeFileSync(path, rollout('x'))
  await hold(t, locks, 'x')
  const watcher = await scanner(t, home)
  await watcher.batch()
  writeFileSync(path, '{"type":"event_msg"')
  watcher.advance()
  assert.equal((await watcher.batch()).at(-1).payload.scope, 'partial')

  // A slow next scan must not renew the obsolete snapshot in the meantime.
  writeFileSync(path, rollout('x', { type: 'task_started', turn_id: 'new' }))
  watcher.advance(35000)
  const recovered = await watcher.batch()
  assert.deepEqual(recovered.map(f => f.type), ['adapter.sync_start', 'state.snapshot', 'adapter.sync_end'])
  assert.equal(recovered[1].payload.primary_state, 'working')
})

test('scan and watch use stable, independent source IDs for each Codex profile', async t => {
  const a = fixture(t).home
  const b = fixture(t).home
  const ids = new Set()
  for (const command of ['scan', 'watch']) {
    async function source(home) {
      const client = await scanner(t, home, command)
      const [first] = await client.batch()
      assert.doesNotMatch(first.adapter_id, /codex-writers|\//)
      return first.adapter_id
    }
    const id = await source(a)
    assert.equal(await source(a + '/.'), id)
    ids.add(id)
    ids.add(await source(b))
  }
  assert.equal(ids.size, 4)
})

test('Pure-Node Codex lock probe runs without python3 on PATH and resolves writer PID', async t => {
  const { home, locks, state } = fixture(t)
  const path = join(home, 'live.jsonl')
  addThread(state, 'live', path, 'cli', 'legacy')
  writeFileSync(path, rollout('live', { type: 'task_started', turn_id: 'a' }))
  const release = await hold(t, locks, 'live', 'opened', 'shared')
  const prevPath = process.env.PATH
  process.env.PATH = '/nonexistent'
  try {
    const active = await scan(home)
    assert.deepEqual(active.map(m => m.instance_id), ['codex:live'])
    assert.equal(active[0].payload.process?.pid, release.pid)
    assert.equal(active[0].payload.process?.shared, true)
    assert.ok(!active[0].payload.blind_spots.includes('process_liveness'))
  } finally {
    process.env.PATH = prevPath
  }
})

test('Darwin lsof and Linux /proc/locks parsers isolate exclusive flock writers accurately', () => {
  const realDir = '/private/tmp/codex/thread-writer-locks'
  const valid = new Set(['live.lock', 'opened.lock', 'shared.lock', 'fcntl.lock'])
  const lsofSample = [
    'p101',
    'f4', 'aw', 'l ', 'G0x2;0x2', `n${realDir}/opened.lock`,
    'f5', 'ar', 'l ', 'G0x4001;0x2', `n${realDir}/shared.lock`,
    'f6', 'au', 'l ', 'G0x4003;0x2', `n${realDir}/live.lock`,
    'f7', 'aw', 'lW', 'G0x2;0x2', `n${realDir}/fcntl.lock`,
    'f8', 'au', 'l ', 'G0x4003;0x2', 'n/private/tmp/other/live.lock',
  ].join('\n')
  const darwinWriters = parseLsofWriters(lsofSample, realDir, valid)
  assert.deepEqual([...darwinWriters.entries()], [['live', 101], ['fcntl', 101]])

  const procLocksSample = [
    '1: FLOCK  ADVISORY  WRITE 222 103:02:987654 0 EOF',
    '2: FLOCK  ADVISORY  READ  223 103:02:111111 0 EOF',
    '3: POSIX  ADVISORY  WRITE 224 103:02:222222 0 EOF',
    '4: FLOCK  ADVISORY  WRITE 225 1000:101:555555 0 EOF',
  ].join('\n')
  const linuxOwners = parseLinuxProcLocks(procLocksSample)
  assert.equal(linuxOwners.size, 2)
  // major=0x103, minor=0x02 -> (0x103 << 8) | 0x02 = 0x10302 = 66306
  assert.equal(linuxOwners.get(`${0x10302n}:987654`), 222)
  // major=0x1000 (high bits above 12-bit), minor=0x101 (high bits above 8-bit)
  const expectedHighDev = ((0x1000n & 0xfffn) << 8n) | ((0x1000n & 0xfffff000n) << 32n)
    | (0x101n & 0xffn) | ((0x101n & 0xffffff00n) << 12n)
  assert.equal(linuxOwners.get(`${expectedHighDev}:555555`), 225)
})
