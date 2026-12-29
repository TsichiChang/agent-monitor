import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyPlan, executeSetupRpc, inspectAll, planSetup, planUninstall } from '../src/setup/index.js'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const Ajv2020 = require('ajv/dist/2020')
const addFormats = require('ajv-formats')

async function compileSetupRpcValidators() {
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats(ajv)
  const commonSchema = JSON.parse(await readFile(join(REPO_ROOT, 'schemas/v1/common.schema.json'), 'utf8'))
  const setupRpcSchema = JSON.parse(await readFile(join(REPO_ROOT, 'schemas/v1/setup-rpc.schema.json'), 'utf8'))
  ajv.addSchema(commonSchema)
  ajv.addSchema(setupRpcSchema)
  const id = setupRpcSchema.$id
  return {
    inspection: ajv.getSchema(`${id}#/$defs/SetupInspectionResponse`),
    plan: ajv.getSchema(`${id}#/$defs/SetupPlanResponse`),
    apply: ajv.getSchema(`${id}#/$defs/SetupApplyResponse`),
  }
}

async function fixture(t, original, { envOverrides = {}, mode = 0o600 } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'am-openclaw-setup-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const env = { HOME: homeDir, ...envOverrides }
  const defaultFile = env.OPENCLAW_CONFIG_PATH
    ? env.OPENCLAW_CONFIG_PATH
    : env.OPENCLAW_STATE_DIR
      ? join(env.OPENCLAW_STATE_DIR, 'openclaw.json')
      : env.OPENCLAW_HOME
        ? join(env.OPENCLAW_HOME, '.openclaw', 'openclaw.json')
        : join(homeDir, '.openclaw', 'openclaw.json')
  const observerFile = join(homeDir, '.agent-monitor', 'openclaw', 'gateway-observer.json')
  const statusFile = join(homeDir, '.agent-monitor', 'openclaw', 'gateway-status.json')
  const repoDir = join(homeDir, 'Deck "dev" #1')
  if (original !== undefined) {
    await mkdir(dirname(defaultFile), { recursive: true })
    await writeFile(defaultFile, original, { mode })
  }
  const ctx = {
    homeDir,
    env,
    pathEnv: '',
    repoDir,
    harnesses: ['openclaw'],
    now: () => new Date('2026-12-29T12:00:00.000Z'),
  }
  const inspect = async () => (await inspectAll(ctx)).harnesses[0]
  const status = async () => (await inspect()).status
  return {
    homeDir,
    file: defaultFile,
    observerFile,
    statusFile,
    ctx,
    inspect,
    status,
    read: () => readFile(defaultFile, 'utf8'),
    readObserver: () => readFile(observerFile, 'utf8'),
  }
}

