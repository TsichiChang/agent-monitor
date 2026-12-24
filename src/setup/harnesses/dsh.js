import { lstat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { readTextFile } from '../fs.js'

const PLUGIN_ID = 'agent-monitor-dsh'
const MODULE_PATH = 'src/adapters/dsh.js'
const MARKER = '# agent-monitor:dsh'
const CONFLICT = {
  status: 'conflict',
  reason: '已有同名插件或接入项已被手动修改，请检查当前配置，避免重复加载。',
}
const INVALID = {
  status: 'invalid_config',
  reason: '无法安全解析 DSH 配置，请检查 YAML 是否为有效的补丁列表。',
}

async function readPatch(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      return { exists: true, ok: false, error: 'DSH 配置为符号链接，请手动配置。' }
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    return { exists: true, ok: false, error: error.message }
  }
  return readTextFile(path)
}

// Insert a self-contained flow mapping, leaving the rest of the YAML verbatim.
function entry(name) {
  return JSON.stringify({ insert: [{ id: PLUGIN_ID, name }] })
}

async function editPatch(text, desired, exists) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const row = entry(desired)
  if (!text.trim()) {
    const added = '- ' + row + ' ' + MARKER + (exists ? '' : '-file') + eol
    return { status: 'not_installed', setup: added + text }
  }
  // Keep status usable before npm ci. Never execute tags or expand aliases.
  const { parseDocument, isMap, isSeq, visit } = await import('yaml')
  const doc = parseDocument(text, { logLevel: 'silent', prettyErrors: false })
  const list = doc.contents
  if (doc.errors.length || (list && (!isSeq(list) || !list.items.every(isMap)))) return INVALID
  if (!list) {
    if (!text.split(/\r?\n/).every(line => !line.trim() || line.trimStart().startsWith('#'))) return INVALID
    return { status: 'not_installed', setup: '- ' + row + ' ' + MARKER + eol + text }
  }

  let matches = 0
  visit(list, {
    Map(_, node) {
      if (node.get('id') === PLUGIN_ID || node.get('name') === desired) matches++
    },
  })
  const item = list.items.find(node => node.getIn(['insert', 0, 'id']) === PLUGIN_ID)
  if (!item) {
    if (matches || text.includes(MARKER)) return CONFLICT
    const start = list.range[0]
    const at = list.flow ? start + 1 : start
    const prefix = text.slice(0, at)
    const indent = prefix.slice(prefix.lastIndexOf('\n') + 1)
    if (!list.flow && indent.trim()) return INVALID
    const added = list.flow ? row + ', ' + MARKER + eol : '- ' + row + ' ' + MARKER + eol + indent
    return { status: 'not_installed', setup: prefix + added + text.slice(at) }
  }

  const pathNode = item.getIn(['insert', 0, 'name'], true)
  const name = pathNode?.value
  if (matches !== 1 || pathNode?.type !== 'QUOTE_DOUBLE' ||
    typeof name !== 'string' || !isAbsolute(name) || !name.endsWith('/' + MODULE_PATH)) return CONFLICT
  const [start, end] = item.range
  // DSH folds paths (including backslash continuations) when saving preferences.
  // Check the decoded path above and only allow whitespace in the surrounding
  // generated syntax. Extra settings, comments, tags or anchors are not ours.
  const [pathStart, pathEnd] = pathNode.range
  const shape = text.slice(start, pathStart) + '""' + text.slice(pathEnd, end)
  if (shape.replace(/[ \t\r\n]/g, '') !== entry('')) return CONFLICT
  if (!list.flow && text.slice(start - 2, start) !== '- ') return CONFLICT
  const before = text.slice(0, list.flow ? start : start - 2)
  const suffix = (list.flow ? ', ' : ' ') + MARKER
  const tail = text.slice(end)
  const created = tail.startsWith(suffix + '-file')
  const line = suffix + (created ? '-file' : '') + eol
  let after
  if (tail.startsWith(line)) {
    after = tail.slice(line.length)
  } else if (list.flow && list.items.length === 1 && list.comment?.trim() === MARKER.slice(2) &&
    tail.trim() === '] ' + MARKER) {
    // With an initially empty [] the emitter can attach our comment to ']'.
    after = ']' + (tail.endsWith(eol) ? eol : '')
  } else if (!list.flow && item === list.items[0] && doc.comment?.trim() === MARKER.slice(2) &&
    tail.startsWith(eol) && tail.endsWith(eol + MARKER + eol)) {
    // Converting that same [] to a block list moves the marker below the new
    // client settings. Remove only the first entry and the standalone marker.
    after = tail.slice(eol.length, -(MARKER.length + eol.length))
  } else {
    return CONFLICT
  }
  const indent = before.slice(before.lastIndexOf('\n') + 1)
  if (!list.flow && indent && after.startsWith(indent)) after = after.slice(indent.length)
  const remainder = before + after
  const setup = text.slice(0, pathStart) + JSON.stringify(desired) + text.slice(pathEnd)
  return {
    status: name === desired ? 'installed' : 'outdated',
    setup,
    uninstall: created && !remainder ? null : remainder,
  }
}

