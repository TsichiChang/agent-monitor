import { lstat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import {
  buildGatewayObserverDocument,
  buildGatewayObserverPlanPlaceholder,
  formatPairingRequiredGuidance,
  generateDeviceIdentity,
  parseGatewayObserverContent,
  readGatewayStatus,
  resolveGatewayObserverPaths,
  resolveOpenClawConfigPaths,
} from '../openclaw-gateway-state.js'
import { checkNoSymlinkDir, readNoSymlinkFile, safeRemoveEmptyDir } from '../fs.js'
import { applyTextEdits, insertIntoContainer, parseJson5, removeFromContainer } from '../json5.js'

const PLUGIN_ID = 'agent-monitor'
const PLUGIN_REL_PATH = 'src/adapters/openclaw-plugin'
const MARKER_ENTRY = 'agent-monitor:openclaw'
const MARKER_FILE = 'agent-monitor:openclaw-file'

const INVALID = {
  status: 'invalid_config',
  reason: '无法安全解析 OpenClaw 配置，请检查 openclaw.json 是否为有效的 JSON5 对象。',
}
const CONFLICT = {
  status: 'conflict',
  reason: '检测到 openclaw.json 中已有手动配置的 agent-monitor 插件或受管条目被修改，请检查 plugins.load.paths。',
}
const SYMLINK_ERROR = 'OpenClaw 配置文件为符号链接，已安全跳过，请手动配置。'
const OBSERVER_SYMLINK_ERROR = 'OpenClaw 本机 Gateway 订阅配置或目录为符号链接，已安全跳过。'
const OBSERVER_INVALID_ERROR = '无法安全解析 OpenClaw 本机 Gateway 订阅配置，请检查 ~/.agent-monitor/openclaw/gateway-observer.json。'
const OBSERVER_CONFLICT_ERROR = '检测到 ~/.agent-monitor/openclaw/gateway-observer.json 为非受管文件，已安全跳过。'

async function readConfigSafe(filePath) {
  const result = await readNoSymlinkFile(filePath)
  if (!result.exists || result.ok) return result
  if (result.kind === 'symlink') {
    return { exists: true, ok: false, error: SYMLINK_ERROR }
  }
  return { exists: true, ok: false, error: '无法读取 OpenClaw 配置文件，请检查文件类型与权限。' }
}

function commentBody(comment) {
  return comment.type === 'line'
    ? comment.text.slice(2).trim()
    : comment.text.slice(2, -2).trim()
}

function classifyMarker(comment) {
  const body = commentBody(comment)
  if (body === MARKER_FILE) return 'file'
  if (body === MARKER_ENTRY) return 'entry'
  if (body.startsWith(MARKER_ENTRY)) return 'tampered'
  return null
}

function normalizePluginPath(value) {
  if (typeof value !== 'string') return ''
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}

function isManagedPluginPath(value) {
  const normalized = normalizePluginPath(value)
  return isAbsolute(normalized) && normalized.endsWith('/' + PLUGIN_REL_PATH)
}

function findUniqueProperty(objectNode, key) {
  const matches = objectNode.properties
    .map((prop, index) => ({ prop, index }))
    .filter(({ prop }) => prop.key === key)
  if (matches.length > 1) return { duplicate: true, prop: null, index: -1 }
  return { duplicate: false, prop: matches[0]?.prop ?? null, index: matches[0]?.index ?? -1 }
}

function isAttachedMarker(source, item, marker) {
  if (marker.start < item.end) return false
  const gap = source.slice(item.end, marker.start)
  return /^[ \t]*(?:,[ \t]*)?$/.test(gap)
}

function collectAllowDenyGuidance(pluginsObj) {
  if (!pluginsObj || pluginsObj.type !== 'object') return undefined
  const notes = []

  const deny = findUniqueProperty(pluginsObj, 'deny')
  if (deny.prop?.value.type === 'array') {
    const denied = deny.prop.value.elements.some(
      el => el.value.type === 'string' && el.value.value === PLUGIN_ID,
    )
    if (denied) {
      notes.push('检测到 openclaw.json 的 plugins.deny 禁用了 "agent-monitor"，请手动移除后再重启 OpenClaw。')
    }
  }

  const allow = findUniqueProperty(pluginsObj, 'allow')
  if (allow.prop?.value.type === 'array' && allow.prop.value.elements.length > 0) {
    const allowed = allow.prop.value.elements.some(
      el => el.value.type === 'string' && el.value.value === PLUGIN_ID,
    )
    if (!allowed) {
      notes.push('检测到 openclaw.json 配置了 plugins.allow 白名单，如需生效请将 "agent-monitor" 加入 plugins.allow。')
    }
  }

  return notes.length > 0 ? notes.join('\n') : undefined
}

function hasCommentsInside(comments, start, end, ignoreComment) {
  return comments.some(c => c !== ignoreComment && c.start >= start && c.end <= end)
}

function removeStandaloneComment(source, comment) {
  let start = comment.start
  while (start > 0 && (source[start - 1] === ' ' || source[start - 1] === '\t')) start--
  return { start, end: comment.end, text: '' }
}

function removePathAndOuterMarker(sourceText, pathsArray, managedIndex) {
  const withoutPath = removeFromContainer(sourceText, pathsArray, managedIndex, null)
  const reparsed = parseJson5(withoutPath)
  const remainingMarker = reparsed.ok ? reparsed.comments.find(c => classifyMarker(c) !== null) : null
  return remainingMarker
    ? applyTextEdits(withoutPath, [removeStandaloneComment(withoutPath, remainingMarker)])
    : withoutPath
}

function buildFreshConfig(desiredPath) {
  return [
    '{',
    '  "plugins": {',
    '    "load": {',
    '      "paths": [',
    `        ${JSON.stringify(desiredPath)} // ${MARKER_FILE}`,
    '      ]',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n')
}

function editOpenClawConfig(sourceText, desiredPath, exists) {
  if (!exists) {
    const setup = buildFreshConfig(desiredPath)
    return { status: 'not_installed', setup }
  }

  const parsed = parseJson5(sourceText)
  if (!parsed.ok || parsed.value.type !== 'object') return INVALID

  const root = parsed.value
  const pluginsLookup = findUniqueProperty(root, 'plugins')
  if (pluginsLookup.duplicate) return CONFLICT
  const pluginsProp = pluginsLookup.prop
  if (pluginsProp && pluginsProp.value.type !== 'object') return INVALID

  const loadLookup = pluginsProp ? findUniqueProperty(pluginsProp.value, 'load') : { duplicate: false, prop: null, index: -1 }
  if (loadLookup.duplicate) return CONFLICT
  const loadProp = loadLookup.prop
  if (loadProp && loadProp.value.type !== 'object') return INVALID

  const pathsLookup = loadProp ? findUniqueProperty(loadProp.value, 'paths') : { duplicate: false, prop: null, index: -1 }
  if (pathsLookup.duplicate) return CONFLICT
  const pathsProp = pathsLookup.prop
  if (pathsProp) {
    if (pathsProp.value.type !== 'array') return INVALID
    if (!pathsProp.value.elements.every(el => el.value.type === 'string')) return INVALID
  }

  const manualGuidance = collectAllowDenyGuidance(pluginsProp?.value)
  const pathsArray = pathsProp?.value ?? null

  const markers = parsed.comments
    .map(comment => ({ comment, kind: classifyMarker(comment) }))
    .filter(item => item.kind !== null)

  if (markers.some(m => m.kind === 'tampered')) return CONFLICT
  if (markers.length > 1) return CONFLICT

  const matchingPaths = pathsArray
    ? pathsArray.elements
      .map((el, index) => ({ el, index }))
      .filter(({ el }) => el.value.value === desiredPath || isManagedPluginPath(el.value.value))
    : []

  // No marker present: either untouched not_installed or an unmanaged conflicting plugin path.
  if (markers.length === 0) {
    if (matchingPaths.length > 0) return CONFLICT

    let setup
    const quotedDesired = JSON.stringify(desiredPath)
    if (pathsArray) {
      setup = insertIntoContainer(sourceText, pathsArray, quotedDesired, MARKER_ENTRY)
    } else if (loadProp) {
      setup = insertIntoContainer(sourceText, loadProp.value, `"paths": [${quotedDesired}]`, MARKER_ENTRY)
    } else if (pluginsProp) {
      setup = insertIntoContainer(sourceText, pluginsProp.value, `"load": { "paths": [${quotedDesired}] }`, MARKER_ENTRY)
    } else {
      setup = insertIntoContainer(sourceText, root, `"plugins": { "load": { "paths": [${quotedDesired}] } }`, MARKER_ENTRY)
    }

    if (!parseJson5(setup).ok) return INVALID
    return { status: 'not_installed', setup, manualGuidance }
  }

  // Exactly 1 managed marker present: verify ownership and structural integrity.
  const { comment: marker, kind: markerKind } = markers[0]
  const isCreatedFile = markerKind === 'file'

  let scope = null
  let managedIndex = -1

  if (pathsArray) {
    for (let i = 0; i < pathsArray.elements.length; i++) {
      if (isAttachedMarker(sourceText, pathsArray.elements[i], marker)) {
        scope = 'element'
        managedIndex = i
        break
      }
    }
  }
  if (!scope && pathsProp && isAttachedMarker(sourceText, pathsProp, marker)) scope = 'paths'
  if (!scope && loadProp && isAttachedMarker(sourceText, loadProp, marker)) scope = 'load'
  if (!scope && pluginsProp && isAttachedMarker(sourceText, pluginsProp, marker)) scope = 'plugins'

  if (!scope) return CONFLICT

  if (scope === 'element') {
    const el = pathsArray.elements[managedIndex]
    if (!isManagedPluginPath(el.value.value) || matchingPaths.length !== 1) return CONFLICT
  } else {
    if (matchingPaths.length !== 1 || !isManagedPluginPath(matchingPaths[0].el.value.value)) return CONFLICT
    managedIndex = matchingPaths[0].index
  }

  const managedEl = pathsArray.elements[managedIndex]
  const currentPath = managedEl.value.value
  const status = currentPath === desiredPath ? 'installed' : 'outdated'

  // Surgical path relocation: replace ONLY the quoted path string literal.
  const setup = sourceText.slice(0, managedEl.value.start) +
    JSON.stringify(desiredPath) +
    sourceText.slice(managedEl.value.end)
  if (!parseJson5(setup).ok) return CONFLICT

  // Precision uninstall
  const pathsOnlyOurs = pathsArray.elements.length === 1 &&
    !hasCommentsInside(parsed.comments, pathsProp.start, pathsProp.end, marker)
  const loadOnlyOurs = pathsOnlyOurs &&
    loadProp.value.properties.length === 1 &&
    !hasCommentsInside(parsed.comments, loadProp.start, loadProp.end, marker)
  const pluginsOnlyOurs = loadOnlyOurs &&
    pluginsProp.value.properties.length === 1 &&
    !hasCommentsInside(parsed.comments, pluginsProp.start, pluginsProp.end, marker)
  const rootOnlyOurs = pluginsOnlyOurs &&
    root.properties.length === 1 &&
    parsed.comments.length === 1

  let uninstall
  if (isCreatedFile && rootOnlyOurs) {
    uninstall = null
  } else if (isCreatedFile && pluginsOnlyOurs) {
    uninstall = removeFromContainer(sourceText, root, pluginsLookup.index, null)
  } else if (scope === 'plugins') {
    uninstall = pluginsOnlyOurs
      ? removeFromContainer(sourceText, root, pluginsLookup.index, marker)
      : removePathAndOuterMarker(sourceText, pathsArray, managedIndex)
  } else if (scope === 'load') {
    uninstall = loadOnlyOurs
      ? removeFromContainer(sourceText, pluginsProp.value, loadLookup.index, marker)
      : removePathAndOuterMarker(sourceText, pathsArray, managedIndex)
  } else if (scope === 'paths') {
    uninstall = pathsOnlyOurs
      ? removeFromContainer(sourceText, loadProp.value, pathsLookup.index, marker)
      : removePathAndOuterMarker(sourceText, pathsArray, managedIndex)
  } else {
    uninstall = removeFromContainer(sourceText, pathsArray, managedIndex, marker)
  }

  if (uninstall !== null && !parseJson5(uninstall).ok) return CONFLICT

  return {
    status,
    setup,
    uninstall,
    manualGuidance,
  }
}

async function inspectGatewayObserverFile(target, homeDir) {
  const base = { path: target.path, role: target.role, exists: false, hasManagedConfig: false }
  const dirCheck = await checkNoSymlinkDir(dirname(target.path))
  if (!dirCheck.ok) {
    return {
      ...base,
      exists: true,
      status: 'invalid_config',
      reason: dirCheck.kind === 'symlink' ? OBSERVER_SYMLINK_ERROR : OBSERVER_INVALID_ERROR,
    }
  }

  const read = await readNoSymlinkFile(target.path)
  if (!read.exists) {
    return {
      ...base,
      exists: false,
      status: 'not_installed',
      hasManagedConfig: false,
      data: {
        setup: buildGatewayObserverPlanPlaceholder(),
        uninstall: null,
        original: undefined,
        originalMode: undefined,
      },
    }
  }

  if (!read.ok) {
    return {
      ...base,
      exists: true,
      status: 'invalid_config',
      reason: read.kind === 'symlink' ? OBSERVER_SYMLINK_ERROR : OBSERVER_INVALID_ERROR,
    }
  }

  const parsed = parseGatewayObserverContent(read.content)
  if (parsed.kind === 'invalid') {
    return {
      ...base,
      exists: true,
      status: 'invalid_config',
      reason: OBSERVER_INVALID_ERROR,
    }
  }
  if (parsed.kind === 'conflict') {
    return {
      ...base,
      exists: true,
      status: 'conflict',
      reason: OBSERVER_CONFLICT_ERROR,
    }
  }

  const gatewayStatus = await readGatewayStatus(homeDir)
  const pairingGuidance = formatPairingRequiredGuidance(gatewayStatus)

  return {
    ...base,
    exists: true,
    status: parsed.kind,
    hasManagedConfig: true,
    ...(pairingGuidance ? { manualGuidance: pairingGuidance } : {}),
    data: {
      setup: parsed.desiredContent,
      uninstall: null,
      original: read.content,
      originalMode: read.mode,
    },
  }
}

function combineStatuses(files) {
  if (files.some(f => f.status === 'invalid_config')) return 'invalid_config'
  if (files.some(f => f.status === 'conflict')) return 'conflict'
  if (files.every(f => f.status === 'installed')) return 'installed'
  if (files.every(f => f.status === 'not_installed')) return 'not_installed'
  if (files.some(f => f.status === 'not_installed')) return 'partial'
  return 'outdated'
}

export function createOpenClawHarness(meta) {
  function planTargetFile(source, operation) {
    const { data, ...file } = source
    const content = data?.[operation]
    const skip = file.status === 'conflict' || file.status === 'invalid_config'
    const noop = operation === 'setup' ? file.status === 'installed' : !file.hasManagedConfig
    const isObserver = file.role === 'gateway-observer'

    const target = {
      role: file.role,
      path: file.path,
      exists: file.exists,
      status: file.status,
      ...(file.reason !== undefined ? { reason: file.reason } : {}),
      ...(file.manualGuidance !== undefined ? { manualGuidance: file.manualGuidance } : {}),
    }

    if (skip) {
      target.action = 'skip'
    } else if (noop) {
      target.action = 'noop'
    } else {
      target.action = content === null ? 'delete' : file.exists ? 'update' : 'create'
      target.mode = 0o600
      if (isObserver) {
        target.dirMode = 0o700
        // Never copy the Ed25519 private key in gateway-observer.json into backups.
        target.skipBackup = true
      }
      target.originalMode = data.originalMode
      target.summary = isObserver
        ? (operation === 'setup'
          ? `启用 ${meta.shortLabel} 本机 Gateway WS 只读订阅并生成客户端身份`
          : `关闭并清理 ${meta.shortLabel} 本机 Gateway WS 订阅状态与客户端身份`)
        : (operation === 'setup'
          ? `在 openclaw.json 中注册 ${meta.shortLabel} 本地只读插件`
          : `从 openclaw.json 中移除 ${meta.shortLabel} 本地只读插件`)
      target.redactContent = true
      target.content = content
      target.original = data.original
    }

    return target
  }

  return {
    id: meta.id,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: true,
    allowPartialInvalidUninstall: true,

    resolvePaths(context) {
      const { configDirs, configPath } = resolveOpenClawConfigPaths(context)
      const { observerPath } = resolveGatewayObserverPaths(context)
      return {
        configDirs,
        targetFiles: [
          { role: 'config', path: configPath },
          { role: 'gateway-observer', path: observerPath },
        ],
      }
    },

    async inspect(targetFiles, context) {
      const [configTarget, observerTarget] = targetFiles
      const [read, observerFile] = await Promise.all([
        readConfigSafe(configTarget.path),
        inspectGatewayObserverFile(observerTarget, context.homeDir),
      ])

      const base = { path: configTarget.path, role: configTarget.role, exists: read.exists, hasManagedConfig: false }
      let configFile
      if (read.exists && !read.ok) {
        configFile = { ...base, status: 'invalid_config', reason: read.error }
      } else {
        const desiredPluginPath = join(context.repoDir, PLUGIN_REL_PATH)
        const change = editOpenClawConfig(read.content ?? '', desiredPluginPath, read.exists)
        configFile = {
          ...base,
          status: change.status,
          ...(change.reason !== undefined ? { reason: change.reason } : {}),
          ...(change.manualGuidance !== undefined ? { manualGuidance: change.manualGuidance } : {}),
          hasManagedConfig: change.status === 'installed' || change.status === 'outdated',
          data: { ...change, original: read.content, originalMode: read.mode },
        }
      }

      const files = [configFile, observerFile]
      return { status: combineStatuses(files), files }
    },

    planSetup(inspected) {
      if (inspected.status === 'conflict') {
        const fallbackReason = inspected.files.find(f => f.reason)?.reason ?? CONFLICT.reason
        return {
          status: 'conflict',
          files: inspected.files.map(file => ({
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'skip',
            status: 'conflict',
            reason: file.reason ?? fallbackReason,
            ...(file.manualGuidance !== undefined ? { manualGuidance: file.manualGuidance } : {}),
          })),
        }
      }
      const files = inspected.files.map(file => planTargetFile(file, 'setup'))
      return {
        status: files.every(f => f.action === 'noop') ? 'noop' : 'planned',
        files,
      }
    },

    planUninstall(inspected) {
      // Plan each file independently on uninstall so a corrupted/conflicted openclaw.json
      // is safely skipped while healthy managed gateway-observer.json is still deleted cleanly.
      const files = inspected.files.map(file => planTargetFile(file, 'uninstall'))
      if (files.some(f => f.action === 'update' || f.action === 'delete')) {
        return { status: 'planned', files }
      }
      if (files.some(f => f.status === 'invalid_config')) {
        return { status: 'invalid_config', files }
      }
      if (files.some(f => f.status === 'conflict')) {
        return { status: 'conflict', files }
      }
      return { status: 'noop', files }
    },

    async materializeContent(file) {
      if (file.role === 'gateway-observer' && file.action === 'create') {
        return buildGatewayObserverDocument(generateDeviceIdentity())
      }
      return file.content
    },

    async verify(file) {
      if (file.role === 'gateway-observer') {
        const dirCheck = await checkNoSymlinkDir(dirname(file.path))
        if (!dirCheck.ok) {
          throw new Error(`${meta.shortLabel} 配置已变化，请重新预览。`)
        }
        const current = await readNoSymlinkFile(file.path)
        if (
          !Object.hasOwn(file, 'original') ||
          current.exists !== file.exists ||
          (current.exists && (!current.ok || current.content !== file.original || current.mode !== file.originalMode))
        ) {
          throw new Error(`${meta.shortLabel} 配置已变化，请重新预览。`)
        }
        return
      }

      const current = await readConfigSafe(file.path)
      if (
        !Object.hasOwn(file, 'original') ||
        current.exists !== file.exists ||
        (current.exists && (!current.ok || current.content !== file.original || current.mode !== file.originalMode))
      ) {
        throw new Error(`${meta.shortLabel} 配置已变化，请重新预览。`)
      }
    },

    async afterDelete(deletedFiles) {
      for (const file of deletedFiles) {
        if (file.role !== 'gateway-observer') continue
        const observerDir = dirname(file.path)
        const dirCheck = await checkNoSymlinkDir(observerDir)
        if (!dirCheck.exists || !dirCheck.ok) continue
        const statusPath = join(observerDir, 'gateway-status.json')
        try {
          const statusInfo = await lstat(statusPath)
          if (!statusInfo.isSymbolicLink() && statusInfo.isFile()) {
            await unlink(statusPath)
          }
        } catch {
          // Ignore absent or already-removed diagnostic status file.
        }
        await safeRemoveEmptyDir(observerDir)
      }
    },

    formatPostSetupGuidance() {
      return [`- ${meta.shortLabel}  ${meta.setupHint}`]
    },
  }
}