test('OpenClaw setup creates fresh config and gateway-observer Ed25519 identity with 0600 mode, preserves identity on relocate, and cleans up symmetrically on uninstall', async t => {
  const { ctx, status, file, observerFile, statusFile, read, readObserver } = await fixture(t)
  assert.equal(await status(), 'not_installed')

  const plan = await planSetup(ctx)
  assert.equal(plan.files.length, 2)
  const configPlan = plan.files.find(f => f.role === 'config')
  const observerPlan = plan.files.find(f => f.role === 'gateway-observer')
  assert.equal(configPlan?.path, file)
  assert.equal(configPlan?.action, 'create')
  assert.equal(configPlan?.redactContent, true)
  assert.equal(JSON.parse(JSON.stringify(configPlan)).content, undefined)
  assert.equal(observerPlan?.path, observerFile)
  assert.equal(observerPlan?.action, 'create')
  assert.equal(observerPlan?.redactContent, true)
  assert.equal(JSON.parse(JSON.stringify(observerPlan)).content, undefined)

  // dryRun writes nothing
  await applyPlan(plan, { dryRun: true })
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await assert.rejects(stat(observerFile), { code: 'ENOENT' })

  const applied = await applyPlan(plan)
  assert.doesNotMatch(JSON.stringify(applied), /BEGIN PRIVATE KEY/)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await stat(observerFile)).mode & 0o777, 0o600)
  assert.equal(await status(), 'installed')
  assert.equal((await planSetup(ctx)).hasChanges, false)
  assert.match(await read(), /src\/adapters\/openclaw-plugin/)

  // Verify valid Ed25519 read-only client identity without any gateway auth token persisted
  const identity = JSON.parse(await readObserver())
  assert.equal(identity.managedBy, 'agent-monitor')
  assert.equal(identity.enabled, true)
  assert.deepEqual(identity.scopes, ['operator.read', 'operator.approvals'])
  assert.match(identity.device.id, /^[a-f0-9]{64}$/)
  assert.match(identity.device.publicKey, /^[A-Za-z0-9_-]{43}$/)
  assert.match(identity.device.privateKeyPem, /BEGIN PRIVATE KEY/)
  assert.equal(Object.hasOwn(identity, 'token'), false)
  assert.equal(Object.hasOwn(identity, 'auth'), false)

  // Runtime path relocation updates openclaw.json while preserving paired Ed25519 device identity
  ctx.repoDir += ' moved'
  assert.equal(await status(), 'outdated')
  const updatePlan = await planSetup(ctx)
  assert.equal(updatePlan.needsBackup, true)
  assert.equal(updatePlan.files.find(f => f.role === 'config')?.action, 'update')
  assert.equal(updatePlan.files.find(f => f.role === 'gateway-observer')?.action, 'noop')
  const updated = await applyPlan(updatePlan)
  assert.equal(updated.backups.length, 1)
  assert.equal(await status(), 'installed')
  assert.ok((await read()).includes(JSON.stringify(join(ctx.repoDir, 'src/adapters/openclaw-plugin'))))
  assert.deepEqual(JSON.parse(await readObserver()), identity, 'Relocating runtime path must preserve device identity')

  // Simulate non-secret diagnostic status file present prior to uninstall
  await writeFile(statusFile, JSON.stringify({
    schemaVersion: 1,
    status: 'pairing_required',
    requestId: 'req-cleanup-1',
    updatedAt: '2026-12-29T12:05:00.000Z',
  }), { mode: 0o600 })

  // Uninstall removes both managed files, cleans up diagnostic status file and empty ~/.agent-monitor/openclaw dir
  const uninstallPlan = await planUninstall(ctx)
  assert.equal(uninstallPlan.files.find(f => f.role === 'config')?.action, 'delete')
  assert.equal(uninstallPlan.files.find(f => f.role === 'gateway-observer')?.action, 'delete')
  const removed = await applyPlan(uninstallPlan)
  assert.doesNotMatch(JSON.stringify(removed), /BEGIN PRIVATE KEY/)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await assert.rejects(stat(observerFile), { code: 'ENOENT' })
  await assert.rejects(stat(statusFile), { code: 'ENOENT' })
  await assert.rejects(stat(dirname(observerFile)), { code: 'ENOENT' })
  assert.equal((await planUninstall(ctx)).hasChanges, false)
})

