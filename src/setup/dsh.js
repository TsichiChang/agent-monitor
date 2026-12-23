import { lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { readTextFile } from './fs.js'
import { harnessDefinition } from './constants.js'

const id = 'agent-monitor-dsh'
const modulePath = 'src/adapters/dsh.js'
const marker = '# agent-monitor:dsh'
const conflict = {
  status: 'conflict',
  reason: '已有同名插件或接入项已被手动修改，请检查当前配置，避免重复加载。',
}
const invalid = {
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

// JSON flow mappings are valid YAML. Keep one self-contained row so edits to
// the rest of the profile (comments, !!js, anchors, whitespace) stay verbatim.
function entry(name) {
  return JSON.stringify({ insert: [{ id, name }] })
}

async function edit(text, desired, exists) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const row = entry(desired)
  if (!text.trim()) {
    const added = '- ' + row + ' ' + marker + (exists ? '' : '-file') + eol
    return { status: 'not_installed', setup: added + text }
  }
  // Keep status usable before npm ci. Never execute tags or expand aliases.
  const { parseDocument, isMap, isSeq, visit } = await import('yaml')
  const doc = parseDocument(text, { logLevel: 'silent', prettyErrors: false })
  const list = doc.contents
  if (doc.errors.length || (list && (!isSeq(list) || !list.items.every(isMap)))) return invalid
  if (!list) {
    if (!text.split(/\r?\n/).every(line => !line.trim() || line.trimStart().startsWith('#'))) return invalid
    return { status: 'not_installed', setup: '- ' + row + ' ' + marker + eol + text }
  }

  let matches = 0
  visit(list, {
    Map(_, node) {
      if (node.get('id') === id || node.get('name') === desired) matches++
    },
  })
  const item = list.items.find(node => node.getIn(['insert', 0, 'id']) === id)
  if (!item) {
    if (matches || text.includes(marker)) return conflict
    const start = list.range[0]
    const at = list.flow ? start + 1 : start
    const prefix = text.slice(0, at)
    const indent = prefix.slice(prefix.lastIndexOf('\n') + 1)
    if (!list.flow && indent.trim()) return invalid
    const added = list.flow ? row + ', ' + marker + eol : '- ' + row + ' ' + marker + eol + indent
    return { status: 'not_installed', setup: prefix + added + text.slice(at) }
  }

  const name = item.getIn(['insert', 0, 'name'])
  if (matches !== 1 || typeof name !== 'string' || !isAbsolute(name) || !name.endsWith('/' + modulePath)) return conflict
  const [start, end] = item.range
  const original = entry(name)
  if (text.slice(start, end) !== original) return conflict
  const from = list.flow ? start : start - 2
  const owned = (list.flow ? original + ', ' : '- ' + original + ' ') + marker
  if (!text.startsWith(owned, from)) return conflict
  const created = text.startsWith('-file', from + owned.length)
  const line = owned + (created ? '-file' : '') + eol
  if (!text.startsWith(line, from)) return conflict

  const before = text.slice(0, from)
  let after = text.slice(from + line.length)
  const indent = before.slice(before.lastIndexOf('\n') + 1)
  if (!list.flow && indent && after.startsWith(indent)) after = after.slice(indent.length)
  const remainder = before + after
  const setup = text.slice(0, start) + row + text.slice(end)
  return {
    status: name === desired ? 'installed' : 'outdated',
    setup,
    uninstall: created && !remainder ? null : remainder,
  }
}

export async function inspectDshFile({ path, role }, repoDir) {
  const read = await readPatch(path)
  const file = { path, role, exists: read.exists, hasManagedConfig: false }
  if (read.exists && !read.ok) return { ...file, status: 'invalid_config', reason: read.error }
  const desired = join(repoDir, modulePath)
  const change = await edit(read.content ?? '', desired, read.exists).catch(error =>
    error.code === 'ERR_MODULE_NOT_FOUND'
      ? { status: 'invalid_config', reason: '缺少 YAML 解析器，请先安装 agent-monitor 依赖。' }
      : invalid)
  return {
    ...file, status: change.status, reason: change.reason,
    hasManagedConfig: change.status === 'installed' || change.status === 'outdated',
    data: { ...change, original: read.content, mode: read.mode },
  }
}

export function planDsh(inspected, operation) {
  const { harness, status, files: [source], conflicts, invalidFiles, manualGuidance } = inspected
  const { data, ...file } = source
  const content = data?.[operation]
  const skip = status === 'conflict' || status === 'invalid_config'
  const noop = operation === 'setup' ? status === 'installed' : !source.hasManagedConfig
  const target = { harness, ...file }
  if (skip) target.action = 'skip'
  else if (noop) target.action = 'noop'
  else {
    target.action = content === null ? 'delete' : file.exists ? 'update' : 'create'
    target.mode = data.mode ?? 0o600
    const client = harnessDefinition(harness).shortLabel
    target.summary = operation === 'setup' ? `为 ${client} 自动加载只读插件` : `移除 ${client} 只读插件`
    // Profile patches may contain credentials. Never serialize the profile to
    // setup-rpc, even in a dry run or as part of the apply result.
    Object.defineProperties(target, {
      content: { value: content },
      original: { value: data.original },
    })
  }
  return {
    harness, currentStatus: status, status: skip ? status : noop ? 'noop' : 'planned',
    conflicts, invalidFiles, manualGuidance, files: [target],
  }
}

export async function verifyDshFile(file) {
  const current = await readPatch(file.path)
  if (!Object.hasOwn(file, 'original') || current.exists !== file.exists ||
    (current.exists && (!current.ok || current.content !== file.original || current.mode !== file.mode))) {
    throw new Error(`${harnessDefinition(file.harness).shortLabel} 配置已变化，请重新预览。`)
  }
}
