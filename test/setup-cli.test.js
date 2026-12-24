import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  runSetup,
  runUninstall,
} from '../src/setup/index.js'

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

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const BIN_PATH = join(REPO_ROOT, 'bin', 'agent-monitor.js')

async function makeTempDir(prefix = 'agent-monitor-setup-cli-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function createFakeExecutable(dir, name, body = '#!/bin/sh\nexit 0\n') {
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, name)
  await writeFile(filePath, body, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

async function writeJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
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

function runCli(args, { bin = BIN_PATH, env = {}, cwd = REPO_ROOT, input = '' } = {}) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    env: {
      PATH: env.PATH ?? process.env.PATH,
      HOME: env.HOME ?? process.env.HOME,
      ...env,
    },
    input,
    encoding: 'utf8',
    timeout: 8000,
  })
  assert.ifError(error)
  return { status, stdout, stderr }
}

function makeInteractiveStreams(lines = []) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.isTTY = true
  stdout.isTTY = true

  let out = ''
  let err = ''
  stdout.on('data', chunk => { out += chunk.toString('utf8') })
  stderr.on('data', chunk => { err += chunk.toString('utf8') })

  if (lines.length > 0) {
    stdin.write(`${lines.join('\n')}\n`)
  }
  stdin.end()

  return {
    stdin,
    stdout,
    stderr,
    getStdout: () => out,
    getStderr: () => err,
  }
}

