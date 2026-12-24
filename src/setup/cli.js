import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { quoteShellArg } from './commands.js'
import { applyPlan, findExecutable, inspectAll, planSetup, planUninstall, resolveContext } from './engine.js'
import { HARNESSES, SCAN_HARNESSES, getHarnessConfig, parseHarnessList } from './harnesses/index.js'

const SUPPORTED_PLATFORMS = new Set(['darwin', 'linux'])

const SETUP_USAGE = [
  'agent-monitor setup [options]',
  '  --harness <list>           指定目标 Harness（' + HARNESSES.join(',') + '，可逗号分隔或多次传入）',
  '  --dry-run                  仅展示探测结果与待变更计划，不安装依赖也不写盘',
  '  --yes, -y                  非交互自动确认',
  '  --hook-runtime <node|bun>  指定写入配置使用的执行器（默认 node）',
  '  --sync                     对 claude/codex 回合与会话边界事件启用同步模式',
  '  --help, -h                 显示帮助信息',
].join('\n')

const UNINSTALL_USAGE = [
  'agent-monitor uninstall [options]',
  '  --harness <list>           指定目标 Harness（' + HARNESSES.join(',') + '，可逗号分隔或多次传入）',
  '  --dry-run                  仅展示探测结果与待移除计划，不写盘也不删除文件',
  '  --yes, -y                  非交互自动确认',
  '  --help, -h                 显示帮助信息',
].join('\n')

const STATUS_USAGE = 'agent-monitor status [--harness <list>]'

function parseCliArgs(argv, { allowExecutionOptions = false, allowRuntimeOptions = false, defaultAllHarnesses = false, usage }) {
  const harnessValues = []
  let help = false
  let dryRun = false
  let yes = false
  let runtime = 'node'
  let sync = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (allowExecutionOptions && arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (allowExecutionOptions && (arg === '--yes' || arg === '-y')) {
      yes = true
      continue
    }
    if (arg === '--harness') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for --harness.\nUsage:\n${usage}`)
      }
      harnessValues.push(next)
      i++
      continue
    }
    if (arg.startsWith('--harness=')) {
      harnessValues.push(arg.slice('--harness='.length))
      continue
    }
    if (allowRuntimeOptions && arg === '--sync') {
      sync = true
      continue
    }
    if (allowRuntimeOptions && arg === '--hook-runtime') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for --hook-runtime.\nUsage:\n${usage}`)
      }
      runtime = next
      i++
      continue
    }
    if (allowRuntimeOptions && arg.startsWith('--hook-runtime=')) {
      runtime = arg.slice('--hook-runtime='.length)
      continue
    }
    throw new Error(`Unknown argument "${arg}".\nUsage:\n${usage}`)
  }

  if (allowRuntimeOptions && runtime !== 'node' && runtime !== 'bun') {
    throw new Error(`Unsupported --hook-runtime value "${runtime}". Expected "node" or "bun".`)
  }

  const harnesses = harnessValues.length > 0
    ? parseHarnessList(harnessValues)
    : (defaultAllHarnesses ? [...HARNESSES] : null)

  if (!allowExecutionOptions) return { help, harnesses }
  return allowRuntimeOptions
    ? { help, harnesses, dryRun, yes, runtime, sync }
    : { help, harnesses, dryRun, yes }
}

function assertSupportedPlatform(platform) {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(
      `Unsupported platform "${platform}". agent-monitor setup/uninstall only supports macOS (darwin) and Linux (linux).`,
    )
  }
}

function repoFixCommand(repo) {
  if (repo.status === 'missing_dependencies') {
    return {
      command: 'npm',
      args: ['ci'],
      label: 'npm ci',
      reason: '缺少 node_modules',
      englishDetail: 'node_modules missing, run "npm ci"',
    }
  }
  if (repo.status === 'missing_validators') {
    return {
      command: 'npm',
      args: ['run', 'prepare'],
      label: 'npm run prepare',
      reason: '缺少 src/validators.cjs',
      englishDetail: 'node_modules present, run "npm run prepare" to build src/validators.cjs',
    }
  }
  return null
}