test('OpenClaw uninstall preserves file when user adds custom fields after fresh install', async t => {
  const { ctx, file, read, status } = await fixture(t)
  await applyPlan(await planSetup(ctx))
  const created = await read()
  // User later adds gateway settings to the file created by setup
  const edited = created.replace(/^\{/, '{\n  // user added gateway\n  gateway: { port: 18789 },')
  await writeFile(file, edited, { mode: 0o600 })
  assert.equal(await status(), 'installed')

  await applyPlan(await planUninstall(ctx))
  const after = await read()
  assert.match(after, /\/\/ user added gateway/)
  assert.match(after, /port: 18789/)
  assert.doesNotMatch(after, /openclaw-plugin/)
  assert.equal(await status(), 'not_installed')
})

test('OpenClaw honors OPENCLAW_CONFIG_PATH, OPENCLAW_STATE_DIR and OPENCLAW_HOME precedence', async t => {
  const base = await mkdtemp(join(tmpdir(), 'am-oc-env-'))
  t.after(() => rm(base, { recursive: true, force: true }))

  const home1 = join(base, 'oc-home')
  const state1 = join(base, 'oc-state')
  const config1 = join(base, 'custom/my-openclaw.json5')

  const rHome = await inspectAll({ homeDir: base, env: { HOME: base, OPENCLAW_HOME: home1 }, harnesses: ['openclaw'] })
  assert.equal(rHome.harnesses[0].files[0].path, join(home1, '.openclaw/openclaw.json'))

  const rState = await inspectAll({
    homeDir: base,
    env: { HOME: base, OPENCLAW_HOME: home1, OPENCLAW_STATE_DIR: state1 },
    harnesses: ['openclaw'],
  })
  assert.equal(rState.harnesses[0].files[0].path, join(state1, 'openclaw.json'))

  const rConfig = await inspectAll({
    homeDir: base,
    env: { HOME: base, OPENCLAW_HOME: home1, OPENCLAW_STATE_DIR: state1, OPENCLAW_CONFIG_PATH: config1 },
    harnesses: ['openclaw'],
  })
  assert.equal(rConfig.harnesses[0].files[0].path, config1)
})

test('OpenClaw surgically preserves JSON5 comments, trailing commas, unquoted keys, single quotes, CRLF and secrets across all nesting shapes', async t => {
  const samples = [
    // Level 1: no plugins key, trailing commas, comments, unquoted keys, secrets
    `{
  // OpenClaw personal configuration
  /* block comment with "quotes" and // nested */
  gateway: {
    mode: 'local',
    port: 18789,
    auth: {
      mode: 'token',
      token: 'SECRET_GATEWAY_TOKEN_123', // keep secret
    },
  },
  models: {
    apiKey: "sk-SECRET_API_KEY_999999999999",
  },
}\n`,
    // Level 1 without trailing comma + inline comment on last property
    `{\r\n  gateway: {\r\n    auth: { token: "SECRET_CRLF_TOKEN" }\r\n  } // end of gateway\r\n}\r\n`,
    // Level 1 single-line JSON5
    `{ gateway: { auth: { token: 'SECRET_INLINE_TOKEN' } } }`,
    // Level 2: plugins exists without load
    `{
  gateway: { auth: { token: 'SECRET_L2' } },
  plugins: {
    // keep enabled flag
    enabled: true,
  },
}\n`,
    // Level 3: plugins.load exists without paths
    `{
  gateway: { auth: { token: 'SECRET_L3' } },
  plugins: {
    load: {
      watch: false // no trailing comma
    }
  }
}\n`,
    // Level 4: plugins.load.paths exists (multi-line with single quotes, no trailing comma)
    `{
  gateway: { auth: { token: 'SECRET_L4_MULTI' } },
  plugins: {
    load: {
      // existing custom plugin list
      paths: [
        '/Users/me/custom-plugin-a',
        '/Users/me/custom-plugin-b' // keep this comment
      ],
    },
  },
}\n`,
    // Level 4: plugins.load.paths exists (single-line)
    `{ gateway: { auth: { token: 'SECRET_L4_SINGLE' } }, plugins: { load: { paths: ['/custom/one'] } } }\n`,
    // Level 4: plugins.load.paths exists empty
    `{ gateway: { auth: { token: 'SECRET_L4_EMPTY' } }, plugins: { load: { paths: [] } } }\n`,
    // Rich JSON5 syntax: hex, leading/trailing decimals, +/-Infinity, NaN, line continuations, marker text inside string literal
    `{
  $custom_key: 0x1A,
  ratio: .5,
  whole: 5.,
  signed: +42,
  unbounded: -Infinity,
  missing: NaN,
  note: 'contains // agent-monitor:openclaw inside string \\\ncontinued line',
  gateway: { auth: { token: 'SECRET_RICH_JSON5' } },
}\n`,
  ]

  for (const original of samples) {
    const { ctx, file, status, read } = await fixture(t, original, { mode: 0o644 })
    assert.equal(await status(), 'not_installed')

    const plan = await planSetup(ctx)
    assert.equal(await read(), original, 'planSetup must never mutate disk')
    assert.equal(plan.needsBackup, true)
    assert.doesNotMatch(JSON.stringify(plan), /SECRET_/)

    const applied = await applyPlan(plan)
    assert.doesNotMatch(JSON.stringify(applied), /SECRET_/)
    assert.equal(applied.backups.length, 1)
    assert.equal(await readFile(applied.backups[0].backupPath, 'utf8'), original)
    assert.equal((await stat(file)).mode & 0o777, 0o600, 'openclaw.json must be written with 0600 permissions')
    assert.equal(await status(), 'installed')
    assert.equal((await planSetup(ctx)).hasChanges, false)
    assert.doesNotMatch(JSON.stringify(await inspectAll(ctx)), /SECRET_/)

    // Relocate runtime path while preserving everything else
    ctx.repoDir += ' relocated'
    assert.equal(await status(), 'outdated')
    await applyPlan(await planSetup(ctx))
    assert.equal(await status(), 'installed')

    // Precision uninstall restores exact byte-for-byte original JSON5 (comments, quotes, trailing commas, CRLF, secrets)
    const uninstallPlan = await planUninstall(ctx)
    assert.doesNotMatch(JSON.stringify(uninstallPlan), /SECRET_/)
    await applyPlan(uninstallPlan)
    assert.equal(await read(), original)
    assert.equal(await status(), 'not_installed')
  }
})

test('OpenClaw rejects symlinks and corrupted JSON5 safely without leaking secrets or blocking batch harnesses', async t => {
  const validators = await compileSetupRpcValidators()

  const corruptCases = [
    '{ gateway: { auth: { token: "SECRET_BROKEN_COMMENT" } } /* unterminated',
    '{ gateway: { auth: { token: "SECRET_UNTERMINATED_STR\n" } } }',
    '{ gateway: { auth: { token: "SECRET_TRAILING_GARBAGE" } } } trailing',
    '["SECRET_ARRAY_ROOT"]',
    '{ gateway: { auth: { token: "SECRET_BAD_PLUGINS" } }, plugins: true }',
    '{ gateway: { auth: { token: "SECRET_BAD_PATHS" } }, plugins: { load: { paths: "not-an-array" } } }',
    '{ gateway: { auth: { token: "SECRET_NON_STRING_PATH" } }, plugins: { load: { paths: [42] } } }',
    '{'.repeat(140) + '"secret":"SECRET_DEEP"' + '}'.repeat(140),
  ]

  for (const broken of corruptCases) {
    const { homeDir, file, read } = await fixture(t, broken)
    const baseReq = {
      homeDir,
      repoDir: REPO_ROOT,
      nodePath: process.execPath,
      pathEnv: '',
      isolateEnv: true,
      harnesses: ['openclaw', 'claude'],
    }

    const inspected = await executeSetupRpc({ ...baseReq, action: 'inspect' })
    assert.equal(validators.inspection(inspected), true, JSON.stringify(validators.inspection.errors))
    assert.equal(inspected.harnesses[0].status, 'invalid_config')
    assert.doesNotMatch(JSON.stringify(inspected), /SECRET_/)

    const setupPlan = await executeSetupRpc({ ...baseReq, action: 'plan-setup' })
    assert.equal(validators.plan(setupPlan), true, JSON.stringify(validators.plan.errors))
    assert.equal(setupPlan.hasErrors, true)
    assert.equal(setupPlan.hasChanges, true)
    assert.equal(setupPlan.files.find(f => f.harness === 'openclaw')?.action, 'skip')
    assert.equal(setupPlan.files.find(f => f.harness === 'claude')?.action, 'create')
    assert.doesNotMatch(JSON.stringify(setupPlan), /SECRET_/)

    const applied = await executeSetupRpc({ ...baseReq, action: 'apply-setup' })
    assert.equal(validators.apply(applied), true, JSON.stringify(validators.apply.errors))
    assert.doesNotMatch(JSON.stringify(applied), /SECRET_/)
    assert.ok(applied.applied.skipped.every(f => f.harness === 'openclaw'))
    assert.equal(applied.applied.skipped.length, 2)
    assert.deepEqual(applied.applied.created.map(f => f.harness), ['claude'])
    assert.equal(await read(), broken, 'Corrupt openclaw.json must remain byte-for-byte untouched')
  }

  // Symlink protection via lstat
  const { homeDir, file } = await fixture(t)
  const external = join(homeDir, 'external-secret.json')
  const externalContent = '{ gateway: { auth: { token: "SECRET_SYMLINK_TARGET" } } }\n'
  await writeFile(external, externalContent, { mode: 0o600 })
  await mkdir(dirname(file), { recursive: true })
  await symlink(external, file)

  const baseReq = {
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw', 'claude'],
  }
  const applied = await executeSetupRpc({ ...baseReq, action: 'apply-setup' })
  assert.equal(validators.apply(applied), true, JSON.stringify(validators.apply.errors))
  assert.equal(applied.inspection.harnesses.find(h => h.harness === 'openclaw')?.status, 'invalid_config')
  assert.equal(applied.inspection.harnesses.find(h => h.harness === 'claude')?.status, 'installed')
  assert.equal(await readFile(external, 'utf8'), externalContent, 'Symlink target must never be modified')
  assert.doesNotMatch(JSON.stringify(applied), /SECRET_/)
})

test('OpenClaw detects manual edits, unmanaged duplicates and conflicts without touching user config', async t => {
  const conflictCases = [
    // Unmanaged existing path matching our plugin directory
    `{
  gateway: { auth: { token: "SECRET_UNMANAGED" } },
  plugins: { load: { paths: ["/other/repo/src/adapters/openclaw-plugin"] } },
}\n`,
    // Manual edit changed managed path while leaving marker
    `{
  gateway: { auth: { token: "SECRET_EDITED" } },
  plugins: { load: { paths: ["/custom/edited/plugin"] } }, // agent-monitor:openclaw
}\n`,
    // Tampered marker text
    `{
  gateway: { auth: { token: "SECRET_TAMPERED" } },
  plugins: { load: { paths: ["/repo/src/adapters/openclaw-plugin"] } }, // agent-monitor:openclaw-custom
}\n`,
    // Duplicate managed marker
    `{
  plugins: {
    load: {
      paths: [
        "/a/src/adapters/openclaw-plugin", // agent-monitor:openclaw
        "/b/src/adapters/openclaw-plugin", // agent-monitor:openclaw
      ],
    },
  },
}\n`,
    // Duplicate plugins key
    `{
  plugins: { enabled: true },
  plugins: { load: { paths: [] } },
}\n`,
  ]

  for (const original of conflictCases) {
    const { ctx, status, read } = await fixture(t, original)
    assert.equal(await status(), 'conflict')
    for (const plan of [await planSetup(ctx), await planUninstall(ctx)]) {
      assert.equal(plan.files[0].action, 'skip')
      assert.equal(plan.hasChanges, false)
      assert.doesNotMatch(JSON.stringify(plan), /SECRET_/)
      await applyPlan(plan)
      assert.equal(await read(), original)
    }
  }
})

test('OpenClaw preserves sibling user edits added inside managed wrapper after setup and enforces TOCTOU verify()', async t => {
  const original = `{
  gateway: { auth: { token: 'SECRET_POST_EDIT' } },
}\n`
  const { ctx, file, read, status } = await fixture(t, original)

  // Stale plan rejected if content changes before apply
  const stalePlan = await planSetup(ctx)
  const modified = original.replace('SECRET_POST_EDIT', 'SECRET_CHANGED')
  await writeFile(file, modified, { mode: 0o600 })
  await assert.rejects(applyPlan(stalePlan), /变化/)
  assert.equal(await read(), modified)

  // Stale plan rejected if file mode changes before apply
  const staleModePlan = await planSetup(ctx)
  await chmod(file, 0o644)
  await assert.rejects(applyPlan(staleModePlan), /变化/)

  // Fresh setup succeeds
  await applyPlan(await planSetup(ctx))
  assert.equal(await status(), 'installed')

  // User adds sibling key and sibling plugin path inside our inserted wrapper
  const afterInstall = await read()
  const withUserAdditions = afterInstall.replace(
    `"load": { "paths": [${JSON.stringify(join(ctx.repoDir, 'src/adapters/openclaw-plugin'))}] }`,
    `"enabled": true, "load": { "paths": ["/user/extra-plugin", ${JSON.stringify(join(ctx.repoDir, 'src/adapters/openclaw-plugin'))}] }`,
  )
  await writeFile(file, withUserAdditions, { mode: 0o600 })
  assert.equal(await status(), 'installed')

  // Uninstall removes ONLY our plugin path and marker while keeping user's enabled flag and extra plugin
  await applyPlan(await planUninstall(ctx))
  const afterUninstall = await read()
  assert.match(afterUninstall, /"enabled": true/)
  assert.match(afterUninstall, /\/user\/extra-plugin/)
  assert.doesNotMatch(afterUninstall, /openclaw-plugin/)
  assert.doesNotMatch(afterUninstall, /agent-monitor:openclaw/)
  assert.equal(await status(), 'not_installed')
})

test('OpenClaw surfaces secret-free manualGuidance for plugins.allow and plugins.deny without mutating them', async t => {
  const original = `{
  gateway: { auth: { token: 'SECRET_GUIDANCE' } },
  plugins: {
    allow: ['other-plugin'],
    deny: ['agent-monitor'],
  },
}\n`
  const { ctx, inspect, read } = await fixture(t, original)
  const report = await inspect()
  assert.equal(report.status, 'not_installed')
  assert.equal(report.manualGuidance.length, 1)
  assert.match(report.manualGuidance[0], /plugins\.allow/)
  assert.match(report.manualGuidance[0], /plugins\.deny/)
  assert.doesNotMatch(JSON.stringify(report), /SECRET_GUIDANCE/)

  await applyPlan(await planSetup(ctx))
  const written = await read()
  assert.match(written, /allow: \['other-plugin'\]/)
  assert.match(written, /deny: \['agent-monitor'\]/)
})

test('OpenClaw CLI setup, status and uninstall work end-to-end with schema-valid setup-rpc', async t => {
  const validators = await compileSetupRpcValidators()
  const { homeDir, file } = await fixture(t)
  const bin = join(REPO_ROOT, 'bin/agent-monitor.js')
  const run = (...args) => {
    const result = spawnSync(process.execPath, [bin, ...args, '--harness', 'openclaw'], {
      env: { HOME: homeDir, PATH: process.env.PATH },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }

  assert.match(run('setup', '--yes'), /OpenClaw/)
  assert.match(run('status'), /openclaw: installed/)
  assert.match(await readFile(file, 'utf8'), /src\/adapters\/openclaw-plugin/)

  // Validate setup-rpc responses against strict setup-rpc.schema.json
  const rpcBase = {
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw'],
  }
  const insp = await executeSetupRpc({ ...rpcBase, action: 'inspect' })
  assert.equal(validators.inspection(insp), true, JSON.stringify(validators.inspection.errors))
  assert.equal(insp.harnesses[0].status, 'installed')

  const unPlan = await executeSetupRpc({ ...rpcBase, action: 'plan-uninstall' })
  assert.equal(validators.plan(unPlan), true, JSON.stringify(validators.plan.errors))
  assert.equal(unPlan.files[0].action, 'delete')

  run('uninstall', '--yes')
  assert.match(run('status'), /openclaw: not_installed/)
  await assert.rejects(stat(file), { code: 'ENOENT' })
})

test('OpenClaw gateway-observer handles partial upgrade, symlink/conflict guards, pairing required manualGuidance, and never persists gateway token', async t => {
  const validators = await compileSetupRpcValidators()
  const original = `{
  gateway: {
    mode: 'local',
    port: 18789,
    auth: {
      mode: 'token',
      token: 'SECRET_GATEWAY_TOKEN_NEVER_PERSIST',
    },
  },
}\n`
  const { homeDir, ctx, observerFile, statusFile, inspect, status, readObserver } = await fixture(t, original)

  // Install both files
  await applyPlan(await planSetup(ctx))
  assert.equal(await status(), 'installed')
  assert.doesNotMatch(await readObserver(), /SECRET_GATEWAY_TOKEN_NEVER_PERSIST/)

  // Simulate pairing_required status with requestId -> inspect & setup-rpc surface openclaw devices approve
  await writeFile(statusFile, JSON.stringify({
    schemaVersion: 1,
    status: 'pairing_required',
    requestId: 'req-pair-42',
    updatedAt: '2026-12-29T12:10:00.000Z',
  }), { mode: 0o600 })

  const rpcBase = {
    homeDir,
    repoDir: ctx.repoDir,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw'],
  }
  const pairingInspect = await executeSetupRpc({ ...rpcBase, action: 'inspect' })
  assert.equal(validators.inspection(pairingInspect), true, JSON.stringify(validators.inspection.errors))
  const ocPairing = pairingInspect.harnesses[0]
  assert.equal(ocPairing.status, 'installed')
  assert.ok(ocPairing.manualGuidance.some(g => g.includes('openclaw devices approve req-pair-42')))
  assert.doesNotMatch(JSON.stringify(pairingInspect), /SECRET_GATEWAY_TOKEN_NEVER_PERSIST/)
  assert.doesNotMatch(JSON.stringify(pairingInspect), /BEGIN PRIVATE KEY/)

  // Simulate pairing_required without requestId (or invalid requestId containing secret-like chars)
  await writeFile(statusFile, JSON.stringify({
    schemaVersion: 1,
    status: 'pairing_required',
    requestId: 'bad token SECRET_GATEWAY_TOKEN_NEVER_PERSIST',
    updatedAt: '2026-12-29T12:11:00.000Z',
  }), { mode: 0o600 })
  const fallbackInspect = await inspect()
  assert.ok(fallbackInspect.manualGuidance.some(g => g.includes('openclaw devices approve')))
  assert.doesNotMatch(JSON.stringify(fallbackInspect), /SECRET_GATEWAY_TOKEN_NEVER_PERSIST/)

  // Removing gateway-observer.json while openclaw.json stays installed produces partial status and setup finishes it
  await rm(observerFile)
  assert.equal(await status(), 'partial')
  const partialPlan = await planSetup(ctx)
  assert.equal(partialPlan.files.find(f => f.role === 'config')?.action, 'noop')
  assert.equal(partialPlan.files.find(f => f.role === 'gateway-observer')?.action, 'create')
  await applyPlan(partialPlan)
  assert.equal(await status(), 'installed')

  // Unmanaged file at gateway-observer.json -> conflict, skips safely
  await writeFile(observerFile, JSON.stringify({ custom: 'SECRET_UNMANAGED_OBS' }), { mode: 0o600 })
  assert.equal(await status(), 'conflict')
  const conflictPlan = await planSetup(ctx)
  assert.equal(conflictPlan.hasChanges, false)
  assert.ok(conflictPlan.files.every(f => f.action === 'skip'))
  assert.doesNotMatch(JSON.stringify(conflictPlan), /SECRET_UNMANAGED_OBS/)

  // Symlink at gateway-observer.json -> invalid_config, skips safely without touching target
  const external = join(homeDir, 'external-observer.json')
  await writeFile(external, '{"secret":"SECRET_OBS_SYMLINK"}', { mode: 0o600 })
  await rm(observerFile)
  await symlink(external, observerFile)
  assert.equal(await status(), 'invalid_config')
  const symPlan = await planSetup(ctx)
  assert.equal(symPlan.hasChanges, false)
  assert.ok(symPlan.files.every(f => f.action === 'skip'))
  await applyPlan(symPlan)
  assert.equal(await readFile(external, 'utf8'), '{"secret":"SECRET_OBS_SYMLINK"}')
  assert.doesNotMatch(JSON.stringify(symPlan), /SECRET_OBS_SYMLINK/)
})

async function collectFilesRecursive(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectFilesRecursive(full))
    } else {
      files.push(full)
    }
  }
  return files
}

