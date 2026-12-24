import { basename, join, resolve } from 'node:path'

const SAFE_SHELL_ARG = /^[A-Za-z0-9_./:@%+=,-]+$/
const SHELL_META = new Set(['|', '&', ';', '<', '>', '(', ')', '`'])

export function quoteShellArg(arg) {
  if (typeof arg !== 'string') throw new TypeError('Shell argument must be a string')
  if (arg.length > 0 && SAFE_SHELL_ARG.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

// Tokenize a simple POSIX shell command; returns null for compound pipelines or syntax errors.
export function splitShellArgs(command) {
  if (typeof command !== 'string') return null
  const tokens = []
  let current = ''
  let inToken = false
  let quote = null

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          if (next !== '\n') current += next
          i++
        } else {
          current += ch
        }
      } else if (ch === '`' || (ch === '$' && command[i + 1] === '(')) {
        return null
      } else {
        current += ch
      }
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }

    if (SHELL_META.has(ch) || (ch === '$' && command[i + 1] === '(')) return null

    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }

    if (ch === '\\') {
      if (i + 1 >= command.length) return null
      current += command[++i]
      inToken = true
      continue
    }

    current += ch
    inToken = true
  }

  if (quote !== null) return null
  if (inToken) tokens.push(current)
  return tokens
}

function isAgentMonitorCliPath(token) {
  if (!token) return false
  const normalized = token.replaceAll('\\', '/')
  return (
    normalized === 'bin/agent-monitor.js' ||
    normalized.endsWith('/bin/agent-monitor.js') ||
    basename(normalized) === 'agent-monitor.js'
  )
}

function isAgentMonitorBin(token) {
  if (!token) return false
  const name = basename(token.replaceAll('\\', '/'))
  return name === 'agent-monitor' || name === 'agent-monitor.js'
}

export function isManagedCommand(command, expectedSubcommand, expectedHarness, options = {}) {
  const tokens = splitShellArgs(command)
  if (!tokens || tokens.length < 3) return false

  let argsIndex = -1
  if (isAgentMonitorBin(tokens[0])) {
    argsIndex = 1
  } else {
    // Allow `<node|bun> [flags...] <.../bin/agent-monitor.js> <subcommand> <harness> [allowedFlag]`
    let i = 1
    while (i < tokens.length && tokens[i].startsWith('-')) i++
    if (i < tokens.length && isAgentMonitorCliPath(tokens[i])) {
      argsIndex = i + 1
    }
  }

  if (argsIndex < 0) return false
  const rest = tokens.slice(argsIndex)
  if (rest[0] !== expectedSubcommand || rest[1] !== expectedHarness) return false
  if (rest.length === 2) return true
  if (rest.length === 3 && Array.isArray(options.allowedFlags) && options.allowedFlags.includes(rest[2])) {
    return true
  }
  return false
}

export function buildCommand({
  repoDir,
  nodePath,
  bunPath,
  runtime = 'node',
  subcommand,
  harness,
  extraArgs = [],
}) {
  const cliPath = join(resolve(repoDir), 'bin', 'agent-monitor.js')
  const parts = []

  if (runtime === 'bun') {
    if (!bunPath) {
      throw new Error('Bun executable not found in PATH; install bun or omit --hook-runtime bun')
    }
    parts.push(quoteShellArg(resolve(bunPath)), '--no-env-file', '--no-install')
  } else if (runtime === 'node') {
    parts.push(quoteShellArg(resolve(nodePath)))
  } else {
    throw new Error(`Unsupported hook runtime "${runtime}". Expected "node" or "bun"`)
  }

  parts.push(quoteShellArg(cliPath), subcommand, harness, ...extraArgs.map(quoteShellArg))
  return parts.join(' ')
}