function formatRepoSummary(repo, { dryRun = false, english = false } = {}) {
  const fix = repoFixCommand(repo)
  if (english) {
    if (repo.status === 'ready') return 'ready (node_modules and src/validators.cjs present)'
    if (fix) return `${repo.status} (${fix.englishDetail})`
    return repo.status
  }
  if (!fix) return 'ready (node_modules 与 src/validators.cjs 已就绪)'
  if (dryRun) {
    return `${repo.status}（${fix.reason}；实际执行时将在 ${repo.repoDir} 运行 \`${fix.label}\`）`
  }
  return `${repo.status}（${fix.reason}；需在 ${repo.repoDir} 运行 \`${fix.label}\`）`
}

function defaultRunRepoCommand({ command, args, cwd, env, stdout, stderr }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    child.stdout?.on('data', chunk => stdout.write(chunk))
    child.stderr?.on('data', chunk => stderr.write(chunk))

    child.once('error', error => {
      rejectPromise(new Error(`Failed to execute "${command} ${args.join(' ')}": ${error.message}`))
    })
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolvePromise({ code: 0 })
      } else {
        const detail = signal ? `signal ${signal}` : `exit code ${code}`
        rejectPromise(new Error(`Command "${command} ${args.join(' ')}" failed (${detail}).`))
      }
    })
  })
}

function createPromptSession(input, output) {
  const isRawTerminal = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const rl = createInterface({
    input,
    output,
    terminal: isRawTerminal,
  })
  const iterator = isRawTerminal ? null : rl[Symbol.asyncIterator]()

  return {
    async ask(prompt) {
      if (isRawTerminal) {
        try {
          return await rl.question(prompt)
        } catch (error) {
          if (error?.code === 'ABORT_ERR' || error?.code === 'ERR_USE_AFTER_CLOSE') {
            return null
          }
          throw error
        }
      }
      output.write(prompt)
      const next = await iterator.next()
      if (next.done) return null
      return next.value
    },
    close() {
      rl.close()
    },
  }
}

function defaultSelectionForSetup(harnesses) {
  return harnesses.filter(item => item.defaultSelected).map(item => item.harness)
}

function defaultSelectionForUninstall(harnesses) {
  return harnesses
    .filter(item => item.hasManagedConfig || ['installed', 'outdated', 'partial'].includes(item.status))
    .map(item => item.harness)
}

function formatDetectionTable(report, selectedSet, { operation, dryRun }) {
  const lines = [
    `仓库路径: ${report.repo.repoDir}`,
  ]
  if (operation === 'setup') {
    lines.push(`依赖状态: ${formatRepoSummary(report.repo, { dryRun })}`)
    const runtimeLabel = report.runtime === 'bun'
      ? `bun (${report.bunPath})`
      : `node (${report.nodePath})`
    lines.push(`Hook 执行器: ${runtimeLabel}${report.sync ? '（已启用 --sync）' : '（默认异步）'}`)
  }

  lines.push('', 'Harness 探测结果:')
  report.harnesses.forEach((item, index) => {
    const mark = selectedSet.has(item.harness) ? 'x' : ' '
    const execText = item.executablePath ?? '未检测到可执行文件'
    const dirText = item.configDirs
      .map(dir => `${dir.path} (${dir.exists ? '已存在' : '不存在'})`)
      .join(', ')
    lines.push(`  [${mark}] ${index + 1}. ${item.harness} | 状态: ${item.status}`)
    if (item.usesCLI) lines.push(`      可执行文件: ${execText}`)
    lines.push(`      配置目录: ${dirText}`)
  })

  return `${lines.join('\n')}\n`
}

function formatActionLabel(file, operation) {
  switch (file.action) {
    case 'create':
      return '新建'
    case 'update':
      return operation === 'setup' ? '合并更新' : '移除受管条目'
    case 'delete':
      return '删除'
    case 'noop':
      return '无需改动'
    case 'skip':
      return '跳过'
    default:
      return file.action
  }
}

