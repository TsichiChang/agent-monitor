import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyPlan, executeSetupRpc, inspectAll, planSetup, planUninstall } from '../src/setup/index.js'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const Ajv2020 = require('ajv/dist/2020')
const addFormats = require('ajv-formats')

async function createHermesFixture(t, { customHermesHome = true } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'am-hermes-setup-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const hermesHome = customHermesHome ? join(homeDir, 'custom hermes') : join(homeDir, '.hermes')
  const env = customHermesHome ? { HOME: homeDir, HERMES_HOME: hermesHome } : { HOME: homeDir }
  const pluginDir = join(hermesHome, 'plugins', 'agent-monitor')
  const manifestPath = join(pluginDir, 'plugin.yaml')
  const initPath = join(pluginDir, '__init__.py')
  const repoDir = join(homeDir, 'Deck "dev" #1')
  const ctx = { homeDir, env, repoDir, harnesses: ['hermes'] }
  const status = async () => (await inspectAll(ctx)).harnesses[0].status
  return { homeDir, hermesHome, pluginDir, manifestPath, initPath, ctx, status }
}

test('Hermes setup installs, migrates runtime path with backup, leaves config.yaml & profiles untouched, and symmetrically removes plugin dir', async t => {
  const { hermesHome, pluginDir, manifestPath, initPath, ctx, status } = await createHermesFixture(t)

  const configYamlPath = join(hermesHome, 'config.yaml')
  const profileConfigPath = join(hermesHome, 'profiles', 'work', 'config.yaml')
  const profilePluginDir = join(hermesHome, 'profiles', 'work', 'plugins', 'agent-monitor')
  const originalConfigYaml = '# user hermes config\nmodel: claude-sonnet-4\n'
  const originalProfileYaml = '# work profile\napi_key: PRIVATE_PROFILE_KEY\n'
  await mkdir(join(hermesHome, 'profiles', 'work'), { recursive: true })
  await writeFile(configYamlPath, originalConfigYaml)
  await writeFile(profileConfigPath, originalProfileYaml)

  assert.equal(await status(), 'not_installed')

  const plan = await planSetup(ctx)
  assert.equal(plan.hasChanges, true)
  assert.equal(plan.needsBackup, false)
  assert.deepEqual(plan.files.map(f => f.path), [manifestPath, initPath])
  assert.deepEqual(plan.files.map(f => f.action), ['create', 'create'])

  // dryRun must perform zero filesystem writes
  await applyPlan(plan, { dryRun: true })
  await assert.rejects(stat(pluginDir), { code: 'ENOENT' })

  const applied = await applyPlan(plan)
  assert.equal(applied.created.length, 2)
  assert.equal(await status(), 'installed')
  assert.equal((await planSetup(ctx)).hasChanges, false)

  // config.yaml and profiles/* remain untouched
  assert.equal(await readFile(configYamlPath, 'utf8'), originalConfigYaml)
  assert.equal(await readFile(profileConfigPath, 'utf8'), originalProfileYaml)
  await assert.rejects(stat(profilePluginDir), { code: 'ENOENT' })

  // Runtime path relocation detects outdated, updates with backup
  const beforeUpdateInit = await readFile(initPath, 'utf8')
  ctx.repoDir += ' moved'
  assert.equal(await status(), 'outdated')
  const updatePlan = await planSetup(ctx)
  assert.equal(updatePlan.hasChanges, true)
  assert.equal(updatePlan.needsBackup, true)
  assert.equal(updatePlan.files.find(f => f.path === manifestPath)?.action, 'noop')
  assert.equal(updatePlan.files.find(f => f.path === initPath)?.action, 'update')

  const updated = await applyPlan(updatePlan)
  assert.equal(updated.updated.length, 1)
  assert.equal(updated.backups.length, 1)
  assert.equal(await readFile(updated.backups[0].backupPath, 'utf8'), beforeUpdateInit)
  assert.equal(await status(), 'installed')
  assert.match(await readFile(initPath, 'utf8'), /moved\/src\/adapters\/hermes\.py/)

  // Simulate Python creating __pycache__ inside the managed plugin dir before uninstall
  const pycacheDir = join(pluginDir, '__pycache__')
  await mkdir(pycacheDir, { recursive: true })
  await writeFile(join(pycacheDir, '__init__.cpython-39.pyc'), 'pyc-bytes')
  assert.equal(await status(), 'installed')

  // Symmetric uninstall backs up managed files and removes empty plugin directory cleanly
  const uninstallPlan = await planUninstall(ctx)
  assert.equal(uninstallPlan.hasChanges, true)
  assert.equal(uninstallPlan.needsBackup, true)
  assert.deepEqual(uninstallPlan.files.map(f => f.action), ['delete', 'delete'])

  const uninstalled = await applyPlan(uninstallPlan)
  assert.equal(uninstalled.deleted.length, 2)
  assert.equal(uninstalled.backups.length, 2)
  await assert.rejects(stat(manifestPath), { code: 'ENOENT' })
  await assert.rejects(stat(initPath), { code: 'ENOENT' })
  await assert.rejects(stat(pluginDir), { code: 'ENOENT' })
  assert.equal(await status(), 'not_installed')
  assert.equal((await planUninstall(ctx)).hasChanges, false)

  // config.yaml and profiles/* still untouched after uninstall
  assert.equal(await readFile(configYamlPath, 'utf8'), originalConfigYaml)
  assert.equal(await readFile(profileConfigPath, 'utf8'), originalProfileYaml)
})

