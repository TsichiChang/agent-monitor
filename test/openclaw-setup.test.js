import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
    ctx,
    inspect,
    status,
    read: () => readFile(defaultFile, 'utf8'),
  }
}

test('OpenClaw setup creates fresh config with 0600 mode, relocates runtime path, and deletes only if still empty on uninstall', async t => {
  const { ctx, status, file, read } = await fixture(t)
  assert.equal(await status(), 'not_installed')

  const plan = await planSetup(ctx)
  assert.equal(plan.files.length, 1)
  assert.equal(plan.files[0].path, file)
  assert.equal(plan.files[0].action, 'create')
  assert.equal(plan.files[0].redactContent, true)
  assert.equal(JSON.parse(JSON.stringify(plan.files[0])).content, undefined)

  // dryRun writes nothing
  await applyPlan(plan, { dryRun: true })
  await assert.rejects(stat(file), { code: 'ENOENT' })

  await applyPlan(plan)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal(await status(), 'installed')
  assert.equal((await planSetup(ctx)).hasChanges, false)
  assert.match(await read(), /src\/adapters\/openclaw-plugin/)

  // Runtime path relocation: outdated -> installed
  ctx.repoDir += ' moved'
  assert.equal(await status(), 'outdated')
  const updatePlan = await planSetup(ctx)
  assert.equal(updatePlan.needsBackup, true)
  const updated = await applyPlan(updatePlan)
  assert.equal(updated.backups.length, 1)
  assert.equal(await status(), 'installed')
  assert.ok((await read()).includes(JSON.stringify(join(ctx.repoDir, 'src/adapters/openclaw-plugin'))))

  // Uninstall removes file created empty by setup
  await applyPlan(await planUninstall(ctx))
  await assert.rejects(stat(file), { code: 'ENOENT' })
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
    assert.deepEqual(applied.applied.skipped.map(f => f.harness), ['openclaw'])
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