function formatPlanPreview(plan, repo, { dryRun }) {
  const lines = ['', plan.operation === 'setup' ? '待变更文件预览:' : '待卸载文件预览:']

  if (plan.operation === 'setup') {
    const fix = repoFixCommand(repo)
    if (fix) {
      lines.push(
        dryRun
          ? `- [依赖] ${fix.reason} -> 将执行 \`${fix.label}\`（dry-run 不执行）`
          : `- [依赖] ${fix.reason} -> 写盘前将执行 \`${fix.label}\``,
      )
    }
  }

  for (const harnessPlan of plan.harnesses) {
    lines.push(`- ${harnessPlan.harness} (${harnessPlan.currentStatus} -> ${harnessPlan.status}):`)
    for (const file of harnessPlan.files) {
      const actionLabel = formatActionLabel(file, plan.operation)
      const detail = file.reason ?? file.summary ?? ''
      const suffix = detail ? ` - ${detail}` : ''
      lines.push(`    [${actionLabel}] (${file.role}) ${file.path}${suffix}`)
      if (file.manualGuidance) {
        for (const line of file.manualGuidance.split('\n')) {
          lines.push(`      提示: ${line}`)
        }
      }
    }
  }

  if (plan.needsBackup) {
    lines.push('', `备份目录: ${plan.backupDir}`)
  }

  return `${lines.join('\n')}\n`
}

function isBlockingHarnessPlan(harnessPlan) {
  if (harnessPlan.status === 'invalid_config') return true
  if (harnessPlan.status === 'conflict' && harnessPlan.files.every(file => file.action === 'skip')) return true
  return false
}

function collectBlockingErrors(plan) {
  const errors = []
  for (const harnessPlan of plan.harnesses) {
    if (!isBlockingHarnessPlan(harnessPlan)) continue
    for (const file of harnessPlan.files) {
      if (file.status === 'invalid_config' || file.status === 'conflict') {
        errors.push(`${harnessPlan.harness} (${file.path}): ${file.reason}`)
      }
    }
  }
  return errors
}

function isHarnessActiveAfterSetup(harnessPlan) {
  if (isBlockingHarnessPlan(harnessPlan)) return false
  return harnessPlan.files.some(
    file => file.action === 'create' || file.action === 'update' || file.status === 'installed',
  )
}

function formatSetupPostGuidance(plan, applied, context) {
  const lines = ['', '接入完成摘要:']

  const changedFiles = [...applied.created, ...applied.updated]
  if (changedFiles.length > 0) {
    lines.push('已修改的文件:')
    for (const file of applied.created) {
      lines.push(`  [新建] ${file.path}`)
    }
    for (const file of applied.updated) {
      lines.push(`  [更新] ${file.path}`)
    }
  }

  if (applied.skipped.length > 0) {
    lines.push('已跳过的文件:')
    for (const file of applied.skipped) {
      lines.push(`  [跳过] ${file.path} (${file.reason})`)
    }
  }

  if (applied.backupDir) {
    lines.push(`备份目录: ${applied.backupDir}`)
  }

  const activePlans = plan.harnesses.filter(isHarnessActiveAfterSetup)
  if (activePlans.length > 0) {
    lines.push('', '各端生效提醒:')
    for (const harnessPlan of activePlans) {
      lines.push(...getHarnessConfig(harnessPlan.harness).formatPostSetupGuidance(harnessPlan))
    }

    const cliPath = join(context.repoDir, 'bin', 'agent-monitor.js')
    const baseCmd = `${quoteShellArg(context.nodePath)} ${quoteShellArg(cliPath)}`
    const watchHarnesses = activePlans
      .map(item => item.harness)
      .filter(name => SCAN_HARNESSES.includes(name))

    lines.push('', '启动命令（可直接复制执行）:')
    lines.push(`  启动 Monitor Core 监听: ${baseCmd} serve`)
    for (const harness of watchHarnesses) {
      lines.push(`  定期核对 ${harness} 活跃实例: ${baseCmd} watch ${harness}`)
    }
    lines.push('  临时停用 Adapter 上报: 在运行环境设置 AGENT_MONITOR_DISABLED=1')
  }

  return `${lines.join('\n')}\n`
}

function formatUninstallSummary(applied) {
  const lines = ['', '卸载完成摘要:']

  for (const file of applied.updated) {
    lines.push(`  [已清理] ${file.path}`)
  }
  for (const file of applied.deleted) {
    lines.push(`  [已删除] ${file.path}`)
  }
  for (const file of applied.skipped) {
    lines.push(`  [已跳过] ${file.path} (${file.reason})`)
  }
  if (applied.backupDir) {
    lines.push(`备份目录: ${applied.backupDir}`)
  }
  lines.push('已保留用户原有配置及接入后新增的其他自定义配置。')

  return `${lines.join('\n')}\n`
}

