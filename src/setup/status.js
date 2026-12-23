import { HARNESSES, parseHarnessList } from './constants.js'
import { inspectAll } from './plan.js'

const STATUS_USAGE = 'agent-monitor status [--harness <list>]'

export function parseStatusArgs(argv = []) {
  const harnessValues = []
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--harness') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for --harness.\nUsage: ${STATUS_USAGE}`)
      }
      harnessValues.push(next)
      i++
      continue
    }
    if (arg.startsWith('--harness=')) {
      harnessValues.push(arg.slice('--harness='.length))
      continue
    }
    throw new Error(`Unknown argument "${arg}".\nUsage: ${STATUS_USAGE}`)
  }

  return {
    help,
    harnesses: harnessValues.length > 0 ? parseHarnessList(harnessValues) : [...HARNESSES],
  }
}

function formatRepoStatus(repo) {
  switch (repo.status) {
    case 'ready':
      return 'ready (node_modules and src/validators.cjs present)'
    case 'missing_validators':
      return 'missing_validators (node_modules present, run "npm run prepare" to build src/validators.cjs)'
    case 'missing_dependencies':
      return 'missing_dependencies (node_modules missing, run "npm ci")'
    default:
      return repo.status
  }
}

export function formatStatusReport(report) {
  const lines = [
    `Repository: ${report.repo.repoDir}`,
    `Dependencies: ${formatRepoStatus(report.repo)}`,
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

export async function runStatus(argv = [], options = {}) {
  const parsed = parseStatusArgs(argv)
  const write = options.stdout ? text => options.stdout.write(text) : text => process.stdout.write(text)

  if (parsed.help) {
    write(`${STATUS_USAGE}\n`)
    return { help: true }
  }

  const report = await inspectAll({ ...options, harnesses: parsed.harnesses })
  write(formatStatusReport(report))
  return report
}
