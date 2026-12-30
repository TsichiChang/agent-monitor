import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readConversationSnapshots } from '../src/adapters/agy.js'
import {
  HARNESS_ORDER,
  SCAN_HARNESSES,
  executeSetupRpc,
  harnessMetadata,
  readAgyConversationSnapshots,
  serve,
} from '../src/host.js'
import * as setupApi from '../src/setup/index.js'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

test('harnesses.json keeps only agent-monitor domain fields and host facade exposes clean metadata', async () => {
  const raw = JSON.parse(await readFile(join(REPO_ROOT, 'src', 'harnesses.json'), 'utf8'))
  const forbiddenHostUiFields = ['processHost', 'nativeID', 'driverAliases', 'desktopHost']
  for (const entry of raw) {
    for (const field of forbiddenHostUiFields) {
      assert.equal(Object.hasOwn(entry, field), false, `harnesses.json must not contain host-only field "${field}"`)
    }
  }
  assert.equal(typeof serve, 'function')
  assert.deepEqual([...HARNESS_ORDER], ['claude', 'codex', 'agy', 'pi', 'dsh', 'dsh-desktop', 'openclaw', 'hermes'])
  assert.deepEqual([...SCAN_HARNESSES], ['claude', 'codex', 'agy'])
  const all = harnessMetadata()
  assert.equal(all.length, raw.length)
  assert.equal(harnessMetadata('dsh')?.dshProfile, 'web')
  const openclaw = harnessMetadata('openclaw')
  assert.equal(openclaw?.displayName, 'OpenClaw')
  assert.equal(openclaw?.shortLabel, 'OpenClaw')
  assert.equal(openclaw?.setup, true)
  assert.equal(typeof openclaw?.setupHint, 'string')
  assert.ok(openclaw.setupHint.trim().length > 0)
  const hermes = harnessMetadata('hermes')
  assert.equal(hermes?.displayName, 'Hermes')
  assert.equal(hermes?.shortLabel, 'Hermes')
  assert.equal(hermes?.setup, true)
  assert.equal(typeof hermes?.setupHint, 'string')
  assert.ok(hermes.setupHint.trim().length > 0)
  assert.equal(harnessMetadata('missing'), undefined)
  // Defensive copies prevent external callers from mutating catalog metadata.
  all[0].displayName = 'mutated'
  assert.notEqual(harnessMetadata('claude')?.displayName, 'mutated')
})