function formatStatusReport(report) {
  const lines = [
    `Repository: ${report.repo.repoDir}`,
    `Dependencies: ${formatRepoSummary(report.repo, { english: true })}`,
    `Runtime: node=${report.nodePath}${report.bunPath ? `, bun=${report.bunPath}` : ''}`,
    '',
    'Harnesses:',
  ]

  for (const item of report.harnesses) {
    const configSummary = item.configDirs
      .map(dir => `${dir.path} (${dir.exists ? 'exists' : 'missing'})`)
      .join(', ')

    lines.push(`- ${item.harness}: ${item.status}`)
    if (item.usesCLI) lines.push(`  executable: ${item.executablePath ?? 'not found'}`)
    lines.push(`  config: ${configSummary}`)

    for (const file of item.files) {
      const detail = file.reason ? ` (${file.reason})` : ''
      lines.push(`  file [${file.role}]: ${file.path} -> ${file.status}${detail}`)
    }

    for (const guidance of item.manualGuidance) {
      for (const line of guidance.split('\n')) {
        lines.push(`  hint: ${line}`)
      }
    }
  }

  return `${lines.join('\n')}\n`
}

async function promptHarnessSelection(promptSession, report, initialSelected, { operation, dryRun, stdout }) {
  const selected = new Set(initialSelected)
  const items = report.harnesses

  while (true) {
    stdout.write(formatDetectionTable(report, selected, { operation, dryRun }))
    const answer = await promptSession.ask(
      '输入编号(1-' + items.length + ')或 Harness 名称切换勾选（空格/逗号分隔，all 全选，none 清空），直接回车确认，输入 q 取消: ',
    )
    if (answer === null) {
      return null
    }
    const trimmed = answer.trim()
    if (trimmed === '') {
      return items.filter(item => selected.has(item.harness)).map(item => item.harness)
    }

    const lower = trimmed.toLowerCase()
    if (lower === 'q' || lower === 'quit' || lower === 'exit' || lower === 'cancel') {
      return null
    }
    if (lower === 'all' || lower === 'a') {
      for (const item of items) selected.add(item.harness)
      continue
    }
    if (lower === 'none') {
      selected.clear()
      continue
    }

    const tokens = trimmed.split(/[\s,]+/).filter(Boolean)
    const invalid = []
    const toToggle = []
    for (const token of tokens) {
      if (/^[1-9]\d*$/.test(token)) {
        const idx = Number.parseInt(token, 10) - 1
        if (idx >= 0 && idx < items.length) {
          toToggle.push(items[idx].harness)
          continue
        }
      }
      const lowerToken = token.toLowerCase()
      if (items.some(item => item.harness === lowerToken)) {
        toToggle.push(lowerToken)
        continue
      }
      invalid.push(token)
    }

    if (invalid.length > 0) {
      stdout.write(
        `无法识别的输入: ${invalid.join(', ')}。请输入 1-${items.length}、Harness 名称（${items.map(i => i.harness).join('/')}）、直接回车确认或输入 q 取消。\n`,
      )
      continue
    }

    for (const harness of toToggle) {
      if (selected.has(harness)) selected.delete(harness)
      else selected.add(harness)
    }
  }
}

async function promptConfirm(promptSession, message, { defaultYes = false } = {}) {
  const answer = await promptSession.ask(message)
  if (answer === null) return false
  const trimmed = answer.trim().toLowerCase()
  if (trimmed === '') return defaultYes
  return trimmed === 'y' || trimmed === 'yes'
}