test('CLI rejects invalid arguments, unsupported harnesses, missing bun and unsupported platforms', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const emptyBin = join(root, 'empty-bin')
    await mkdir(homeDir, { recursive: true })
    await mkdir(emptyBin, { recursive: true })
    const env = { HOME: homeDir, PATH: emptyBin }

    // Help flags succeed
    assert.equal(runCli(['setup', '--help'], { env }).status, 0)
    assert.equal(runCli(['uninstall', '--help'], { env }).status, 0)

    // Unknown and malformed arguments fail
    for (const args of [
      ['setup', '--bogus'],
      ['setup', '--harness'],
      ['setup', '--harness', '--yes'],
      ['setup', '--harness=unknown'],
      ['setup', '--hook-runtime'],
      ['setup', '--hook-runtime=deno'],
      ['uninstall', '--bogus'],
      ['uninstall', '--harness', 'nope'],
      ['uninstall', '--sync'],
      ['uninstall', '--hook-runtime', 'bun'],
    ]) {
      const res = runCli(args, { env })
      assert.equal(res.status, 1, `expected failure for ${args.join(' ')}`)
      assert.ok(res.stderr.trim().length > 0)
    }

    // Missing bun fails for both --yes and --dry-run
    for (const flag of ['--yes', '--dry-run']) {
      const res = runCli(['setup', flag, '--hook-runtime', 'bun'], { env })
      assert.equal(res.status, 1)
      assert.match(res.stderr, /Bun executable not found/)
    }

    // Unsupported platform rejected cleanly
    const io = makeInteractiveStreams([])
    await assert.rejects(
      runSetup(['--yes'], {
        homeDir,
        env,
        pathEnv: emptyBin,
        repoDir: REPO_ROOT,
        platform: 'win32',
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr,
      }),
      /Unsupported platform "win32"/,
    )
    await assert.rejects(
      runUninstall(['--yes'], {
        homeDir,
        env,
        pathEnv: emptyBin,
        repoDir: REPO_ROOT,
        platform: 'win32',
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr,
      }),
      /Unsupported platform "win32"/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Non-TTY setup and uninstall without --yes or --dry-run fail fast without blocking', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')
    const env = { HOME: homeDir, PATH: binDir }

    for (const subcommand of ['setup', 'uninstall']) {
      const res = runCli([subcommand], { env })
      assert.equal(res.status, 1)
      assert.match(res.stderr, /--dry-run/)
      assert.match(res.stderr, /--yes/)
    }
    assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('setup --dry-run writes nothing and previews expected plan', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')
    await mkdir(join(homeDir, '.codex'), { recursive: true })

    const res = runCli(['setup', '--dry-run'], { env: { HOME: homeDir, PATH: binDir } })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /claude/)
    assert.match(res.stdout, /新建/)
    assert.match(res.stdout, /--dry-run/)

    assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
    assert.equal(await exists(join(homeDir, '.codex', 'hooks.json')), false)
    assert.equal(await exists(join(homeDir, '.agent-monitor', 'backups')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('setup --yes installs only PATH-detected harnesses, is idempotent, and outputs per-harness guidance', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })

    // claude & pi executables in PATH; codex only has config directory (must NOT be modified)
    await createFakeExecutable(binDir, 'claude')
    await createFakeExecutable(binDir, 'pi')
    await mkdir(join(homeDir, '.codex'), { recursive: true })

    const env = { HOME: homeDir, PATH: binDir }
    const first = runCli(['setup', '--yes'], { env })
    assert.equal(first.status, 0, first.stderr)

    // Verify only claude and pi were written
    const claudeSettingsPath = join(homeDir, '.claude', 'settings.json')
    const piExtPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    assert.equal(await exists(claudeSettingsPath), true)
    assert.equal(await exists(piExtPath), true)
    assert.equal(await exists(join(homeDir, '.codex', 'hooks.json')), false)
    assert.equal(await exists(join(homeDir, '.gemini', 'config', 'hooks.json')), false)

    const claudeJson = await readJson(claudeSettingsPath)
    for (const event of EXPECTED_CLAUDE_EVENTS) {
      assert.equal(claudeJson.hooks[event].length, 1)
      assert.equal(claudeJson.hooks[event][0].hooks[0].async, true)
    }

    // Verify post-setup guidance and copy-pasteable commands
    assert.match(first.stdout, /Claude Code >= 2\.1\.335/)
    assert.match(first.stdout, /--sync/)
    assert.match(first.stdout, /下次启动 `pi` 自动生效/)
    assert.match(first.stdout, /bin\/agent-monitor\.js serve/)
    assert.match(first.stdout, /bin\/agent-monitor\.js watch claude/)
    assert.doesNotMatch(first.stdout, /watch pi/)
    assert.doesNotMatch(first.stdout, /watch codex/)
    assert.match(first.stdout, /AGENT_MONITOR_DISABLED=1/)

    // Repeat setup --yes must be idempotent with no changes and no backups
    const beforeClaude = await readFile(claudeSettingsPath, 'utf8')
    const beforePi = await readFile(piExtPath, 'utf8')
    const second = runCli(['setup', '--yes'], { env })
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /已是最新，无需改动/)
    assert.equal(await readFile(claudeSettingsPath, 'utf8'), beforeClaude)
    assert.equal(await readFile(piExtPath, 'utf8'), beforePi)
    assert.equal(await exists(join(homeDir, '.agent-monitor', 'backups')), false)

    // status reflects installed harnesses accurately
    const statusRes = runCli(['status'], { env })
    assert.equal(statusRes.status, 0, statusRes.stderr)
    assert.match(statusRes.stdout, /- claude: installed/)
    assert.match(statusRes.stdout, /- pi: installed/)
    assert.match(statusRes.stdout, /- codex: not_installed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('setup --yes --hook-runtime bun --sync generates Bun and sync event configs', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    const bunBin = await createFakeExecutable(binDir, 'bun')
    await createFakeExecutable(binDir, 'claude')
    await createFakeExecutable(binDir, 'codex')

    const res = runCli(['setup', '--yes', '--hook-runtime', 'bun', '--sync'], {
      env: { HOME: homeDir, PATH: binDir },
    })
    assert.equal(res.status, 0, res.stderr)

    const claudeJson = await readJson(join(homeDir, '.claude', 'settings.json'))
    const codexJson = await readJson(join(homeDir, '.codex', 'hooks.json'))

    for (const [harness, json, events] of [
      ['claude', claudeJson, EXPECTED_CLAUDE_EVENTS],
      ['codex', codexJson, EXPECTED_CODEX_EVENTS],
    ]) {
      for (const event of events) {
        const entry = json.hooks[event][0].hooks[0]
        assert.ok(entry.command.startsWith(`${bunBin} --no-env-file --no-install `))
        if (EXPECTED_SYNC_EVENTS.has(event)) {
          assert.equal(Object.hasOwn(entry, 'async'), false, `${harness}.${event} should be sync`)
          assert.ok(entry.command.endsWith(`hook ${harness} --sync`))
        } else {
          assert.equal(entry.async, true, `${harness}.${event} should stay async`)
          assert.ok(entry.command.endsWith(`hook ${harness}`))
        }
      }
    }

    assert.equal(Object.hasOwn(codexJson.hooks, 'PermissionRequest'), false)
    assert.match(res.stdout, /核对并信任 hooks\.json/)
    assert.match(res.stdout, /mirror codex/)
    assert.match(res.stdout, /watch claude/)
    assert.match(res.stdout, /watch codex/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('setup preserves custom agy statusLine while installing agy hooks and showing manual forwarding guidance', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'agy')

    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    const customSettings = {
      theme: 'dark',
      statusLine: { type: 'command', command: '/usr/local/bin/my-statusline' },
    }
    await writeJson(agySettingsPath, customSettings)

    const res = runCli(['setup', '--yes', '--harness', 'agy'], {
      env: { HOME: homeDir, PATH: binDir },
    })
    assert.equal(res.status, 0, res.stderr)

    const agyHooksPath = join(homeDir, '.gemini', 'config', 'hooks.json')
    assert.equal(await exists(agyHooksPath), true)
    assert.deepEqual(await readJson(agySettingsPath), customSettings)
    assert.match(res.stdout, /statusline agy/)
    assert.match(res.stdout, /docs\/usage\/agy\.md/)
    assert.match(res.stdout, /mirror agy/)
    assert.match(res.stdout, /watch agy/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('uninstall --yes backs up and removes managed entries while preserving original and post-setup user configs', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')
    await createFakeExecutable(binDir, 'codex')
    await createFakeExecutable(binDir, 'agy')
    await createFakeExecutable(binDir, 'pi')

    const claudePath = join(homeDir, '.claude', 'settings.json')
    const codexPath = join(homeDir, '.codex', 'hooks.json')
    const agyHooksPath = join(homeDir, '.gemini', 'config', 'hooks.json')
    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    const piExtPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')

    await writeJson(claudePath, {
      model: 'claude-sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/my-pretool' }] }],
      },
    })
    await writeJson(agyHooksPath, {
      'user-group': { Stop: [{ command: '/usr/bin/user-stop' }] },
    })
    await writeJson(agySettingsPath, { theme: 'light' })

    const env = { HOME: homeDir, PATH: binDir }
    const setupRes = runCli(['setup', '--yes'], { env })
    assert.equal(setupRes.status, 0, setupRes.stderr)

    // User adds extra config AFTER setup
    const claudeAfterSetup = await readJson(claudePath)
    claudeAfterSetup.customFlag = true
    claudeAfterSetup.hooks.Stop.push({ hooks: [{ type: 'command', command: '/usr/bin/post-setup-stop' }] })
    await writeJson(claudePath, claudeAfterSetup)

    const codexAfterSetup = await readJson(codexPath)
    codexAfterSetup.userNote = 'keep-me'
    await writeJson(codexPath, codexAfterSetup)

    // Run uninstall --yes
    const uninstallRes = runCli(['uninstall', '--yes'], { env })
    assert.equal(uninstallRes.status, 0, uninstallRes.stderr)
    assert.match(uninstallRes.stdout, /备份目录/)

    // Verify backups exist
    const backupDirs = await readdir(join(homeDir, '.agent-monitor', 'backups'))
    assert.ok(backupDirs.length >= 2) // 1 from setup updates + 1 from uninstall

    // Verify user original + post-setup configs preserved and managed entries removed
    assert.deepEqual(await readJson(claudePath), {
      model: 'claude-sonnet',
      customFlag: true,
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/my-pretool' }] }],
        Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/post-setup-stop' }] }],
      },
    })
    assert.deepEqual(await readJson(codexPath), { userNote: 'keep-me' })
    assert.deepEqual(await readJson(agyHooksPath), {
      'user-group': { Stop: [{ command: '/usr/bin/user-stop' }] },
    })
    assert.deepEqual(await readJson(agySettingsPath), { theme: 'light' })
    assert.equal(await exists(piExtPath), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Corrupt JSON and non-managed pi extension are protected and reported as blocking errors', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')
    await createFakeExecutable(binDir, 'codex')

    const claudePath = join(homeDir, '.claude', 'settings.json')
    const corruptRaw = '{ broken json'
    await mkdir(dirname(claudePath), { recursive: true })
    await writeFile(claudePath, corruptRaw, 'utf8')

    const setupRes = runCli(['setup', '--yes'], { env: { HOME: homeDir, PATH: binDir } })
    assert.equal(setupRes.status, 1)
    assert.match(setupRes.stderr, /Invalid JSON/)
    assert.equal(await readFile(claudePath, 'utf8'), corruptRaw)
    assert.equal(await exists(join(homeDir, '.codex', 'hooks.json')), true)

    // Non-managed pi extension
    const piPath = join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')
    const customPi = 'export default function custom() {}\n'
    await mkdir(dirname(piPath), { recursive: true })
    await writeFile(piPath, customPi, 'utf8')

    const piSetup = runCli(['setup', '--yes', '--harness', 'pi'], { env: { HOME: homeDir, PATH: binDir } })
    assert.equal(piSetup.status, 1)
    assert.match(piSetup.stderr, /non-managed pi extension/)
    assert.equal(await readFile(piPath, 'utf8'), customPi)

    const piUninstall = runCli(['uninstall', '--yes', '--harness', 'pi'], { env: { HOME: homeDir, PATH: binDir } })
    assert.equal(piUninstall.status, 1)
    assert.match(piUninstall.stderr, /non-managed pi extension/)
    assert.equal(await readFile(piPath, 'utf8'), customPi)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Interactive setup supports toggling by number/name, cancelling, and secondary write confirmation', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')
    await mkdir(join(homeDir, '.codex'), { recursive: true })
    const env = { HOME: homeDir, PATH: binDir }

    // 1. Cancel at selection prompt with 'q'
    {
      const io = makeInteractiveStreams(['q'])
      const result = await runSetup([], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.equal(result.cancelled, true)
      assert.match(io.getStdout(), /已取消/)
      assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
    }

    // 2. Accept default selection, then decline secondary write confirmation ('n')
    {
      const io = makeInteractiveStreams(['', 'n'])
      const result = await runSetup([], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.equal(result.cancelled, true)
      assert.match(io.getStdout(), /待变更文件预览/)
      assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
    }

    // 3. Invalid input recovery + toggle off #1 (claude) and toggle on 'codex' + confirm write ('y')
    {
      const io = makeInteractiveStreams(['bogus', '1,codex', '', 'y'])
      const result = await runSetup([], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.equal(result.cancelled, undefined)
      assert.deepEqual(result.selectedHarnesses, ['codex'])
      assert.match(io.getStdout(), /无法识别的输入/)
      assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
      assert.equal(await exists(join(homeDir, '.codex', 'hooks.json')), true)
    }

    // 4. Interactive setup with --harness pre-selects specified harness instead of PATH default
    {
      const io = makeInteractiveStreams(['', 'y'])
      const result = await runSetup(['--harness', 'pi'], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.deepEqual(result.selectedHarnesses, ['pi'])
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), true)
      assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
    }

    // 5. Interactive uninstall can cancel with 'q', and otherwise defaults to currently installed harnesses
    {
      const io = makeInteractiveStreams(['q'])
      const cancelled = await runUninstall([], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.equal(cancelled.cancelled, true)
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), true)
    }
    {
      const io = makeInteractiveStreams(['', 'y'])
      const result = await runUninstall([], {
        homeDir, env, pathEnv: binDir, repoDir: REPO_ROOT,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
      })
      assert.deepEqual(result.selectedHarnesses, ['codex', 'pi'])
      assert.match(io.getStdout(), /卸载完成摘要/)
      assert.deepEqual(await readJson(join(homeDir, '.codex', 'hooks.json')), {})
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), false)
    }

    // 6. Short flag -y works identically to --yes
    {
      const res = runCli(['setup', '-y', '--harness=claude'], { env })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Dependency self-healing runs npm ci or npm run prepare with dry-run, interactive decline, and auto-confirm', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    const fakeRepo = join(root, 'repo')
    await mkdir(homeDir, { recursive: true })
    await mkdir(fakeRepo, { recursive: true })
    await createFakeExecutable(binDir, 'pi')

    const env = { HOME: homeDir, PATH: binDir }

    // 1. Dry-run reports missing_dependencies -> npm ci without invoking runner
    {
      let ran = false
      const io = makeInteractiveStreams([])
      const res = await runSetup(['--dry-run'], {
        homeDir, env, pathEnv: binDir, repoDir: fakeRepo,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
        runRepoCommand: async () => { ran = true },
      })
      assert.equal(res.dryRun, true)
      assert.equal(ran, false)
      assert.match(io.getStdout(), /npm ci/)
    }

    // 2. Interactive decline of npm ci aborts without writing pi extension
    {
      let ran = false
      const io = makeInteractiveStreams(['', 'n'])
      const res = await runSetup([], {
        homeDir, env, pathEnv: binDir, repoDir: fakeRepo,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
        runRepoCommand: async () => { ran = true },
      })
      assert.equal(res.cancelled, true)
      assert.equal(res.reason, 'dependencies_declined')
      assert.equal(ran, false)
      assert.match(io.getStdout(), /Hook 无法正常工作/)
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), false)
    }

    // 3. --yes auto-runs npm ci when node_modules missing, then writes pi extension
    {
      const calls = []
      const io = makeInteractiveStreams([])
      const res = await runSetup(['--yes'], {
        homeDir, env, pathEnv: binDir, repoDir: fakeRepo,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
        runRepoCommand: async call => { calls.push(call) },
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0].command, 'npm')
      assert.deepEqual(calls[0].args, ['ci'])
      assert.equal(calls[0].cwd, fakeRepo)
      assert.equal(res.repoCommandRan, 'npm ci')
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), true)
    }

    // 4. When node_modules exists but src/validators.cjs is missing, interactive confirms npm run prepare
    await mkdir(join(fakeRepo, 'node_modules'), { recursive: true })
    await rm(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js'))
    {
      const calls = []
      const io = makeInteractiveStreams(['', 'y', 'y'])
      const res = await runSetup([], {
        homeDir, env, pathEnv: binDir, repoDir: fakeRepo,
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr,
        runRepoCommand: async call => { calls.push(call) },
      })
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0].args, ['run', 'prepare'])
      assert.equal(res.repoCommandRan, 'npm run prepare')
      assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Fresh repo without node_modules can run setup --yes via CLI subprocess and self-heal via npm ci', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    const freshRepo = join(root, 'fresh-repo')
    const npmLog = join(root, 'npm.log')

    await mkdir(homeDir, { recursive: true })
    await cp(join(REPO_ROOT, 'package.json'), join(freshRepo, 'package.json'))
    await cp(join(REPO_ROOT, 'bin'), join(freshRepo, 'bin'), { recursive: true })
    await cp(join(REPO_ROOT, 'src', 'harnesses.json'), join(freshRepo, 'src', 'harnesses.json'))
    await cp(join(REPO_ROOT, 'src', 'setup'), join(freshRepo, 'src', 'setup'), { recursive: true })
    await cp(join(REPO_ROOT, 'src', 'adapters', 'shared.js'), join(freshRepo, 'src', 'adapters', 'shared.js'))

    const patch = join(homeDir, '.dsh/profiles/web/cordis.patch.yml')
    await mkdir(dirname(patch), { recursive: true })
    await writeFile(patch, '# original\n[]\n')
    // Fake npm makes the YAML parser available after initial discovery.
    await createFakeExecutable(
      binDir,
      'npm',
      `#!/bin/sh\necho "$PWD|$*" >> '${npmLog}'\nmkdir -p "$PWD/node_modules" "$PWD/src"\ncp -R '${join(REPO_ROOT, 'node_modules', 'yaml')}' "$PWD/node_modules/yaml"\necho "module.exports = {}" > "$PWD/src/validators.cjs"\n`,
    )
    await createFakeExecutable(binDir, 'pi')
    await createFakeExecutable(binDir, 'dsh')

    const res = runCli(['setup', '--yes'], {
      bin: join(freshRepo, 'bin', 'agent-monitor.js'),
      cwd: freshRepo,
      env: { HOME: homeDir, DSH_HOME: join(homeDir, '.dsh'), PATH: `${binDir}:/usr/bin:/bin` },
    })
    assert.equal(res.status, 0, res.stderr)

    assert.match(await readFile(patch, 'utf8'), /agent-monitor-dsh/)
    const logContent = (await readFile(npmLog, 'utf8')).trim()
    assert.equal(logContent, `${await realpath(freshRepo)}|ci`)
    assert.equal(await exists(join(freshRepo, 'src', 'validators.cjs')), true)
    assert.equal(await exists(join(homeDir, '.pi', 'agent', 'extensions', 'agent-monitor.js')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('npm run setup script invokes setup subcommand cleanly', async () => {
  const root = await makeTempDir()
  try {
    const homeDir = join(root, 'home')
    const binDir = join(root, 'bin')
    await mkdir(homeDir, { recursive: true })
    await createFakeExecutable(binDir, 'claude')

    const { status, stdout, stderr, error } = spawnSync('npm', ['run', 'setup', '--', '--dry-run'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:${process.env.PATH}`,
      },
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.ifError(error)
    assert.equal(status, 0, stderr)
    assert.match(stdout, /--dry-run/)
    assert.match(stdout, /claude/)
    assert.equal(await exists(join(homeDir, '.claude', 'settings.json')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