test('Hermes setup expands tilde HERMES_HOME and defaults to ~/.hermes when unset', async t => {
  const { homeDir } = await createHermesFixture(t, { customHermesHome: false })
  const defaultInspect = await inspectAll({
    homeDir,
    env: { HOME: homeDir },
    repoDir: REPO_ROOT,
    harnesses: ['hermes'],
  })
  assert.deepEqual(defaultInspect.harnesses[0].configDirs.map(d => d.path), [join(homeDir, '.hermes')])
  assert.equal(
    defaultInspect.harnesses[0].files[0].path,
    join(homeDir, '.hermes', 'plugins', 'agent-monitor', 'plugin.yaml'),
  )

  const tildeInspect = await inspectAll({
    homeDir,
    env: { HOME: homeDir, HERMES_HOME: '~/alt-hermes' },
    repoDir: REPO_ROOT,
    harnesses: ['hermes'],
  })
  assert.deepEqual(tildeInspect.harnesses[0].configDirs.map(d => d.path), [join(homeDir, 'alt-hermes')])
  assert.equal(
    tildeInspect.harnesses[0].files[1].path,
    join(homeDir, 'alt-hermes', 'plugins', 'agent-monitor', '__init__.py'),
  )
})

test('Hermes setup rejects symlinks (plugins root, plugin dir, and files) via lstat and skips non-managed directories/files', async t => {
  // 1. Symlinked plugin directory
  {
    const { hermesHome, pluginDir, ctx, status } = await createHermesFixture(t)
    const outsideDir = join(hermesHome, 'outside-target')
    await mkdir(outsideDir, { recursive: true })
    await mkdir(join(hermesHome, 'plugins'), { recursive: true })
    await symlink(outsideDir, pluginDir)
    assert.equal(await status(), 'conflict')
    for (const plan of [await planSetup(ctx), await planUninstall(ctx)]) {
      assert.equal(plan.hasConflicts, true)
      assert.equal(plan.hasChanges, false)
      assert.ok(plan.files.every(f => f.action === 'skip' && f.status === 'conflict'))
      await applyPlan(plan)
    }
    await assert.rejects(stat(join(outsideDir, 'plugin.yaml')), { code: 'ENOENT' })
  }

  // 2. Symlinked plugins root directory
  {
    const { hermesHome, ctx, status } = await createHermesFixture(t)
    const outsidePlugins = join(hermesHome, 'outside-plugins')
    await mkdir(outsidePlugins, { recursive: true })
    await symlink(outsidePlugins, join(hermesHome, 'plugins'))
    assert.equal(await status(), 'conflict')
    assert.equal((await planSetup(ctx)).hasChanges, false)
  }

  // 3. Symlinked file inside plugin directory
  {
    const { hermesHome, pluginDir, initPath, ctx, status } = await createHermesFixture(t)
    await applyPlan(await planSetup(ctx))
    const externalPy = join(hermesHome, 'external.py')
    await writeFile(externalPy, '# outside\n')
    await rm(initPath)
    await symlink(externalPy, initPath)
    assert.equal(await status(), 'conflict')
    for (const plan of [await planSetup(ctx), await planUninstall(ctx)]) {
      assert.equal(plan.hasConflicts, true)
      assert.equal(plan.hasChanges, false)
      await applyPlan(plan)
    }
    assert.equal(await readFile(externalPy, 'utf8'), '# outside\n')
  }

  // 4. Non-managed files or extra user files in plugin directory
  {
    const { pluginDir, manifestPath, initPath, ctx, status } = await createHermesFixture(t)
    await mkdir(pluginDir, { recursive: true })
    await writeFile(manifestPath, 'name: agent-monitor\nversion: "1.0.0"\n')
    await writeFile(initPath, 'def register(ctx):\n    pass\n')
    assert.equal(await status(), 'conflict')
    for (const plan of [await planSetup(ctx), await planUninstall(ctx)]) {
      assert.equal(plan.hasConflicts, true)
      assert.equal(plan.hasChanges, false)
      await applyPlan(plan)
    }
    assert.equal(await readFile(initPath, 'utf8'), 'def register(ctx):\n    pass\n')
  }

  // 5. Existing directory with an extra non-managed user file
  {
    const { pluginDir, ctx, status } = await createHermesFixture(t)
    await mkdir(pluginDir, { recursive: true })
    const customFile = join(pluginDir, 'custom_helper.py')
    await writeFile(customFile, 'VALUE = 42\n')
    assert.equal(await status(), 'conflict')
    assert.equal((await planSetup(ctx)).hasChanges, false)
    assert.equal((await planUninstall(ctx)).hasChanges, false)
    assert.equal(await readFile(customFile, 'utf8'), 'VALUE = 42\n')
  }

  // 6. User-edited managed __init__.py after installation becomes conflict and is never overwritten or deleted
  {
    const { initPath, ctx, status } = await createHermesFixture(t)
    await applyPlan(await planSetup(ctx))
    const edited = (await readFile(initPath, 'utf8')) + '\n# user customization\n'
    await writeFile(initPath, edited)
    assert.equal(await status(), 'conflict')
    assert.equal((await planSetup(ctx)).hasChanges, false)
    assert.equal((await planUninstall(ctx)).hasChanges, false)
    assert.equal(await readFile(initPath, 'utf8'), edited)
  }
})