test('OpenClaw uninstall never archives gateway-observer Ed25519 private key in backups (F4)', async t => {
  const validators = await compileSetupRpcValidators()
  const original = `{ gateway: { mode: 'local', port: 18789 } }\n`
  const { homeDir, ctx, observerFile, statusFile, file } = await fixture(t, original)

  const rpcBase = {
    homeDir,
    repoDir: ctx.repoDir,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw'],
  }

  const setupRes = await executeSetupRpc({ ...rpcBase, action: 'apply-setup' })
  assert.equal(validators.apply(setupRes), true, JSON.stringify(validators.apply.errors))
  await writeFile(statusFile, JSON.stringify({ schemaVersion: 1, status: 'pairing_required', requestId: 'req-1' }), { mode: 0o600 })

  const unRes = await executeSetupRpc({ ...rpcBase, action: 'apply-uninstall' })
  assert.equal(validators.apply(unRes), true, JSON.stringify(validators.apply.errors))

  // openclaw.json was restored (and backed up); gateway-observer.json was deleted WITHOUT any backup copy!
  assert.equal(await readFile(file, 'utf8'), original)
  await assert.rejects(stat(observerFile), { code: 'ENOENT' })
  await assert.rejects(stat(statusFile), { code: 'ENOENT' })
  assert.equal(unRes.applied.backups.some(b => b.sourcePath === observerFile), false, 'gateway-observer.json must not be listed in backups')

  const backupFiles = await collectFilesRecursive(join(homeDir, '.agent-monitor', 'backups'))
  assert.equal(backupFiles.some(p => p.endsWith('gateway-observer.json')), false, 'Zero backup copies of gateway-observer.json may exist')
  for (const backupPath of backupFiles) {
    const content = await readFile(backupPath, 'utf8')
    assert.doesNotMatch(content, /BEGIN PRIVATE KEY/, `Ed25519 private key must never appear in backup ${backupPath}`)
  }
})