async function runFlow(operation, argv = [], options = {}) {
  const parsed = parseCliArgs(argv, {
    allowExecutionOptions: true,
    allowRuntimeOptions: operation === 'setup',
    usage: operation === 'setup' ? SETUP_USAGE : UNINSTALL_USAGE,
  })
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr

  if (parsed.help) {
    stdout.write(`${operation === 'setup' ? SETUP_USAGE : UNINSTALL_USAGE}\n`)
    return { operation, help: true, hasBlockingErrors: false }
  }

  const context = resolveContext(options)
  assertSupportedPlatform(context.platform)

  const runtime = operation === 'setup' ? parsed.runtime : 'node'
  const sync = operation === 'setup' ? parsed.sync : false

  let resolvedBunPath = context.bunPath
  if (operation === 'setup' && runtime === 'bun') {
    if (resolvedBunPath === undefined) {
      resolvedBunPath = await findExecutable('bun', context.pathEnv)
    }
    if (!resolvedBunPath) {
      throw new Error('Bun executable not found in PATH; install bun or omit --hook-runtime bun')
    }
  }

  const interactive = options.interactive ?? Boolean(stdin.isTTY && stdout.isTTY)
  const shouldPrompt = !parsed.yes && !parsed.dryRun
  if (shouldPrompt && !interactive) {
    throw new Error(
      `当前标准输入/输出不是交互式终端（TTY），已拒绝等待输入。\n` +
      `请使用 "agent-monitor ${operation} --dry-run" 预览待变更内容，或使用 "agent-monitor ${operation} --yes" 非交互执行。`,
    )
  }

  const inspectHarnesses = shouldPrompt || !parsed.harnesses ? HARNESSES : parsed.harnesses
  const report = await inspectAll({
    ...context,
    bunPath: resolvedBunPath,
    harnesses: inspectHarnesses,
    runtime,
    sync,
  })

  const defaultSelected = parsed.harnesses
    ?? (operation === 'setup'
      ? defaultSelectionForSetup(report.harnesses)
      : defaultSelectionForUninstall(report.harnesses))

  const promptSession = shouldPrompt ? createPromptSession(stdin, stdout) : null

  try {
    let selectedHarnesses
    if (shouldPrompt) {
      selectedHarnesses = await promptHarnessSelection(promptSession, report, defaultSelected, {
        operation,
        dryRun: parsed.dryRun,
        stdout,
      })
      if (selectedHarnesses === null) {
        stdout.write('已取消，未修改任何文件。\n')
        return { operation, cancelled: true, hasBlockingErrors: false }
      }
    } else {
      selectedHarnesses = defaultSelected
      stdout.write(formatDetectionTable(report, new Set(selectedHarnesses), {
        operation,
        dryRun: parsed.dryRun,
      }))
    }

    if (selectedHarnesses.length === 0) {
      if (operation === 'setup') {
        stdout.write(
          '未选择任何 Harness（未在 PATH 中检测到可执行文件或未勾选任何项）。如需强制接入，请交互勾选或传入 --harness <list>。\n',
        )
      } else {
        stdout.write('未选择任何可卸载的 Harness，无需改动。\n')
      }
      return {
        operation,
        dryRun: parsed.dryRun,
        selectedHarnesses: [],
        repo: report.repo,
        plan: null,
        applied: null,
        hasBlockingErrors: false,
      }
    }

    let plan = operation === 'setup'
      ? await planSetup({
          ...context,
          bunPath: report.bunPath,
          harnesses: selectedHarnesses,
          runtime,
          sync,
        })
      : await planUninstall({
          ...context,
          harnesses: selectedHarnesses,
        })

    stdout.write(formatPlanPreview(plan, report.repo, { dryRun: parsed.dryRun }))

    if (parsed.dryRun) {
      stdout.write('\n--dry-run 模式：未执行依赖安装，未修改任何文件。\n')
      return {
        operation,
        dryRun: true,
        selectedHarnesses,
        repo: report.repo,
        plan,
        applied: null,
        hasBlockingErrors: false,
      }
    }

    const fix = operation === 'setup' ? repoFixCommand(report.repo) : null
    let blockingErrors = collectBlockingErrors(plan)

    if (!plan.hasChanges && !fix) {
      if (blockingErrors.length > 0) {
        stdout.write('\n未执行任何文件变更（存在阻塞错误或文件冲突，请查看错误详情）。\n')
      } else if (operation === 'setup') {
        stdout.write('\n所选 Harness 均已是最新，无需改动。\n')
      } else {
        stdout.write('\n所选 Harness 当前无可卸载的受管配置，无需改动。\n')
      }
      for (const message of blockingErrors) {
        stderr.write(`错误: ${message}\n`)
      }
      return {
        operation,
        dryRun: false,
        selectedHarnesses,
        repo: report.repo,
        plan,
        applied: null,
        hasBlockingErrors: blockingErrors.length > 0,
      }
    }

    let repoCommandRan = null
    if (fix) {
      let allowFix = parsed.yes
      if (shouldPrompt) {
        allowFix = await promptConfirm(
          promptSession,
          `\n仓库${fix.reason}，是否现在在 ${report.repo.repoDir} 执行 "${fix.label}"？[Y/n] `,
          { defaultYes: true },
        )
      }
      if (!allowFix) {
        stdout.write(
          '已取消依赖安装。未安装依赖或未编译 src/validators.cjs 将导致 Hook 无法正常工作，已中止 setup，未修改任何文件。\n',
        )
        return {
          operation,
          cancelled: true,
          reason: 'dependencies_declined',
          selectedHarnesses,
          repo: report.repo,
          plan,
          applied: null,
          hasBlockingErrors: false,
        }
      }

      stdout.write(`\n正在仓库根目录执行 "${fix.label}"...\n`)
      const runRepoCommand = options.runRepoCommand ?? defaultRunRepoCommand
      await runRepoCommand({
        command: fix.command,
        args: fix.args,
        cwd: report.repo.repoDir,
        env: context.env,
        stdout,
        stderr,
      })
      repoCommandRan = fix.label
      // Some harnesses depend on newly installed repo packages to parse existing configs.
      if (plan.hasErrors && selectedHarnesses.some(id => getHarnessConfig(id).replanAfterRepoFix)) {
        plan = await planSetup({ ...context, bunPath: report.bunPath, harnesses: selectedHarnesses, runtime, sync })
        blockingErrors = collectBlockingErrors(plan)
        stdout.write(formatPlanPreview(plan, { ...report.repo, status: 'ready' }, { dryRun: false }))
      }
    }

    if (!plan.hasChanges) {
      stdout.write('\n依赖已就绪；所选 Harness 配置均已是最新，无需改动。\n')
      for (const message of blockingErrors) {
        stderr.write(`错误: ${message}\n`)
      }
      return {
        operation,
        dryRun: false,
        selectedHarnesses,
        repo: report.repo,
        repoCommandRan,
        plan,
        applied: null,
        hasBlockingErrors: blockingErrors.length > 0,
      }
    }

    if (shouldPrompt) {
      const confirmed = await promptConfirm(
        promptSession,
        `\n确认执行以上${operation === 'setup' ? '写入' : '卸载'}变更？[y/N] `,
        { defaultYes: false },
      )
      if (!confirmed) {
        stdout.write('已取消，未修改任何文件。\n')
        return {
          operation,
          cancelled: true,
          selectedHarnesses,
          repo: report.repo,
          repoCommandRan,
          plan,
          applied: null,
          hasBlockingErrors: false,
        }
      }
    }

    const applied = await applyPlan(plan, { dryRun: false, homeDir: context.homeDir })
    if (operation === 'setup') {
      stdout.write(formatSetupPostGuidance(plan, applied, context))
    } else {
      stdout.write(formatUninstallSummary(applied))
    }

    for (const message of blockingErrors) {
      stderr.write(`错误: ${message}\n`)
    }

    return {
      operation,
      dryRun: false,
      selectedHarnesses,
      repo: report.repo,
      repoCommandRan,
      plan,
      applied,
      hasBlockingErrors: blockingErrors.length > 0,
    }
  } finally {
    promptSession?.close()
  }
}

export async function runSetup(argv = [], options = {}) {
  return runFlow('setup', argv, options)
}

export async function runUninstall(argv = [], options = {}) {
  return runFlow('uninstall', argv, options)
}

export async function runStatus(argv = [], options = {}) {
  const parsed = parseCliArgs(argv, {
    allowExecutionOptions: false,
    allowRuntimeOptions: false,
    defaultAllHarnesses: true,
    usage: STATUS_USAGE,
  })
  const write = options.stdout ? text => options.stdout.write(text) : text => process.stdout.write(text)

  if (parsed.help) {
    write(`${STATUS_USAGE}\n`)
    return { help: true }
  }

  const report = await inspectAll({ ...options, harnesses: parsed.harnesses })
  write(formatStatusReport(report))
  return report
}
