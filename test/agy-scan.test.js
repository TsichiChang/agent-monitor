import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { scan } from '../src/adapters/agy.js'
import { readFrame } from '../src/schema.js'
import { encodeFrame } from '../src/wire.js'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-scan-'))
  const executable = join(home, 'agy')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(executable, `#!/bin/sh
[ "$*" = "conversations list --limit 0" ] || exit 1
cat "$HOME/list"
`, { mode: 0o700 })
  const list = (...rows) => writeFileSync(join(home, 'list'), [
    'Saved conversations: ' + rows.length + ' (total 1.0 MB)', '',
    'ID                                    SIZE    MODIFIED          STATUS  TITLE',
    ...rows.map(([id, state]) => id + '  8.0 KB  2026-12-12 20:00  ' + state + '    PRIVATE active'),
  ].join('\n'))
  return { home, list, run: options => scan({ home, executable, ...options }) }
}

test('Only a complete agy CLI listing can establish an empty scan', async t => {
  const { home, list, run } = fixture(t)
  writeFileSync(join(home, 'list'), 'No saved conversations found.\n')
  assert.deepEqual(await run(), [])
  list(['old', 'idle'])
  assert.deepEqual(await run(), [])
  await assert.rejects(run({ executable: join(home, 'missing') }))
  for (const broken of ['', 'Unknown format PRIVATE', 'Saved conversations: 2 (total 1 MB)\nID SIZE MODIFIED STATUS TITLE\n']) {
    writeFileSync(join(home, 'list'), broken)
    await assert.rejects(run(), error => !String(error).includes('PRIVATE'))
  }
})

