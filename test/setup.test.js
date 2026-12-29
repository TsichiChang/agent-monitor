import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyPlan,
  inspectAll,
  planSetup,
  planUninstall,
} from '../src/setup/index.js'
import {
  isManagedCommand,
  quoteShellArg,
  splitShellArgs,
} from '../src/setup/commands.js'

const EXPECTED_CLAUDE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionEnd',
  'PreToolUse',
  'PermissionRequest',
  'PermissionDenied',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Elicitation',
  'ElicitationResult',
  'PreCompact',
  'PostCompact',
  'SubagentStart',
  'SubagentStop',
  'TeammateIdle',
]

const EXPECTED_CODEX_EVENTS = [
  'SessionStart',
  'SubagentStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreModelRequest',
  'PostModelRequest',
  'PreCompact',
  'PostCompact',
  'Interrupt',
  'Stop',
  'SubagentStop',
  'SessionEnd',
]

const EXPECTED_SYNC_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'SessionEnd',
])

async function inspectOne(harness, ctx) {
  return (await inspectAll({ ...ctx, harnesses: [harness] })).harnesses[0]
}

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const BIN_PATH = join(REPO_ROOT, 'bin', 'agent-monitor.js')

async function makeTempDir(prefix = 'agent-monitor-setup-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function createFakeExecutable(dir, name, executable = true) {
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, name)
  await writeFile(filePath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(filePath, executable ? 0o755 : 0o644)
  return filePath
}

