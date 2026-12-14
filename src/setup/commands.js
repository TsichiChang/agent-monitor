import { basename, join, posix, resolve } from 'node:path'

const SAFE_SHELL_ARG = /^[A-Za-z0-9_./:@%+=,-]+$/
const SHELL_META = new Set(['|', '&', ';', '<', '>', '(', ')', '`'])

export function quoteShellArg(arg) {
  if (typeof arg !== 'string') throw new TypeError('Shell argument must be a string')
  if (arg.length > 0 && SAFE_SHELL_ARG.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export function quoteJsSingleString(value) {
  if (typeof value !== 'string') throw new TypeError('String value required')
  return `'${value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')}'`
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

export function isManagedCommand(command, expectedSubcommand, expectedHarness) {
  const tokens = splitShellArgs(command)
  if (!tokens || tokens.length < 3) return false

  let argsIndex = -1
  if (isAgentMonitorBin(tokens[0])) {
    argsIndex = 1
  } else {
    // Allow `<node|bun> [flags...] <.../bin/agent-monitor.js> <subcommand> <harness> [--sync]`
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
  if (
    rest.length === 3 &&
    expectedSubcommand === 'hook' &&
    (expectedHarness === 'claude' || expectedHarness === 'codex') &&
    rest[2] === '--sync'
  ) {
    return true
  }
  return false
}

export function buildCommand({ repoDir, nodePath, bunPath, runtime = 'node', subcommand, harness, sync = false }) {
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

  parts.push(quoteShellArg(cliPath), subcommand, harness)
  if (sync) parts.push('--sync')
  return parts.join(' ')
}

export function buildPiExtensionContent(repoDir) {
  const adapterPath = join(resolve(repoDir), 'src', 'adapters', 'pi.js')
  return `export { default } from ${quoteJsSingleString(adapterPath)}\n`
}

function unescapeJsString(raw, quote) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') {
      if (ch === quote || ch === '\n' || ch === '\r') return null
      out += ch
      continue
    }
    if (i + 1 >= raw.length) return null
    const next = raw[++i]
    switch (next) {
      case '\\': out += '\\'; break
      case "'": out += "'"; break
      case '"': out += '"'; break
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case 'u': {
        if (raw[i + 1] === '{') {
          const end = raw.indexOf('}', i + 2)
          if (end < 0) return null
          const cp = Number.parseInt(raw.slice(i + 2, end), 16)
          if (!Number.isFinite(cp)) return null
          out += String.fromCodePoint(cp)
          i = end
        } else {
          const hex = raw.slice(i + 1, i + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
          out += String.fromCodePoint(Number.parseInt(hex, 16))
          i += 4
        }
        break
      }
      default:
        out += next
    }
  }
  return out
}

export function parseManagedPiExtension(content) {
  if (typeof content !== 'string') return null
  const trimmed = content.trim()
  const match = /^export\s*\{\s*default\s*\}\s*from\s*(['"])(.*)\1\s*;?$/.exec(trimmed)
  if (!match) return null

  const [, quote, rawSpecifier] = match
  const specifier = unescapeJsString(rawSpecifier, quote)
  if (!specifier) return null

  const normalized = posix.normalize(specifier.replaceAll('\\', '/'))
  if (normalized === 'src/adapters/pi.js' || normalized.endsWith('/src/adapters/pi.js')) {
    return { specifier }
  }
  return null
}