test('Hermes setup upgrades older managed plugin version, repairs partial installs, and rejects TOCTOU drift', async t => {
  const { pluginDir, manifestPath, initPath, ctx, status } = await createHermesFixture(t)
  await applyPlan(await planSetup(ctx))

  // Older managed version is marked outdated and upgraded with backups
  const oldManifest = (await readFile(manifestPath, 'utf8')).replace('"1.0.0"', '"0.9.0"')
  const oldInit = (await readFile(initPath, 'utf8')).replace('"1.0.0"', '"0.9.0"')
  await writeFile(manifestPath, oldManifest)
  await writeFile(initPath, oldInit)
  assert.equal(await status(), 'outdated')
  const upgrade = await applyPlan(await planSetup(ctx))
  assert.equal(upgrade.updated.length, 2)
  assert.equal(upgrade.backups.length, 2)
  assert.equal(await status(), 'installed')

  // Partial install (missing __init__.py) is reported as partial and repaired
  await rm(initPath)
  assert.equal(await status(), 'partial')
  const repairPlan = await planSetup(ctx)
  assert.equal(repairPlan.files.find(f => f.path === manifestPath)?.action, 'noop')
  assert.equal(repairPlan.files.find(f => f.path === initPath)?.action, 'create')
  await applyPlan(repairPlan)
  assert.equal(await status(), 'installed')

  // TOCTOU drift between plan and apply throws cleanly without mutating
  const staleUninstall = await planUninstall(ctx)
  await writeFile(initPath, '# mutated concurrently\n')
  await assert.rejects(applyPlan(staleUninstall), /变化/)
  assert.equal(await readFile(initPath, 'utf8'), '# mutated concurrently\n')

  // Cleanup directory test for partial uninstall (only manifest present)
  await rm(initPath)
  assert.equal(await status(), 'partial')
  await applyPlan(await planUninstall(ctx))
  await assert.rejects(stat(pluginDir), { code: 'ENOENT' })
})