export function createDshHarness(meta) {
  const profile = meta.dshProfile

  function planOperation(inspected, operation) {
    const { status, files: [source] } = inspected
    const { data, ...file } = source
    const content = data?.[operation]
    const skip = status === 'conflict' || status === 'invalid_config'
    const noop = operation === 'setup' ? status === 'installed' : !source.hasManagedConfig
    const target = {
      role: file.role,
      path: file.path,
      exists: file.exists,
      status: file.status,
      ...(file.reason !== undefined ? { reason: file.reason } : {}),
    }

    if (skip) {
      target.action = 'skip'
    } else if (noop) {
      target.action = 'noop'
    } else {
      target.action = content === null ? 'delete' : file.exists ? 'update' : 'create'
      target.mode = data.mode ?? 0o600
      target.summary = operation === 'setup'
        ? `为 ${meta.shortLabel} 自动加载只读插件`
        : `移除 ${meta.shortLabel} 只读插件`
      target.redactContent = true
      target.content = content
      target.original = data.original
    }

    return {
      status: skip ? status : noop ? 'noop' : 'planned',
      files: [target],
    }
  }

  return {
    id: meta.id,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: true,
    replanAfterRepoFix: true,

    resolvePaths({ homeDir, env }) {
      const root = env.DSH_HOME?.trim() ? env.DSH_HOME : join(homeDir, '.dsh')
      const expanded = root === '~' || root.startsWith('~/') ? join(homeDir, root.slice(1)) : root
      const configDir = resolve(expanded, 'profiles', profile)
      return {
        configDirs: [configDir],
        targetFiles: [{ role: profile, path: join(configDir, 'cordis.patch.yml') }],
      }
    },

    async inspect(targetFiles, context) {
      const { path, role } = targetFiles[0]
      const read = await readPatch(path)
      const base = { path, role, exists: read.exists, hasManagedConfig: false }
      if (read.exists && !read.ok) {
        const file = { ...base, status: 'invalid_config', reason: read.error }
        return { status: file.status, files: [file] }
      }
      const desired = join(context.repoDir, MODULE_PATH)
      const change = await editPatch(read.content ?? '', desired, read.exists).catch(error =>
        error.code === 'ERR_MODULE_NOT_FOUND'
          ? { status: 'invalid_config', reason: '缺少 YAML 解析器，请先安装 agent-monitor 依赖。' }
          : INVALID)
      const file = {
        ...base,
        status: change.status,
        reason: change.reason,
        hasManagedConfig: change.status === 'installed' || change.status === 'outdated',
        data: { ...change, original: read.content, mode: read.mode },
      }
      return { status: file.status, files: [file] }
    },

    planSetup(inspected) {
      return planOperation(inspected, 'setup')
    },

    planUninstall(inspected) {
      return planOperation(inspected, 'uninstall')
    },

    async verify(file) {
      const current = await readPatch(file.path)
      if (!Object.hasOwn(file, 'original') || current.exists !== file.exists ||
        (current.exists && (!current.ok || current.content !== file.original || current.mode !== file.mode))) {
        throw new Error(`${meta.shortLabel} 配置已变化，请重新预览。`)
      }
    },

    formatPostSetupGuidance() {
      return [`- ${meta.shortLabel}  ${meta.setupHint}`]
    },
  }
}
