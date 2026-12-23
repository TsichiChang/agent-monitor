import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse, parseDocument } from 'yaml'
import { applyPlan, inspectAll, planSetup, planUninstall } from '../src/setup/index.js'

async function fixture(t, original) {
  const homeDir = await mkdtemp(join(tmpdir(), 'am-dsh-setup-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const env = { HOME: homeDir, DSH_HOME: join(homeDir, 'custom home') }
  const file = join(env.DSH_HOME, 'profiles/web/cordis.patch.yml')
  const repoDir = join(homeDir, 'Deck "dev" #1')
  if (original !== undefined) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, original, { mode: 0o600 })
  }
  const ctx = { homeDir, env, repoDir, harnesses: ['dsh'] }
  const status = async () => (await inspectAll(ctx)).harnesses[0].status
  return { file, ctx, status, read: () => readFile(file, 'utf8') }
}

test('DSH setup handles a fresh Web profile, moves runtime paths and removes only its own file', async t => {
  const { ctx, status, file, read } = await fixture(t)
  assert.equal(await status(), 'not_installed')
  const plan = await planSetup(ctx)
  assert.equal(plan.files[0].path, file)
  await applyPlan(plan, { dryRun: true })
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await applyPlan(plan)
  assert.equal(await status(), 'installed')
  assert.equal((await planSetup(ctx)).hasChanges, false)
  ctx.repoDir += ' moved'
  assert.equal(await status(), 'outdated')
  await applyPlan(await planSetup(ctx))
  assert.deepEqual(parse(await read()), [{ insert: [{ id: 'agent-monitor-dsh', name: join(ctx.repoDir, 'src/adapters/dsh.js') }] }])
  await applyPlan(await planUninstall(ctx))
  await assert.rejects(stat(file), { code: 'ENOENT' })
  assert.equal((await planUninstall(ctx)).hasChanges, false)
})

test('DSH preserves default and custom YAML, private fields, comments, line endings and file mode', async t => {
  for (const original of [
    '# user settings\r\n[]\r\n',
    '# local\n- id: first\n  config: !!js env.PRIVATE\n- id: second # user settings\n',
    '[{id: first, config: "PRIVATE"}] # user settings',
    '# user settings only\n', '',
  ]) {
    const { ctx, file, status, read } = await fixture(t, original)
    const plan = await planSetup(ctx)
    assert.equal(await read(), original)
    assert.equal(plan.needsBackup, true)
    assert(!JSON.stringify(plan).includes('PRIVATE'))
    const result = await applyPlan(plan)
    assert(!JSON.stringify(result).includes('PRIVATE'))
    assert.equal(await readFile(result.backups[0].backupPath, 'utf8'), original)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(await status(), 'installed')
    assert.equal((await planSetup(ctx)).hasChanges, false)
    assert(!JSON.stringify(await inspectAll(ctx)).includes('PRIVATE'))
    await applyPlan(await planUninstall(ctx))
    assert.equal(await read(), original)
  }
})

test('DSH can reformat the plugin and move its comment when saving client settings', async t => {
  for (const original of [undefined, '# Web\n[]\n', '- id: first\n', '[{id: first}]\n']) {
    const { ctx, read, file, status } = await fixture(t, original)
    ctx.repoDir = join(ctx.homeDir, 'Library/Application Support/AgentDeck/agent-monitor')
    await applyPlan(await planSetup(ctx))
    const doc = parseDocument(await read())
    // The client expands the sequence and appends preferences after first use.
    doc.contents.flow = false
    doc.contents.add({ id: 'ui-chat', config: { access: 'standard' } })
    const saved = doc.toString().replace('\n# agent-monitor:dsh\n', '\n\n# agent-monitor:dsh\n')
    await writeFile(file, saved)
    assert.equal(await status(), 'installed')
    assert.equal((await planSetup(ctx)).hasChanges, false)
    assert.equal(await read(), saved)
    ctx.repoDir += ' moved'
    assert.equal(await status(), 'outdated')
    await applyPlan(await planSetup(ctx))
    assert.equal(await status(), 'installed')
    await applyPlan(await planUninstall(ctx))
    assert.deepEqual(parse(await read()), parse(saved).slice(1))
    assert.doesNotMatch(await read(), /agent-monitor:dsh/)
    assert.equal(await status(), 'not_installed')
  }
})

test('DSH retains other entries after wrapping a flow list, without claiming user-edited plugins', async t => {
  for (const original of ['[]\n', '[{id: other}]\n']) {
    const { ctx, read, file, status } = await fixture(t, original)
    await applyPlan(await planSetup(ctx))
    const saved = parseDocument(await read()).toString()
    for (const modified of [
      saved.replace('# agent-monitor:dsh', '# custom'),
      saved.replace('"id":', '"disabled": true, "id":'),
    ]) {
      await writeFile(file, modified)
      assert.equal(await status(), 'conflict')
      assert.equal((await planUninstall(ctx)).hasChanges, false)
    }
    await writeFile(file, saved)
    assert.equal(await status(), 'installed')
    await applyPlan(await planUninstall(ctx))
    assert.deepEqual(parse(await read()), parse(original))
    assert.doesNotMatch(await read(), /agent-monitor:dsh/)
  }
})

test('DSH keeps later edits and rejects a stale plan', async t => {
  const { file, read, ctx } = await fixture(t, '- id: first\n')
  const plan = await planSetup(ctx)
  const added = '- id: first\n- id: next\n'
  await writeFile(file, added)
  await assert.rejects(applyPlan(plan), /changed|变化/)
  assert.equal(await read(), added)
  await applyPlan(await planSetup(ctx))
  await writeFile(file, (await read()) + '- id: third\n')
  await applyPlan(await planUninstall(ctx))
  assert.equal(await read(), added + '- id: third\n')
})