async function writeJson(filePath, data, mode) {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  if (mode !== undefined) await chmod(filePath, mode)
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

async function exists(filePath) {
  try {
    await stat(filePath)
    return true
  } catch {
    return false
  }
}

test('Repository dependency check distinguishes ready, missing_validators and missing_dependencies', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const base = { homeDir, env: { HOME: homeDir }, pathEnv: '', harnesses: [] }

    const emptyRepo = join(root, 'empty')
    await mkdir(emptyRepo, { recursive: true })
    assert.equal((await inspectAll({ ...base, repoDir: emptyRepo })).repo.status, 'missing_dependencies')

    const noValidatorsRepo = join(root, 'no-validators')
    await mkdir(join(noValidatorsRepo, 'node_modules'), { recursive: true })
    assert.equal((await inspectAll({ ...base, repoDir: noValidatorsRepo })).repo.status, 'missing_validators')

    const readyRepo = join(root, 'ready')
    await mkdir(join(readyRepo, 'node_modules'), { recursive: true })
    await mkdir(join(readyRepo, 'src'), { recursive: true })
    await writeFile(join(readyRepo, 'src', 'validators.cjs'), 'module.exports = {}\n', 'utf8')
    assert.equal((await inspectAll({ ...base, repoDir: readyRepo })).repo.status, 'ready')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Harness detection checks PATH executables, config directories, defaultSelected and env overrides', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    const customClaudeDir = join(root, 'custom-claude')
    const customCodexDir = join(root, 'custom-codex')

    // claude: both executable and custom CLAUDE_CONFIG_DIR
    const claudeBin = await createFakeExecutable(binDir, 'claude', true)
    await mkdir(customClaudeDir, { recursive: true })

    // codex: config dir only (CODEX_HOME), plus a non-executable decoy in PATH
    await createFakeExecutable(binDir, 'codex', false)
    await mkdir(customCodexDir, { recursive: true })

    // agy: executable only (no config dir), plus a directory named pi in PATH (must be ignored)
    const agyBin = await createFakeExecutable(binDir, 'agy', true)
    await mkdir(join(binDir, 'pi'), { recursive: true })

    // bun available in PATH
    const bunBin = await createFakeExecutable(binDir, 'bun', true)

    const env = {
      HOME: homeDir,
      PATH: binDir,
      CLAUDE_CONFIG_DIR: customClaudeDir,
      CODEX_HOME: customCodexDir,
    }
    const detected = await inspectAll({ homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT })
    assert.equal(detected.bunPath, bunBin)

    const byName = Object.fromEntries(detected.harnesses.map(h => [h.harness, h]))

    // Both executable and config dir
    assert.equal(byName.claude.executablePath, claudeBin)
    assert.equal(byName.claude.hasConfigDir, true)
    assert.deepEqual(byName.claude.existingConfigDirs, [customClaudeDir])
    assert.equal(byName.claude.defaultSelected, true)

    // Config dir only (non-executable file ignored)
    assert.equal(byName.codex.executablePath, null)
    assert.equal(byName.codex.hasConfigDir, true)
    assert.deepEqual(byName.codex.existingConfigDirs, [customCodexDir])
    assert.equal(byName.codex.defaultSelected, false)

    // Executable only
    assert.equal(byName.agy.executablePath, agyBin)
    assert.equal(byName.agy.hasConfigDir, false)
    assert.equal(byName.agy.defaultSelected, true)

    // Neither (directory named pi in PATH ignored)
    assert.equal(byName.pi.executablePath, null)
    assert.equal(byName.pi.hasConfigDir, false)
    assert.equal(byName.pi.defaultSelected, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('POSIX shell quoting, tokenization and managed-command recognition handle spaces and quotes safely', () => {
  assert.equal(quoteShellArg('/usr/local/bin/node'), '/usr/local/bin/node')
  assert.equal(quoteShellArg("/Users/o'connor/my repo/bin/agent-monitor.js"), "'/Users/o'\\''connor/my repo/bin/agent-monitor.js'")

  const quotedCmd = `${quoteShellArg('/opt/my bun/bun')} --no-env-file --no-install ${quoteShellArg("/Users/o'connor/my repo/bin/agent-monitor.js")} hook claude --sync`
  assert.deepEqual(splitShellArgs(quotedCmd), [
    '/opt/my bun/bun',
    '--no-env-file',
    '--no-install',
    "/Users/o'connor/my repo/bin/agent-monitor.js",
    'hook',
    'claude',
    '--sync',
  ])
  assert.equal(isManagedCommand(quotedCmd, 'hook', 'claude', { allowedFlags: ['--sync'] }), true)
  assert.equal(isManagedCommand(quotedCmd, 'hook', 'claude'), false)
  assert.equal(isManagedCommand(quotedCmd, 'hook', 'codex', { allowedFlags: ['--sync'] }), false)
  assert.equal(isManagedCommand("sh -c 'tee >(/usr/bin/node /repo/bin/agent-monitor.js statusline agy) | /my/status'", 'statusline', 'agy'), false)
  assert.equal(isManagedCommand('/usr/bin/node /repo/bin/agent-monitor.js statusline agy | cat', 'statusline', 'agy'), false)
})

test('Managed setup preserves user fields, stays idempotent, migrates paths and switches runtime/sync', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const repoV1 = join(root, "o'connor repo v1")
    const repoV2 = join(root, 'repo v2')
    const nodePath = join(root, 'my node', 'node')
    const bunPath = join(root, 'my bun', 'bun')
    const fixedNow = () => new Date('2026-12-14T12:34:56.789Z')

    // Pre-populate user configs across all three JSON targets
    const claudeSettingsPath = join(homeDir, '.claude', 'settings.json')
    await writeJson(claudeSettingsPath, {
      theme: 'dark',
      hooks: {
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: '/usr/local/bin/user-start.sh' }] }],
        CustomUserEvent: [{ hooks: [{ type: 'command', command: '/usr/local/bin/custom.sh' }] }],
      },
    }, 0o600)

    const codexHooksPath = join(homeDir, '.codex', 'hooks.json')
    await writeJson(codexHooksPath, {
      keepMe: true,
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/codex-user-stop.sh' }] }],
        PermissionRequest: [{ hooks: [{ type: 'command', command: '/old/node /old/agent-monitor/bin/agent-monitor.js hook codex', async: true }] }],
      },
    })

    const agyHooksPath = join(homeDir, '.gemini', 'config', 'hooks.json')
    await writeJson(agyHooksPath, {
      'user-group': {
        SessionStart: [{ command: '/usr/local/bin/agy-user.sh' }],
      },
    })

    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    await writeJson(agySettingsPath, { model: 'gemini-3' })

    const baseCtx = { homeDir, env: { HOME: homeDir }, pathEnv: '', repoDir: repoV1, nodePath, bunPath, now: fixedNow }

    // 1. First install (node, async)
    const plan1 = await planSetup(baseCtx)
    assert.equal(plan1.hasChanges, true)
    const res1 = await applyPlan(plan1)
    assert.equal(res1.created.length, 7) // pi extension, DSH Web/Desktop profiles, OpenClaw config & gateway-observer, Hermes plugin.yaml & __init__.py
    assert.equal(res1.updated.length, 4) // claude, codex, agy hooks, agy settings updated
    assert.equal(res1.backups.length, 4)

    // Verify backup directory permissions (0700) and verbatim backup content
    const backupDirStat = await stat(res1.backupDir)
    assert.equal(backupDirStat.mode & 0o777, 0o700)
    const backedUpClaude = await readJson(join(res1.backupDir, '.claude', 'settings.json'))
    assert.equal(backedUpClaude.theme, 'dark')
    assert.equal(backedUpClaude.hooks.Stop, undefined)

    // Verify existing file mode preserved (0600 on claude settings.json)
    assert.equal((await stat(claudeSettingsPath)).mode & 0o777, 0o600)
    // Verify no leftover .tmp files
    assert.deepEqual(await readdir(join(homeDir, '.claude')), ['settings.json'])

    // Verify claude has all 19 events + preserved user settings & hooks
    const claudeJson = await readJson(claudeSettingsPath)
    assert.equal(claudeJson.theme, 'dark')
    assert.equal(claudeJson.hooks.CustomUserEvent.length, 1)
    assert.equal(claudeJson.hooks.SessionStart.length, 2)
    assert.equal(claudeJson.hooks.SessionStart[0].matcher, 'startup')
    for (const event of EXPECTED_CLAUDE_EVENTS) {
      const entries = claudeJson.hooks[event].flatMap(g => g.hooks)
      const managed = entries.filter(e => isManagedCommand(e.command, 'hook', 'claude', { allowedFlags: ['--sync'] }))
      assert.equal(managed.length, 1, `expected 1 managed claude entry for ${event}`)
      assert.equal(managed[0].async, true)
    }

    // Verify codex has all 13 events, NO PermissionRequest, and preserved user hooks
    const codexJson = await readJson(codexHooksPath)
    assert.equal(codexJson.keepMe, true)
    assert.equal(codexJson.hooks.PermissionRequest, undefined)
    assert.equal(codexJson.hooks.Stop.length, 2)
    for (const event of EXPECTED_CODEX_EVENTS) {
      const entries = codexJson.hooks[event].flatMap(g => g.hooks)
      const managed = entries.filter(e => isManagedCommand(e.command, 'hook', 'codex', { allowedFlags: ['--sync'] }))
      assert.equal(managed.length, 1, `expected 1 managed codex entry for ${event}`)
      assert.equal(managed[0].async, true)
    }

    // Verify agy hooks and statusLine
    const agyHooks = await readJson(agyHooksPath)
    assert.ok(agyHooks['user-group'])
    assert.equal(agyHooks['agent-monitor'].SessionStart.length, 1)
    assert.equal(agyHooks['agent-monitor'].PreToolUse[0].matcher, '*')
    assert.equal(agyHooks['agent-monitor'].PostToolUse[0].matcher, '*')
    const agySettings = await readJson(agySettingsPath)
    assert.equal(agySettings.model, 'gemini-3')
    assert.equal(agySettings.statusLine.type, 'command')
    assert.equal(agySettings.statusLine.stack_with_default, true)

    // Verify pi extension content
    const piExtPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    const piContent = await readFile(piExtPath, 'utf8')
    assert.equal(
      piContent,
      `export { default } from '${join(repoV1, 'src', 'adapters', 'pi.js').replaceAll("'", "\\'")}'\n`,
    )

    // 2. Idempotent re-run produces zero changes and zero backups
    const inspected1 = await inspectAll(baseCtx)
    for (const h of inspected1.harnesses) assert.equal(h.status, 'installed', `${h.harness} should be installed`)
    const planIdempotent = await planSetup(baseCtx)
    assert.equal(planIdempotent.hasChanges, false)
    const resIdempotent = await applyPlan(planIdempotent)
    assert.equal(resIdempotent.created.length, 0)
    assert.equal(resIdempotent.updated.length, 0)
    assert.equal(resIdempotent.backups.length, 0)

    // 3. Migrate repo path + switch to bun runtime + sync mode
    const migratedCtx = {
      ...baseCtx,
      repoDir: repoV2,
      runtime: 'bun',
      sync: true,
      now: () => new Date('2026-12-14T12:40:00.000Z'),
    }
    const beforeMigrate = await inspectAll(migratedCtx)
    for (const h of beforeMigrate.harnesses) assert.equal(h.status, 'outdated', `${h.harness} should be outdated`)

    const planMigrate = await planSetup(migratedCtx)
    assert.equal(planMigrate.hasChanges, true)
    await applyPlan(planMigrate)

    const afterMigrate = await inspectAll(migratedCtx)
    for (const h of afterMigrate.harnesses) assert.equal(h.status, 'installed', `${h.harness} should be installed after migrate`)

    // Check bun flags and sync vs async events on claude & codex without duplicates
    const claudeMigrated = await readJson(claudeSettingsPath)
    for (const event of EXPECTED_CLAUDE_EVENTS) {
      const managed = claudeMigrated.hooks[event]
        .flatMap(g => g.hooks)
        .filter(e => isManagedCommand(e.command, 'hook', 'claude', { allowedFlags: ['--sync'] }))
      assert.equal(managed.length, 1)
      assert.match(managed[0].command, /--no-env-file --no-install/)
      assert.ok(managed[0].command.includes('repo v2'))
      if (EXPECTED_SYNC_EVENTS.has(event)) {
        assert.equal(Object.hasOwn(managed[0], 'async'), false, `${event} should omit async in sync mode`)
        assert.equal(managed[0].command.endsWith(' --sync'), true, `${event} should append --sync`)
      } else {
        assert.equal(managed[0].async, true, `${event} should stay async`)
        assert.equal(managed[0].command.endsWith(' --sync'), false)
      }
    }

    const codexMigrated = await readJson(codexHooksPath)
    for (const event of EXPECTED_CODEX_EVENTS) {
      const managed = codexMigrated.hooks[event]
        .flatMap(g => g.hooks)
        .filter(e => isManagedCommand(e.command, 'hook', 'codex', { allowedFlags: ['--sync'] }))
      assert.equal(managed.length, 1)
      if (EXPECTED_SYNC_EVENTS.has(event)) {
        assert.equal(Object.hasOwn(managed[0], 'async'), false)
        assert.equal(managed[0].command.endsWith(' --sync'), true)
      } else {
        assert.equal(managed[0].async, true)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agy custom statusLine conflict skips settings.json while completing hooks.json and reporting guidance', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    const originalSettings = '{\n  "statusLine": {\n    "type": "command",\n    "command": "/usr/local/bin/my-custom-statusline"\n  }\n}\n'
    await mkdir(dirname(agySettingsPath), { recursive: true })
    await writeFile(agySettingsPath, originalSettings, 'utf8')

    const ctx = {
      homeDir,
      env: { HOME: homeDir },
      pathEnv: '',
      repoDir: REPO_ROOT,
      harnesses: ['agy'],
      now: () => new Date('2026-12-14T13:00:00.000Z'),
    }

    const plan = await planSetup(ctx)
    assert.equal(plan.hasConflicts, true)
    assert.equal(plan.hasChanges, true)
    assert.equal(plan.harnesses[0].manualGuidance.length, 1)
    assert.match(plan.harnesses[0].manualGuidance[0], /statusline agy/)
    assert.match(plan.harnesses[0].manualGuidance[0], /docs\/usage\/agy\.md/)

    const res = await applyPlan(plan)
    assert.equal(res.created.length, 1)
    assert.equal(res.created[0].role, 'hooks')
    assert.equal(res.skipped.length, 1)
    assert.equal(res.skipped[0].role, 'statusline')
    assert.equal(res.skipped[0].status, 'conflict')

    // settings.json must remain byte-for-byte identical; hooks.json must be written
    assert.equal(await readFile(agySettingsPath, 'utf8'), originalSettings)
    const hooksJson = await readJson(join(homeDir, '.gemini', 'config', 'hooks.json'))
    assert.ok(hooksJson['agent-monitor'])

    // Inspection shows conflict with managed hooks present
    const inspected = await inspectOne('agy', ctx)
    assert.equal(inspected.status, 'conflict')
    assert.equal(inspected.hasManagedConfig, true)
    assert.equal(inspected.files.find(f => f.role === 'hooks').status, 'installed')
    assert.equal(inspected.files.find(f => f.role === 'statusline').status, 'conflict')

    // Uninstall removes hooks.json group but leaves custom statusLine untouched
    const uninstallPlan = await planUninstall(ctx)
    const uninstallRes = await applyPlan(uninstallPlan)
    assert.equal(uninstallRes.updated.length, 1)
    assert.equal(uninstallRes.skipped.length, 1)
    assert.equal(await readFile(agySettingsPath, 'utf8'), originalSettings)
    const hooksAfter = await readJson(join(homeDir, '.gemini', 'config', 'hooks.json'))
    assert.equal(hooksAfter['agent-monitor'], undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agy reports partial status when only hooks.json is installed without statusLine', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const ctx = { homeDir, env: { HOME: homeDir }, pathEnv: '', repoDir: REPO_ROOT }
    const plan = await planSetup({ ...ctx, harnesses: ['agy'] })
    await applyPlan(plan)

    // Remove statusLine from settings.json -> partial
    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    await writeJson(agySettingsPath, { model: 'gemini-3' })
    const inspected = await inspectOne('agy', ctx)
    assert.equal(inspected.status, 'partial')
    assert.equal(inspected.hasManagedConfig, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pi non-managed agent-monitor.js refuses overwrite on setup and refuses delete on uninstall', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const piExtPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    const customScript = 'export default function myCustomExtension() {}\n'
    await mkdir(dirname(piExtPath), { recursive: true })
    await writeFile(piExtPath, customScript, 'utf8')

    const ctx = { homeDir, env: { HOME: homeDir }, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['pi'] }

    const inspected = await inspectOne('pi', ctx)
    assert.equal(inspected.status, 'conflict')
    assert.equal(inspected.hasManagedConfig, false)

    const setupPlan = await planSetup(ctx)
    assert.equal(setupPlan.hasConflicts, true)
    assert.equal(setupPlan.hasChanges, false)
    const setupRes = await applyPlan(setupPlan)
    assert.equal(setupRes.skipped.length, 1)
    assert.equal(await readFile(piExtPath, 'utf8'), customScript)

    const uninstallPlan = await planUninstall(ctx)
    assert.equal(uninstallPlan.hasConflicts, true)
    assert.equal(uninstallPlan.hasChanges, false)
    const uninstallRes = await applyPlan(uninstallPlan)
    assert.equal(uninstallRes.skipped.length, 1)
    assert.equal(await readFile(piExtPath, 'utf8'), customScript)

    // A previously managed pi extension using double quotes and a trailing semicolon is recognized as outdated and upgraded.
    await writeFile(piExtPath, 'export { default } from "/old/o\'connor/src/adapters/pi.js";\n', 'utf8')
    assert.equal((await inspectOne('pi', ctx)).status, 'outdated')
    await applyPlan(await planSetup(ctx))
    assert.equal((await inspectOne('pi', ctx)).status, 'installed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Corrupt or non-object JSON files are marked invalid_config and left byte-for-byte untouched', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const claudePath = join(homeDir, '.claude', 'settings.json')
    const codexPath = join(homeDir, '.codex', 'hooks.json')
    const agyHooksPath = join(homeDir, '.gemini', 'config', 'hooks.json')
    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')

    const badSyntax = '{\n  // illegal json comment\n  "theme": "dark",\n}\n'
    const badTopLevel = '["not", "an", "object"]\n'
    const validAgyHooks = '{\n  "existing": {}\n}\n'
    const badAgySettings = '{ truncated'

    await mkdir(dirname(claudePath), { recursive: true })
    await mkdir(dirname(codexPath), { recursive: true })
    await mkdir(dirname(agyHooksPath), { recursive: true })
    await mkdir(dirname(agySettingsPath), { recursive: true })

    await writeFile(claudePath, badSyntax, 'utf8')
    await writeFile(codexPath, badTopLevel, 'utf8')
    await writeFile(agyHooksPath, validAgyHooks, 'utf8')
    await writeFile(agySettingsPath, badAgySettings, 'utf8')

    const ctx = {
      homeDir,
      env: { HOME: homeDir },
      pathEnv: '',
      repoDir: REPO_ROOT,
      harnesses: ['claude', 'codex', 'agy'],
    }

    const inspected = await inspectAll(ctx)
    for (const h of inspected.harnesses) {
      assert.equal(h.status, 'invalid_config', `${h.harness} should be invalid_config`)
    }

    const setupPlan = await planSetup(ctx)
    assert.equal(setupPlan.hasErrors, true)
    assert.equal(setupPlan.hasChanges, false)
    const setupRes = await applyPlan(setupPlan)
    assert.equal(setupRes.backups.length, 0)
    assert.equal(setupRes.created.length, 0)
    assert.equal(setupRes.updated.length, 0)

    // Every file remains byte-for-byte identical (including agy's valid hooks.json)
    assert.equal(await readFile(claudePath, 'utf8'), badSyntax)
    assert.equal(await readFile(codexPath, 'utf8'), badTopLevel)
    assert.equal(await readFile(agyHooksPath, 'utf8'), validAgyHooks)
    assert.equal(await readFile(agySettingsPath, 'utf8'), badAgySettings)
    assert.equal(await exists(join(homeDir, '.agent-monitor')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Precision uninstall removes only managed entries, preserves post-install user configs and backs up deleted files', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const externalClaudeDir = join(root, 'external-claude')
    const env = { HOME: homeDir, CLAUDE_CONFIG_DIR: externalClaudeDir }
    const ctx = {
      homeDir,
      env,
      pathEnv: '',
      repoDir: REPO_ROOT,
      now: () => new Date('2026-12-14T14:00:00.000Z'),
    }

    // Install all managed harnesses from scratch
    await applyPlan(await planSetup(ctx))

    // Simulate user adding custom configs AFTER setup
    const claudePath = join(externalClaudeDir, 'settings.json')
    const claudeData = await readJson(claudePath)
    claudeData.editor = 'vim'
    claudeData.hooks.Stop.push({ hooks: [{ type: 'command', command: '/usr/local/bin/my-post-stop.sh' }] })
    await writeJson(claudePath, claudeData)

    const agyHooksPath = join(homeDir, '.gemini', 'config', 'hooks.json')
    const agyHooks = await readJson(agyHooksPath)
    agyHooks['later-group'] = { Stop: [{ command: '/usr/local/bin/later.sh' }] }
    await writeJson(agyHooksPath, agyHooks)

    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    const agySettings = await readJson(agySettingsPath)
    agySettings.theme = 'light'
    await writeJson(agySettingsPath, agySettings)

    // Uninstall all managed harnesses
    const uninstallCtx = { ...ctx, now: () => new Date('2026-12-14T14:05:00.000Z') }
    const uninstallPlan = await planUninstall(uninstallCtx)
    const res = await applyPlan(uninstallPlan)

    assert.equal(res.updated.length, 4)
    assert.equal(res.deleted.length, 7) // pi extension, both generated DSH patches, generated OpenClaw config & gateway-observer, and Hermes plugin.yaml & __init__.py
    // OpenClaw's gateway-observer.json holds an Ed25519 private key and intentionally skips backups (F4).
    assert.equal(res.backups.length, 10)
    assert.equal(res.backups.some(b => b.sourcePath.endsWith('gateway-observer.json')), false)

    // Claude preserves editor + user Stop hook, cleans all other 18 empty event arrays
    const claudeAfter = await readJson(claudePath)
    assert.deepEqual(claudeAfter, {
      editor: 'vim',
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/my-post-stop.sh' }] }],
      },
    })

    // External config dir backup stayed safely inside backupDir/external/...
    const claudeBackup = res.backups.find(b => b.sourcePath === claudePath)
    assert.ok(claudeBackup.backupPath.startsWith(join(res.backupDir, 'external')))
    assert.equal(await exists(claudeBackup.backupPath), true)

    // Codex had no user entries -> hooks key cleaned up cleanly to {}
    const codexAfter = await readJson(join(homeDir, '.codex', 'hooks.json'))
    assert.deepEqual(codexAfter, {})

    // Agy preserves later-group and theme, removes agent-monitor and statusLine
    assert.deepEqual(await readJson(agyHooksPath), {
      'later-group': { Stop: [{ command: '/usr/local/bin/later.sh' }] },
    })
    assert.deepEqual(await readJson(agySettingsPath), { theme: 'light' })

    // Pi extension removed and backed up before deletion
    const piExtPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    assert.equal(await exists(piExtPath), false)
    const piBackup = join(res.backupDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    assert.equal(await exists(piBackup), true)

    // Inspecting after uninstall shows all managed harnesses not_installed
    const afterAll = await inspectAll(uninstallCtx)
    for (const h of afterAll.harnesses) assert.equal(h.status, 'not_installed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dryRun mode produces full plan summary with zero filesystem writes', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    await mkdir(homeDir, { recursive: true })
    const ctx = { homeDir, env: { HOME: homeDir }, pathEnv: '', repoDir: REPO_ROOT }

    const plan = await planSetup(ctx)
    const result = await applyPlan(plan, { dryRun: true })
    assert.equal(result.dryRun, true)
    assert.equal(result.created.length, 11)
    assert.equal(result.backups.length, 0)
    assert.deepEqual(await readdir(homeDir), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CLI status subcommand works without ajv/node_modules, filters by --harness and rejects invalid input', async () => {
  const root = await makeTempDir()
  try {
    // Build an isolated repo copy WITHOUT node_modules or src/validators.cjs
    const bareRepo = join(root, 'bare-repo')
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(join(bareRepo, 'bin'), { recursive: true })
    await mkdir(join(bareRepo, 'src', 'adapters'), { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await writeJson(join(bareRepo, 'package.json'), { name: 'agent-monitor', type: 'module' })
    await cp(BIN_PATH, join(bareRepo, 'bin', 'agent-monitor.js'))
    await cp(join(REPO_ROOT, 'src', 'harnesses.json'), join(bareRepo, 'src', 'harnesses.json'))
    await cp(join(REPO_ROOT, 'src', 'adapters', 'shared.js'), join(bareRepo, 'src', 'adapters', 'shared.js'))
    await cp(join(REPO_ROOT, 'src', 'setup'), join(bareRepo, 'src', 'setup'), { recursive: true })

    await createFakeExecutable(binDir, 'claude', true)

    const env = {
      ...process.env,
      HOME: homeDir,
      PATH: binDir,
      AGENT_MONITOR_DISABLED: '1',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: '',
    }

    // Runs without ajv / node_modules and reports missing_dependencies
    const fullRun = spawnSync(process.execPath, [join(bareRepo, 'bin', 'agent-monitor.js'), 'status'], {
      env, encoding: 'utf8', timeout: 5000,
    })
    assert.ifError(fullRun.error)
    assert.equal(fullRun.status, 0, fullRun.stderr)
    assert.match(fullRun.stdout, /missing_dependencies/)
    assert.match(fullRun.stdout, /- claude: not_installed/)
    assert.match(fullRun.stdout, /- codex: not_installed/)
    assert.match(fullRun.stdout, /- agy: not_installed/)
    assert.match(fullRun.stdout, /- pi: not_installed/)
    assert.match(fullRun.stdout, /- dsh: not_installed/)
    assert.match(fullRun.stdout, /- dsh-desktop: not_installed/)
    assert.match(fullRun.stdout, /- openclaw: not_installed/)
    assert.match(fullRun.stdout, /- hermes: not_installed/)

    // Supports --harness filtering
    const filteredRun = spawnSync(process.execPath, [BIN_PATH, 'status', '--harness', 'claude,codex'], {
      env, encoding: 'utf8', timeout: 5000,
    })
    assert.ifError(filteredRun.error)
    assert.equal(filteredRun.status, 0, filteredRun.stderr)
    assert.match(filteredRun.stdout, /Dependencies: ready/)
    assert.match(filteredRun.stdout, /- claude:/)
    assert.match(filteredRun.stdout, /- codex:/)
    assert.doesNotMatch(filteredRun.stdout, /- agy:/)
    assert.doesNotMatch(filteredRun.stdout, /- pi:/)

    // Rejects invalid harness name and unknown flags
    const invalidHarness = spawnSync(process.execPath, [BIN_PATH, 'status', '--harness', 'unknown'], {
      env, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(invalidHarness.status, 1)
    assert.match(invalidHarness.stderr, /Unsupported harness/)

    const unknownFlag = spawnSync(process.execPath, [BIN_PATH, 'status', '--bogus'], {
      env, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(unknownFlag.status, 1)
    assert.match(unknownFlag.stderr, /Unknown argument/)

    const repeatedFlag = spawnSync(process.execPath, [BIN_PATH, 'status', '--harness=agy', '--harness', 'pi'], {
      env, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(repeatedFlag.status, 0, repeatedFlag.stderr)
    assert.match(repeatedFlag.stdout, /- agy:/)
    assert.match(repeatedFlag.stdout, /- pi:/)
    assert.doesNotMatch(repeatedFlag.stdout, /- claude:/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Setup rejects missing bun runtime, deduplicates repeated managed hooks and guards invalid nested hooks', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const baseCtx = { homeDir, env: { HOME: homeDir }, pathEnv: '', repoDir: REPO_ROOT }

    // Missing bun rejects fast even for pi
    await assert.rejects(
      () => planSetup({ ...baseCtx, harnesses: ['pi'], runtime: 'bun' }),
      /Bun executable not found/,
    )

    // Duplicate managed claude hooks are detected as outdated and deduplicated on setup
    const claudePath = join(homeDir, '.claude', 'settings.json')
    const oldCmd = '/old/node /old/repo/bin/agent-monitor.js hook claude'
    await writeJson(claudePath, {
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: oldCmd, async: true }] },
          { hooks: [{ type: 'command', command: oldCmd, async: true }] },
        ],
      },
    })
    assert.equal((await inspectOne('claude', baseCtx)).status, 'outdated')
    await applyPlan(await planSetup({ ...baseCtx, harnesses: ['claude'] }))
    assert.equal((await inspectOne('claude', baseCtx)).status, 'installed')
    const deduped = await readJson(claudePath)
    assert.equal(deduped.hooks.Stop.length, 1)

    // Invalid nested hooks structure is marked invalid_config and untouched
    const codexPath = join(homeDir, '.codex', 'hooks.json')
    const badNested = '{\n  "hooks": {\n    "Stop": "not-an-array"\n  }\n}\n'
    await mkdir(dirname(codexPath), { recursive: true })
    await writeFile(codexPath, badNested, 'utf8')
    assert.equal((await inspectOne('codex', baseCtx)).status, 'invalid_config')
    const badPlan = await planSetup({ ...baseCtx, harnesses: ['codex'] })
    assert.equal(badPlan.hasErrors, true)
    assert.equal(badPlan.hasChanges, false)
    await applyPlan(badPlan)
    assert.equal(await readFile(codexPath, 'utf8'), badNested)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