test('Hermes setup-rpc lifecycle responses pass strict setup-rpc.schema.json validation and CLI works', async t => {
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats(ajv)
  const commonSchema = JSON.parse(await readFile(join(REPO_ROOT, 'schemas/v1/common.schema.json'), 'utf8'))
  const setupRpcSchema = JSON.parse(await readFile(join(REPO_ROOT, 'schemas/v1/setup-rpc.schema.json'), 'utf8'))
  ajv.addSchema(commonSchema)
  ajv.addSchema(setupRpcSchema)
  const id = setupRpcSchema.$id
  const validate = {
    request: ajv.getSchema(`${id}#/$defs/SetupRpcRequest`),
    inspection: ajv.getSchema(`${id}#/$defs/SetupInspectionResponse`),
    plan: ajv.getSchema(`${id}#/$defs/SetupPlanResponse`),
    apply: ajv.getSchema(`${id}#/$defs/SetupApplyResponse`),
  }

  const homeDir = await mkdtemp(join(tmpdir(), 'am-hermes-rpc-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const base = {
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    harnesses: ['hermes'],
    runtime: 'node',
    sync: false,
    isolateEnv: true,
  }

  for (const action of ['inspect', 'plan-setup', 'apply-setup', 'plan-uninstall', 'apply-uninstall']) {
    assert.equal(validate.request({ ...base, action }), true, JSON.stringify(validate.request.errors))
  }

  const inspected = await executeSetupRpc({ ...base, action: 'inspect' })
  assert.equal(validate.inspection(inspected), true, JSON.stringify(validate.inspection.errors))
  assert.equal(inspected.harnesses[0].harness, 'hermes')
  assert.equal(inspected.harnesses[0].status, 'not_installed')

  const setupPlan = await executeSetupRpc({ ...base, action: 'plan-setup' })
  assert.equal(validate.plan(setupPlan), true, JSON.stringify(validate.plan.errors))

  const applied = await executeSetupRpc({ ...base, action: 'apply-setup' })
  assert.equal(validate.apply(applied), true, JSON.stringify(validate.apply.errors))
  assert.equal(applied.inspection.harnesses[0].status, 'installed')

  const uninstallPlan = await executeSetupRpc({ ...base, action: 'plan-uninstall' })
  assert.equal(validate.plan(uninstallPlan), true, JSON.stringify(validate.plan.errors))

  const uninstalled = await executeSetupRpc({ ...base, action: 'apply-uninstall' })
  assert.equal(validate.apply(uninstalled), true, JSON.stringify(validate.apply.errors))
  assert.equal(uninstalled.inspection.harnesses[0].status, 'not_installed')
  await assert.rejects(stat(join(homeDir, '.hermes', 'plugins', 'agent-monitor')), { code: 'ENOENT' })

  // CLI smoke test
  const bin = join(REPO_ROOT, 'bin/agent-monitor.js')
  const runCli = (...args) => {
    const res = spawnSync(process.execPath, [bin, ...args, '--harness', 'hermes'], {
      env: { HOME: homeDir, PATH: process.env.PATH },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stderr)
    return res.stdout
  }
  assert.match(runCli('setup', '--yes'), /Hermes/)
  assert.match(runCli('status'), /hermes: installed/)
  runCli('uninstall', '--yes')
  assert.match(runCli('status'), /hermes: not_installed/)
})

test('Hermes uninstall safely removes macOS .DS_Store inside managed plugin dir so re-inspect and reinstall succeed (F7)', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'am-hermes-dsstore-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const ctx = {
    homeDir,
    env: { HOME: homeDir },
    pathEnv: '',
    repoDir: REPO_ROOT,
    harnesses: ['hermes'],
  }
  const pluginDir = join(homeDir, '.hermes', 'plugins', 'agent-monitor')
  const dsStorePath = join(pluginDir, '.DS_Store')

  await applyPlan(await planSetup(ctx))
  await writeFile(dsStorePath, 'fake finder metadata', { mode: 0o644 })

  const beforeUninstall = (await inspectAll(ctx)).harnesses[0]
  assert.equal(beforeUninstall.status, 'installed')

  await applyPlan(await planUninstall(ctx))
  await assert.rejects(stat(pluginDir), { code: 'ENOENT' }, 'pluginDir must be removed even when .DS_Store was present')

  const afterUninstall = (await inspectAll(ctx)).harnesses[0]
  assert.equal(afterUninstall.status, 'not_installed', 'Re-inspect after uninstall must report not_installed, not conflict')

  await applyPlan(await planSetup(ctx))
  const afterReinstall = (await inspectAll(ctx)).harnesses[0]
  assert.equal(afterReinstall.status, 'installed', 'Reinstall must succeed cleanly')
})