test('DSH skips invalid, conflicting, modified or linked patches during install and removal', async t => {
  for (const original of ['oops: [', 'id: wrong-root\n', '- insert: [{ id: agent-monitor-dsh, name: ./other.js }]\n', '- id: agent-monitor-dsh\n  disabled: true\n']) {
    const { ctx, status, read } = await fixture(t, original)
    assert(['invalid_config', 'conflict'].includes(await status()))
    for (const plan of [await planSetup(ctx), await planUninstall(ctx)]) {
      assert.equal(plan.files[0].action, 'skip')
      await applyPlan(plan)
      assert.equal(await read(), original)
    }
  }
  const { ctx, status, file, read } = await fixture(t, '[]\n')
  await applyPlan(await planSetup(ctx))
  await writeFile(file, (await read()).replace('dsh.js', 'custom.js'))
  assert.equal(await status(), 'conflict')
  assert.equal((await planUninstall(ctx)).hasChanges, false)
  await rm(file)
  await symlink('external.yml', file)
  assert.equal((await planSetup(ctx)).hasChanges, false)
})

test('DSH CLI setup, status and uninstall only target the default Web profile', async t => {
  const { ctx: { homeDir } } = await fixture(t)
  const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [bin, ...args, '--harness', 'dsh'], {
      env: { HOME: homeDir, PATH: process.env.PATH }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(run('setup', '--yes'), /dsh web/)
  assert.match(run('status'), /dsh: installed/)
  assert.match(await readFile(join(homeDir, '.dsh/profiles/web/cordis.patch.yml'), 'utf8'), /agent-monitor-dsh/)
  await assert.rejects(stat(join(homeDir, '.dsh/cordis.patch.yml')), { code: 'ENOENT' })
  run('uninstall', '--yes')
  assert.match(run('status'), /dsh: not_installed/)
})

test('Web and Desktop have independent setup, backup, conflict handling and removal', async t => {
  const webOriginal = '# Web\n[]\n'
  const { ctx, file: web, read: readWeb } = await fixture(t, webOriginal)
  const desktop = join(ctx.env.DSH_HOME, 'profiles/desktop/cordis.patch.yml')
  const desktopOriginal = '# Desktop\n- id: custom\n  config: !!js env.PRIVATE\n'
  const both = { ...ctx, harnesses: ['dsh', 'dsh-desktop'] }
  const desktopOnly = { ...ctx, harnesses: ['dsh-desktop'] }
  const statuses = async () => (await inspectAll(both)).harnesses.map(item => item.status)
  await applyPlan(await planSetup(ctx))
  await assert.rejects(stat(desktop), { code: 'ENOENT' })
  const webInstalled = await readWeb()
  assert.deepEqual(await statuses(), ['installed', 'not_installed'])

  await mkdir(dirname(desktop), { recursive: true })
  await writeFile(desktop, desktopOriginal, { mode: 0o600 })
  const inspect = (await inspectAll(desktopOnly)).harnesses[0]
  assert.equal(inspect.files[0].role, 'desktop')
  assert.equal(inspect.usesCLI, false)
  assert.equal(inspect.defaultSelected, true)
  const plan = await planSetup(desktopOnly)
  assert.deepEqual(plan.files.map(f => f.path), [desktop])
  assert(!JSON.stringify(plan).includes('PRIVATE'))
  const applied = await applyPlan(plan)
  assert.equal(await readFile(applied.backups[0].backupPath, 'utf8'), desktopOriginal)
  assert.equal(await readWeb(), webInstalled)
  assert.deepEqual(await statuses(), ['installed', 'installed'])
  assert.equal((await planSetup(both)).hasChanges, false)
  await applyPlan(await planUninstall(desktopOnly))
  assert.equal(await readFile(desktop, 'utf8'), desktopOriginal)
  assert.equal(await readWeb(), webInstalled)
  await writeFile(desktop, '- id: agent-monitor-dsh\n  disabled: true\n')
  assert.deepEqual(await statuses(), ['installed', 'conflict'])
  const removal = await planUninstall(both)
  assert.deepEqual(removal.files.map(f => f.action), ['update', 'skip'])
  await applyPlan(removal)
  assert.equal(await readWeb(), webOriginal)
  assert.match(await readFile(desktop, 'utf8'), /disabled: true/)
})

test('Desktop can be managed by CLI without Web, a dsh executable or a pre-existing profile', async t => {
  const { ctx: { homeDir, env }, file: web } = await fixture(t)
  const bin = fileURLToPath(new URL('../bin/agent-monitor.js', import.meta.url))
  const desktop = join(env.DSH_HOME, 'profiles/desktop/cordis.patch.yml')
  const run = (...args) => {
    const result = spawnSync(process.execPath, [bin, ...args, '--harness', 'dsh-desktop'], {
      env: { HOME: homeDir, DSH_HOME: env.DSH_HOME, PATH: '' }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(run('setup', '--dry-run'), /profiles\/desktop\/cordis.patch.yml/)
  await assert.rejects(stat(desktop), { code: 'ENOENT' })
  assert.match(run('setup', '--yes'), /DSH Desktop/)
  assert.match(run('status'), /dsh-desktop: installed/)
  assert.match(await readFile(desktop, 'utf8'), /agent-monitor-dsh/)
  await assert.rejects(stat(web), { code: 'ENOENT' })
  run('uninstall', '--yes')
  await assert.rejects(stat(desktop), { code: 'ENOENT' })
})
