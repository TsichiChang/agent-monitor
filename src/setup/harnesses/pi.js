import { join, posix, resolve } from 'node:path'
import { readTextFile } from '../fs.js'

function quoteJsSingleString(value) {
  if (typeof value !== 'string') throw new TypeError('String value required')
  return `'${value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')}'`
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

function buildPiExtensionContent(repoDir) {
  const adapterPath = join(resolve(repoDir), 'src', 'adapters', 'pi.js')
  return `export { default } from ${quoteJsSingleString(adapterPath)}\n`
}

function parseManagedPiExtension(content) {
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

export function createPiHarness(meta) {
  return {
    id: meta.id,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: false,
    replanAfterRepoFix: false,

    resolvePaths({ homeDir }) {
      const configDir = join(homeDir, '.pi', 'agent')
      return {
        configDirs: [configDir],
        targetFiles: [{ role: 'extension', path: join(configDir, 'extensions', 'agent-monitor.js') }],
      }
    },

    async inspect(targetFiles, context) {
      const filePath = targetFiles[0].path
      const readResult = await readTextFile(filePath)
      const desiredContent = buildPiExtensionContent(context.repoDir)
      let file

      if (!readResult.exists) {
        file = {
          role: 'extension',
          path: filePath,
          exists: false,
          status: 'not_installed',
          hasManagedConfig: false,
        }
      } else if (!readResult.ok) {
        file = {
          role: 'extension',
          path: filePath,
          exists: true,
          status: 'invalid_config',
          hasManagedConfig: false,
          reason: readResult.error,
        }
      } else if (!parseManagedPiExtension(readResult.content)) {
        file = {
          role: 'extension',
          path: filePath,
          exists: true,
          status: 'conflict',
          hasManagedConfig: false,
          reason: `Existing non-managed pi extension at ${filePath}; refusing to overwrite or delete`,
          mode: readResult.mode,
        }
      } else {
        file = {
          role: 'extension',
          path: filePath,
          exists: true,
          status: readResult.content === desiredContent ? 'installed' : 'outdated',
          hasManagedConfig: true,
          mode: readResult.mode,
        }
      }

      return { status: file.status, files: [file] }
    },

    planSetup(inspected, context) {
      const file = inspected.files[0]
      if (file.status === 'conflict') {
        return {
          status: 'conflict',
          files: [{
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'skip',
            status: 'conflict',
            reason: file.reason,
          }],
        }
      }
      if (file.status === 'installed') {
        return {
          status: 'noop',
          files: [{
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'noop',
            status: 'installed',
            reason: 'Already up to date',
          }],
        }
      }
      return {
        status: 'planned',
        files: [{
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: file.exists ? 'update' : 'create',
          status: file.status,
          mode: file.mode,
          content: buildPiExtensionContent(context.repoDir),
          summary: `${file.exists ? 'Update' : 'Create'} pi extension`,
        }],
      }
    },

    planUninstall(inspected) {
      const file = inspected.files[0]
      if (!file.exists) {
        return {
          status: 'noop',
          files: [{
            role: file.role,
            path: file.path,
            exists: false,
            action: 'noop',
            status: 'not_installed',
            reason: 'Not installed',
          }],
        }
      }
      if (file.status === 'conflict') {
        return {
          status: 'conflict',
          files: [{
            role: file.role,
            path: file.path,
            exists: true,
            action: 'skip',
            status: 'conflict',
            reason: file.reason,
          }],
        }
      }
      return {
        status: 'planned',
        files: [{
          role: file.role,
          path: file.path,
          exists: true,
          action: 'delete',
          status: file.status,
          mode: file.mode,
          summary: 'Remove managed pi extension',
        }],
      }
    },

    formatPostSetupGuidance() {
      return [
        '- pi:',
        '  * 下次启动 `pi` 自动生效，无需单独运行 `watch`。',
      ]
    },
  }
}