test('setup RPC facade executes all lifecycle actions with explicit DSH redaction', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'am-host-rpc-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))

  const dshPatch = join(homeDir, '.dsh/profiles/web/cordis.patch.yml')
  const dshDesktopPatch = join(homeDir, '.dsh/profiles/desktop/cordis.patch.yml')
  await mkdir(dirname(dshPatch), { recursive: true })
  await mkdir(dirname(dshDesktopPatch), { recursive: true })
  await writeFile(dshPatch, '- id: auth\n  secret: "TOP_SECRET_CREDENTIAL"\n', { mode: 0o600 })
  await writeFile(dshDesktopPatch, '- id: auth\n  secret: "TOP_SECRET_DESKTOP"\n', { mode: 0o600 })

  const baseReq = {
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['claude', 'dsh', 'dsh-desktop'],
  }

  const inspected = await executeSetupRpc({ ...baseReq, action: 'inspect' })
  assert.equal(inspected.repo.status, 'ready')
  assert.deepEqual(inspected.harnesses.map(h => h.harness), ['claude', 'dsh', 'dsh-desktop'])
  assert.doesNotMatch(JSON.stringify(inspected), /TOP_SECRET/)

  // Internal engine plans keep content/original as ordinary enumerable properties
  // with redactContent=true, while uniform serialization & RPC redact both DSH profiles.
  const rawPlan = await setupApi.planSetup({
    homeDir,
    env: { HOME: homeDir, PATH: '' },
    pathEnv: '',
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    harnesses: ['claude', 'dsh', 'dsh-desktop'],
  })
  const rawDshFile = rawPlan.files.find(f => f.harness === 'dsh')
  assert.equal(rawDshFile.redactContent, true)
  assert.equal(Object.propertyIsEnumerable.call(rawDshFile, 'content'), true)
  assert.equal(Object.propertyIsEnumerable.call(rawDshFile, 'original'), true)
  assert.doesNotMatch(JSON.stringify(rawPlan), /TOP_SECRET/)

  const setupPlan = await executeSetupRpc({ ...baseReq, action: 'plan-setup' })
  assert.equal(setupPlan.operation, 'setup')
  assert.equal(setupPlan.hasChanges, true)
  assert.doesNotMatch(JSON.stringify(setupPlan), /TOP_SECRET/)
  assert.equal(setupPlan.files.find(f => f.harness === 'dsh')?.content, undefined)
  assert.equal(setupPlan.files.find(f => f.harness === 'dsh-desktop')?.content, undefined)
  assert.equal(typeof setupPlan.files.find(f => f.harness === 'claude')?.content, 'string')

  const applied = await executeSetupRpc({ ...baseReq, action: 'apply-setup' })
  assert.doesNotMatch(JSON.stringify(applied), /TOP_SECRET/)
  assert.deepEqual(applied.inspection.harnesses.map(h => h.status), ['installed', 'installed', 'installed'])

  const uninstallPlan = await executeSetupRpc({ ...baseReq, action: 'plan-uninstall' })
  assert.equal(uninstallPlan.operation, 'uninstall')
  assert.doesNotMatch(JSON.stringify(uninstallPlan), /TOP_SECRET/)

  const uninstalled = await executeSetupRpc({ ...baseReq, action: 'apply-uninstall' })
  assert.doesNotMatch(JSON.stringify(uninstalled), /TOP_SECRET/)
  assert.deepEqual(uninstalled.inspection.harnesses.map(h => h.status), ['not_installed', 'not_installed', 'not_installed'])
  assert.match(await readFile(dshPatch, 'utf8'), /TOP_SECRET_CREDENTIAL/)
  assert.match(await readFile(dshDesktopPatch, 'utf8'), /TOP_SECRET_DESKTOP/)

  // Verify src/setup/index.js remains a narrow public facade without internal helper leaks.
  assert.deepEqual(Object.keys(setupApi).sort(), [
    'HARNESSES',
    'HARNESS_ORDER',
    'SCAN_HARNESSES',
    'applyPlan',
    'executeSetupRpc',
    'harnessMetadata',
    'inspectAll',
    'planSetup',
    'planUninstall',
    'runSetup',
    'runStatus',
    'runUninstall',
  ])

  await assert.rejects(executeSetupRpc({ ...baseReq, action: 'unknown' }), /Unsupported setup-rpc action/)
})

test('public agy snapshot helper reads conversation summaries without importing internal scan module', async t => {
  const root = await mkdtemp(join(tmpdir(), 'am-agy-public-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, status TEXT,
      not_fully_idle INTEGER, killed INTEGER, last_modified_time TEXT,
      last_user_input_time TEXT, last_user_input_step_index INTEGER, step_count INTEGER
    );
    INSERT INTO conversation_summaries VALUES
      ('conv-1', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-12-20T10:00:00Z', NULL, 0, 1);
  `)
  db.close()

  const viaAdapter = await readConversationSnapshots(root, ['conv-1'], '2026-12-20T10:01:00Z')
  const viaHost = await readAgyConversationSnapshots(root, ['conv-1'], '2026-12-20T10:01:00Z')
  assert.equal(viaAdapter.get('conv-1')?.instance_id, 'agy:conv-1')
  assert.equal(viaAdapter.get('conv-1')?.payload.primary_state, 'working')
  assert.deepEqual(viaHost.get('conv-1'), viaAdapter.get('conv-1'))
})