function index(t, home, name = 'antigravity-cli') {
  const root = join(home, '.gemini', name)
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  t.after(() => { if (db.isOpen) db.close() })
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, status TEXT,
      not_fully_idle NUMERIC, killed NUMERIC, last_modified_time DATETIME,
      last_user_input_time DATETIME, last_user_input_step_index INTEGER,
      step_count INTEGER, group_id TEXT, preview TEXT
    )
  `)
  const insert = db.prepare(`
    INSERT INTO conversation_summaries VALUES
      (?, ?, ?, ?, ?, ?, '2026-12-12 11:00:00.625789+00:00', 3, 9, 'PRIVATE', 'PRIVATE')
  `)
  function add(id, { parent = '', status = 'IDLE', background = 0, killed = 0,
    modified = '2026-12-12 19:01:02.123456+08:00' } = {}) {
    insert.run(id, parent, 'CASCADE_RUN_STATUS_' + status, background, killed, modified)
  }
  return { add, root, db }
}

function snapshots(messages) {
  return messages.map(message => {
    assert.equal(message.type, 'state.snapshot')
    const line = encodeFrame({
      protocol_version: '1.0', harness: 'agy', source_kind: 'poller',
      adapter_id: 'agy-scan', event_id: message.instance_id, ...message,
    })
    assert.ok(line)
    assert.doesNotMatch(line, /PRIVATE/)
    const { frame } = readFrame(JSON.parse(line))
    assert.ok(frame)
    assert.ok(!('pending_blockers' in frame.payload))
    return frame
  })
}

test('Scanning a closed agy WAL database leaves the client directory unchanged', async t => {
  const { home, list, run } = fixture(t)
  const { root, add, db } = index(t, home)
  add('live', { status: 'RUNNING' })
  list(['live', 'active'])
  db.close()
  const files = readdirSync(root)
  const [frame] = await run()
  assert.equal(frame.payload.primary_state, 'working')
  assert.deepEqual(readdirSync(root), files)
})

test('Only CLI-active IDs get snapshots from uncheckpointed SQLite WAL rows across native roots', async t => {
  const { home, list, run } = fixture(t)
  const cli = index(t, home)
  const app = index(t, home, 'antigravity')
  cli.add('main', { background: 1 })
  app.add('child', { status: 'RUNNING', parent: 'main' })
  cli.add('old', { status: 'RUNNING' })
  app.add('orphan', { status: 'RUNNING', parent: 'main' })
  list(['main', 'active'], ['child', 'active'], ['old', 'idle'])
  const result = snapshots(await run())
  assert.deepEqual(result.map(f => f.instance_id), ['agy:main', 'agy:child'])
  const [root, child] = result
  assert.equal(root.payload.primary_state, 'idle')
  assert.equal(root.payload.reason, 'unknown')
  assert.ok(root.payload.blind_spots.includes('background_tasks'))
  assert.equal(child.occurred_at, '2026-12-12T11:01:02.123Z')
  assert.equal(child.payload.primary_state, 'working')
  assert.equal(child.payload.confidence, 'inferred')
  assert.deepEqual(child.payload.topology, {
    parent_instance_id: 'agy:main', link_confidence: 'explicit', participation: 'participant',
  })
  for (const gap of ['approval_state', 'user_question', 'transient_retry']) {
    assert.ok(child.payload.blind_spots.includes(gap))
  }
})

test('Missing rows, ambiguous listings, unreadable sources or unfamiliar native state fail the full scan', async t => {
  const { home, list, run } = fixture(t)
  list(['missing', 'active'])
  await assert.rejects(run())
  const { add } = index(t, home)
  add('main')
  add('changed', { status: 'FUTURE' })
  for (const ids of [['main', 'missing'], ['main', 'main'], ['changed'], ['../invalid'], ['x'.repeat(253)]]) {
    list(...ids.map(id => [id, 'active']))
    await assert.rejects(run())
  }
  list(['main', 'active'])
  await assert.rejects(run({ dataDirs: [join(home, 'absent')] }))
  const bad = join(home, '.gemini', 'antigravity-ide')
  mkdirSync(bad)
  writeFileSync(join(bad, 'conversation_summaries.db'), 'PRIVATE')
  await assert.rejects(run())
})

function transcript(root, id, ...steps) {
  const dir = join(root, 'brain', id, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  const lines = steps.map((step, index) => JSON.stringify({
    step_index: 9 - steps.length + index, status: 'DONE', created_at: '2026-12-12T11:01:00Z',
    content: 'PRIVATE', ...step,
  }))
  writeFileSync(join(dir, 'transcript.jsonl'), lines.join('\n') + '\n')
}

test('The latest matching step confirms completion, ignoring older errors, tools and background commands', async t => {
  const { home, list, run } = fixture(t)
  const { root, add } = index(t, home, 'custom')
  const answer = { type: 'PLANNER_RESPONSE', tool_calls: [], content: 'PRIVATE' }
  add('done')
  transcript(root, 'done', { type: 'ERROR_MESSAGE', status: 'ERROR', error: 'PRIVATE' },
    { type: 'GENERIC', status: 'RUNNING', content: 'PRIVATE'.repeat(50000) },
    { type: 'SYSTEM_MESSAGE' }, answer)
  add('pending', { background: 1 })
  transcript(root, 'pending', answer)
  add('tool')
  transcript(root, 'tool', { ...answer, tool_calls: [{ name: 'run_command', args: 'PRIVATE' }] })
  add('quiet')
  list(['done', 'active'], ['pending', 'active'], ['tool', 'active'], ['quiet', 'active'])
  const [done, ...others] = snapshots(await run({ dataDirs: [root] }))
  assert.equal(done.payload.primary_state, 'finished')
  assert.equal(done.payload.reason, 'turn_completed')
  assert.equal(done.payload.lifecycle, 'alive')
  for (const frame of others) {
    assert.equal(frame.payload.primary_state, 'idle')
    assert.ok(frame.payload.blind_spots.includes('turn_boundary'))
  }
})

test('The index and the active turn must agree before a terminal transcript step is used', async t => {
  const { home, list, run } = fixture(t)
  const { root, add } = index(t, home)
  const failure = { type: 'ERROR_MESSAGE', status: 'ERROR', error: 'Quota exceeded PRIVATE' }
  const ids = ['failed', 'old', 'rewound', 'running', 'recovering']
  for (const id of ids) add(id, { status: id === 'running' ? 'RUNNING' : 'IDLE' })
  transcript(root, 'failed', failure)
  transcript(root, 'old', { ...failure, created_at: '2026-12-11T16:15:00Z' })
  transcript(root, 'rewound', { type: 'PLANNER_RESPONSE', step_index: 18 })
  transcript(root, 'running', failure)
  transcript(root, 'recovering', failure, { type: 'SYSTEM_MESSAGE' })
  list(...ids.map(id => [id, 'active']))
  const [failed, ...rest] = snapshots(await run())
  assert.equal(failed.payload.primary_state, 'error')
  assert.equal(failed.payload.reason, 'quota_exhausted')
  assert.equal(failed.payload.lifecycle, 'alive')
  assert.deepEqual(rest.map(frame => frame.payload.primary_state), ['idle', 'idle', 'working', 'idle'])
})

test('A confirmed killed child is cancelled without reviving a historical sibling or inventing a group', async t => {
  const { home, list, run } = fixture(t)
  const { add } = index(t, home)
  add('parent')
  add('removed', { parent: 'parent', status: 'RUNNING', killed: 1 })
  add('inactive', { parent: 'parent', killed: 1 })
  list(['parent', 'active'], ['removed', 'active'], ['inactive', 'idle'])
  const result = snapshots(await run())
  assert.equal(result.length, 2)
  const [parent, child] = result
  assert.equal(parent.payload.primary_state, 'idle')
  assert.equal(child.payload.lifecycle, 'ended')
  assert.equal(child.payload.primary_state, 'finished')
  assert.equal(child.payload.reason, 'cancelled')
  assert.equal(child.payload.confidence, 'authoritative')
  assert.equal(child.payload.topology.parent_instance_id, 'agy:parent')
  assert.ok(!('group_id' in child.payload.topology))
})

test('Whole-second transcript timestamps can match a fractional SQLite turn start in the same second', async t => {
  const { home, list, run } = fixture(t)
  const { root, add } = index(t, home)
  add('fast')
  transcript(root, 'fast', { type: 'PLANNER_RESPONSE', created_at: '2026-12-12T11:00:00Z' })
  list(['fast', 'active'])
  const [frame] = snapshots(await run())
  assert.equal(frame.payload.primary_state, 'finished')
})

test('Scan timestamps use the current native step before falling back to the start of the scan', async t => {
  const { home, list, run } = fixture(t)
  const { root, add } = index(t, home)
  add('known', { modified: '' })
  add('unknown', { modified: '' })
  transcript(root, 'known', { type: 'PLANNER_RESPONSE' })
  list(['known', 'active'], ['unknown', 'active'])
  const start = Date.now()
  const [known, unknown] = snapshots(await run())
  assert.equal(known.occurred_at, '2026-12-12T11:01:00.000Z')
  assert.ok(Date.parse(unknown.occurred_at) >= start && Date.parse(unknown.occurred_at) <= Date.now())
})

test('A malformed or interrupted final step aborts the scan without exposing the transcript', async t => {
  const { home, list, run } = fixture(t)
  const { root, add } = index(t, home)
  add('malformed')
  list(['malformed', 'active'])
  const dir = join(root, 'brain', 'malformed', '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  for (const data of ['{"type":"PRIVATE"', '"PRIVATE"\n']) {
    writeFileSync(join(dir, 'transcript.jsonl'), data)
    await assert.rejects(run(), error => !String(error).includes('PRIVATE'))
  }
})