test('OpenClaw uninstall still removes healthy gateway-observer.json and status when openclaw.json is invalid_config or conflict (F4)', async t => {
  const validators = await compileSetupRpcValidators()

  for (const scenario of [
    {
      name: 'invalid_config',
      brokenConfig: '{ gateway: { auth: { token: "SECRET_BROKEN" } /* unterminated',
      expectedConfigStatus: 'invalid_config',
    },
    {
      name: 'conflict',
      brokenConfig: '{ plugins: { load: { paths: ["/other/src/adapters/openclaw-plugin"] } } }\n',
      expectedConfigStatus: 'conflict',
    },
  ]) {
    const { homeDir, ctx, file, observerFile, statusFile } = await fixture(t)
    const rpcBase = {
      homeDir,
      repoDir: ctx.repoDir,
      nodePath: process.execPath,
      pathEnv: '',
      isolateEnv: true,
      harnesses: ['openclaw'],
    }

    // Install cleanly first so gateway-observer.json is managed
    await executeSetupRpc({ ...rpcBase, action: 'apply-setup' })
    await writeFile(statusFile, JSON.stringify({ schemaVersion: 1, status: 'pairing_required', requestId: 'req-2' }), { mode: 0o600 })

    // Corrupt or conflict openclaw.json after install
    await writeFile(file, scenario.brokenConfig, { mode: 0o600 })

    const unPlan = await executeSetupRpc({ ...rpcBase, action: 'plan-uninstall' })
    assert.equal(validators.plan(unPlan), true, `${scenario.name} plan: ${JSON.stringify(validators.plan.errors)}`)
    assert.equal(unPlan.hasChanges, true, `${scenario.name}: uninstall plan must still delete gateway-observer.json`)
    assert.equal(unPlan.needsBackup, false, `${scenario.name}: deleting only gateway-observer.json needs zero backups`)
    const cfgFile = unPlan.files.find(f => f.role === 'config')
    const obsFile = unPlan.files.find(f => f.role === 'gateway-observer')
    assert.equal(cfgFile?.action, 'skip', `${scenario.name}: openclaw.json must be skipped`)
    assert.equal(cfgFile?.status, scenario.expectedConfigStatus)
    assert.equal(obsFile?.action, 'delete', `${scenario.name}: gateway-observer.json must still be deleted`)

    const applied = await executeSetupRpc({ ...rpcBase, action: 'apply-uninstall' })
    assert.equal(validators.apply(applied), true, `${scenario.name} apply: ${JSON.stringify(validators.apply.errors)}`)
    assert.equal(await readFile(file, 'utf8'), scenario.brokenConfig, `${scenario.name}: openclaw.json must remain untouched`)
    await assert.rejects(stat(observerFile), { code: 'ENOENT' })
    await assert.rejects(stat(statusFile), { code: 'ENOENT' })
    await assert.rejects(stat(dirname(observerFile)), { code: 'ENOENT' })

    const backupFiles = await collectFilesRecursive(join(homeDir, '.agent-monitor', 'backups'))
    assert.equal(backupFiles.length, 0, `${scenario.name}: zero backups (and zero private keys) created`)
  }
})
