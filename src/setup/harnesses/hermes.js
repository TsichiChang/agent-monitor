import { readdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { expandHome, lstatSafe, readNoSymlinkFile, safeRemoveEmptyDir } from '../fs.js'

const PLUGIN_NAME = 'agent-monitor'
const PLUGIN_VERSION = '1.0.0'
const ADAPTER_MODULE_PATH = 'src/adapters/hermes.py'
const MANIFEST_MARKER = '# agent-monitor:hermes-manifest'
const PLUGIN_MARKER = '# agent-monitor:hermes-plugin'

const MANAGED_FILENAMES = new Set(['plugin.yaml', '__init__.py'])
const CACHE_FILENAMES = new Set(['__pycache__', '.DS_Store'])

const HERMES_HOOKS = [
  'on_session_start',
  'on_session_open',
  'pre_llm_call',
  'post_llm_call',
  'pre_tool_call',
  'on_tool_start',
  'post_tool_call',
  'on_session_end',
  'on_session_finalize',
  'on_session_reset',
  'agent_loop_stopped',
  'subagent_start',
  'subagent_stop',
]

function buildManifestContent(version = PLUGIN_VERSION) {
  const hooksLines = HERMES_HOOKS.map(name => `  - ${name}`).join('\n')
  return [
    MANIFEST_MARKER,
    `name: ${PLUGIN_NAME}`,
    `version: ${JSON.stringify(version)}`,
    'description: Read-only local interactive CLI/TUI observability plugin for agent-monitor',
    'provides_hooks:',
    hooksLines,
    '',
  ].join('\n')
}

function buildPluginShimContent(adapterPath, version = PLUGIN_VERSION) {
  return [
    PLUGIN_MARKER,
    '"""Managed read-only agent-monitor plugin shim for Hermes."""',
    'import importlib.util',
    'import os',
    '',
    `PLUGIN_VERSION = ${JSON.stringify(version)}`,
    `ADAPTER_PATH = ${JSON.stringify(adapterPath)}`,
    '',
    '',
    'def register(ctx):',
    '    try:',
    '        if not os.path.isfile(ADAPTER_PATH):',
    '            return None',
    '        spec = importlib.util.spec_from_file_location("_agent_monitor_hermes_adapter", ADAPTER_PATH)',
    '        if spec is None or spec.loader is None:',
    '            return None',
    '        module = importlib.util.module_from_spec(spec)',
    '        spec.loader.exec_module(module)',
    '        register_fn = getattr(module, "register", None)',
    '        if callable(register_fn):',
    '            register_fn(ctx)',
    '    except Exception:',
    '        return None',
    '    return None',
    '',
  ].join('\n')
}

function parseManagedManifest(content) {
  if (typeof content !== 'string') return null
  const normalized = content.replaceAll('\r\n', '\n')
  if (!normalized.startsWith(`${MANIFEST_MARKER}\n`)) return null
  const versionMatch = /^version:\s*("[^"\n]+")$/m.exec(normalized)
  if (!versionMatch) return null
  let version
  try {
    version = JSON.parse(versionMatch[1])
  } catch {
    return null
  }
  if (typeof version !== 'string' || !version.trim()) return null
  if (!/^name:\s*agent-monitor$/m.test(normalized)) return null
  if (!/^provides_hooks:$/m.test(normalized)) return null
  const lines = normalized.split('\n')
  const allowedLine = line =>
    line === '' ||
    line === MANIFEST_MARKER ||
    line === `name: ${PLUGIN_NAME}` ||
    /^version:\s*"[^"\n]+"$/.test(line) ||
    /^description:\s*[^\n]+$/.test(line) ||
    line === 'provides_hooks:' ||
    /^  - [a-z][a-z0-9_]*$/.test(line)
  if (!lines.every(allowedLine)) return null
  return { version }
}

function parseManagedPluginShim(content) {
  if (typeof content !== 'string') return null
  const normalized = content.replaceAll('\r\n', '\n')
  if (!normalized.startsWith(`${PLUGIN_MARKER}\n`)) return null
  const versionMatch = /^PLUGIN_VERSION = ("(?:\\.|[^"\\])*")$/m.exec(normalized)
  const pathMatch = /^ADAPTER_PATH = ("(?:\\.|[^"\\])*")$/m.exec(normalized)
  if (!versionMatch || !pathMatch) return null

  let version
  let adapterPath
  try {
    version = JSON.parse(versionMatch[1])
    adapterPath = JSON.parse(pathMatch[1])
  } catch {
    return null
  }
  if (typeof version !== 'string' || !version.trim()) return null
  if (typeof adapterPath !== 'string' || !isAbsolute(adapterPath)) return null

  const normalizedPosix = posix.normalize(adapterPath.replaceAll('\\', '/'))
  if (normalizedPosix !== ADAPTER_MODULE_PATH && !normalizedPosix.endsWith(`/${ADAPTER_MODULE_PATH}`)) {
    return null
  }

  if (normalized !== buildPluginShimContent(adapterPath, version)) {
    return null
  }
  return { version, adapterPath }
}

async function readRegularNoSymlink(filePath) {
  const result = await readNoSymlinkFile(filePath)
  if (!result.exists || result.ok) return result
  if (result.kind === 'symlink') {
    return { ...result, error: `检测到符号链接 ${filePath}，已跳过以避免写入未知目标。` }
  }
  if (result.kind === 'non_file') {
    return { ...result, error: `路径 ${filePath} 不是常规文件，已跳过。` }
  }
  return { ...result, error: `无法读取 ${filePath}: ${result.error ?? 'unknown error'}` }
}

async function inspectPluginDirectoryGuard(pluginDir) {
  const pluginsDir = dirname(pluginDir)
  const parentCheck = await lstatSafe(pluginsDir)
  if (parentCheck.exists) {
    if (parentCheck.error) return { status: 'invalid_config', reason: `无法检查 Hermes 插件根目录：${parentCheck.error}` }
    if (parentCheck.info.isSymbolicLink()) {
      return { status: 'conflict', reason: `Hermes 插件根目录 ${pluginsDir} 为符号链接，已跳过。` }
    }
    if (!parentCheck.info.isDirectory()) {
      return { status: 'conflict', reason: `Hermes 插件根目录 ${pluginsDir} 不是目录，已跳过。` }
    }
  }

  const dirCheck = await lstatSafe(pluginDir)
  if (!dirCheck.exists) return { status: 'absent', entries: [] }
  if (dirCheck.error) return { status: 'invalid_config', reason: `无法检查 Hermes 插件目录：${dirCheck.error}` }
  if (dirCheck.info.isSymbolicLink()) {
    return { status: 'conflict', reason: `Hermes 插件目录 ${pluginDir} 为符号链接，已跳过。` }
  }
  if (!dirCheck.info.isDirectory()) {
    return { status: 'conflict', reason: `Hermes 插件路径 ${pluginDir} 已存在且不是目录，已跳过。` }
  }

  let entries
  try {
    entries = await readdir(pluginDir)
  } catch (error) {
    return { status: 'invalid_config', reason: `无法读取 Hermes 插件目录 ${pluginDir}: ${error.message}` }
  }

  for (const name of entries) {
    if (MANAGED_FILENAMES.has(name)) continue
    if (name === '__pycache__') {
      const cacheCheck = await lstatSafe(join(pluginDir, name))
      if (cacheCheck.exists && (cacheCheck.error || cacheCheck.info.isSymbolicLink() || !cacheCheck.info.isDirectory())) {
        return { status: 'conflict', reason: `Hermes 插件目录包含非受管 ${name} 符号链接或文件，已跳过。` }
      }
      continue
    }
    if (name === '.DS_Store') {
      const dsCheck = await lstatSafe(join(pluginDir, name))
      if (dsCheck.exists && (dsCheck.error || dsCheck.info.isSymbolicLink() || !dsCheck.info.isFile())) {
        return { status: 'conflict', reason: `Hermes 插件目录包含非受管 ${name} 符号链接或目录，已跳过。` }
      }
      continue
    }
    if (CACHE_FILENAMES.has(name)) continue
    return {
      status: 'conflict',
      reason: `Hermes 插件目录 ${pluginDir} 包含非受管文件 "${name}"，已跳过以避免覆盖用户插件。`,
    }
  }

  return { status: 'dir_ok', entries }
}

async function cleanupPycacheIfSafe(pluginDir) {
  const pycacheDir = join(pluginDir, '__pycache__')
  const checked = await lstatSafe(pycacheDir)
  if (!checked.exists || checked.error || checked.info.isSymbolicLink() || !checked.info.isDirectory()) return
  let entries
  try {
    entries = await readdir(pycacheDir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!name.endsWith('.pyc') && !name.endsWith('.pyo')) return
    const filePath = join(pycacheDir, name)
    const fileCheck = await lstatSafe(filePath)
    if (!fileCheck.exists || fileCheck.error || fileCheck.info.isSymbolicLink() || !fileCheck.info.isFile()) return
  }
  for (const name of entries) {
    await unlink(join(pycacheDir, name)).catch(() => {})
  }
  await safeRemoveEmptyDir(pycacheDir)
}

async function cleanupDsStoreIfSafe(pluginDir) {
  const dsStorePath = join(pluginDir, '.DS_Store')
  const checked = await lstatSafe(dsStorePath)
  if (!checked.exists || checked.error || checked.info.isSymbolicLink() || !checked.info.isFile()) return
  await unlink(dsStorePath).catch(() => {})
}

function resolveHermesHome({ homeDir, env }) {
  const raw = env?.HERMES_HOME?.trim() ? env.HERMES_HOME.trim() : join(homeDir, '.hermes')
  return resolve(expandHome(raw, homeDir))
}

export function createHermesHarness(meta) {
  return {
    id: meta.id,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: false,
    replanAfterRepoFix: false,

    resolvePaths(context) {
      const hermesHome = resolveHermesHome(context)
      const pluginDir = join(hermesHome, 'plugins', PLUGIN_NAME)
      return {
        configDirs: [hermesHome],
        targetFiles: [
          { role: 'manifest', path: join(pluginDir, 'plugin.yaml') },
          { role: 'plugin', path: join(pluginDir, '__init__.py') },
        ],
      }
    },

    async inspect(targetFiles, context) {
      const [manifestTarget, pluginTarget] = targetFiles
      const pluginDir = dirname(manifestTarget.path)
      const adapterPath = join(resolve(context.repoDir), ADAPTER_MODULE_PATH)
      const desiredManifest = buildManifestContent(PLUGIN_VERSION)
      const desiredPlugin = buildPluginShimContent(adapterPath, PLUGIN_VERSION)

      const dirGuard = await inspectPluginDirectoryGuard(pluginDir)
      if (dirGuard.status === 'conflict' || dirGuard.status === 'invalid_config') {
        const files = targetFiles.map(target => ({
          role: target.role,
          path: target.path,
          exists: true,
          status: dirGuard.status,
          hasManagedConfig: false,
          reason: dirGuard.reason,
        }))
        return { status: dirGuard.status, files }
      }

      const [manifestRead, pluginRead] = await Promise.all([
        readRegularNoSymlink(manifestTarget.path),
        readRegularNoSymlink(pluginTarget.path),
      ])

      function classifyFile(target, readResult, desired, parser) {
        if (!readResult.exists) {
          return {
            role: target.role,
            path: target.path,
            exists: false,
            status: 'not_installed',
            hasManagedConfig: false,
            data: { desired, original: undefined, mode: undefined },
          }
        }
        if (!readResult.ok) {
          const isConflict = readResult.kind === 'symlink' || readResult.kind === 'non_file'
          return {
            role: target.role,
            path: target.path,
            exists: true,
            status: isConflict ? 'conflict' : 'invalid_config',
            hasManagedConfig: false,
            reason: readResult.error,
          }
        }
        if (!parser(readResult.content)) {
          return {
            role: target.role,
            path: target.path,
            exists: true,
            status: 'conflict',
            hasManagedConfig: false,
            reason: `已有非 agent-monitor 托管的 Hermes 插件文件 ${target.path}，已跳过。`,
            mode: readResult.mode,
          }
        }
        return {
          role: target.role,
          path: target.path,
          exists: true,
          status: readResult.content === desired ? 'installed' : 'outdated',
          hasManagedConfig: true,
          mode: readResult.mode,
          data: { desired, original: readResult.content, mode: readResult.mode },
        }
      }

      const manifestFile = classifyFile(manifestTarget, manifestRead, desiredManifest, parseManagedManifest)
      const pluginFile = classifyFile(pluginTarget, pluginRead, desiredPlugin, parseManagedPluginShim)
      const files = [manifestFile, pluginFile]

      // An existing pre-created empty directory with zero managed files is treated as a non-managed directory conflict.
      if (dirGuard.status === 'dir_ok' && !files.some(f => f.hasManagedConfig) && !files.some(f => f.status === 'conflict' || f.status === 'invalid_config')) {
        const reason = `已存在同名非受管目录 ${pluginDir}，已跳过以避免覆盖。`
        return {
          status: 'conflict',
          files: files.map(f => ({
            ...f,
            status: 'conflict',
            reason,
          })),
        }
      }

      let status
      if (files.some(f => f.status === 'invalid_config')) status = 'invalid_config'
      else if (files.some(f => f.status === 'conflict')) status = 'conflict'
      else if (files.every(f => f.status === 'installed')) status = 'installed'
      else if (files.every(f => f.status === 'not_installed')) status = 'not_installed'
      else if (files.some(f => f.status === 'not_installed')) status = 'partial'
      else status = 'outdated'

      return { status, files }
    },

    planSetup(inspected) {
      if (inspected.status === 'conflict') {
        const fallbackReason = inspected.files.find(f => f.reason)?.reason ?? '检测到 Hermes 插件目录冲突，已跳过。'
        return {
          status: 'conflict',
          files: inspected.files.map(file => ({
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'skip',
            status: 'conflict',
            reason: file.reason ?? fallbackReason,
          })),
        }
      }

      const plannedFiles = inspected.files.map(file => {
        if (file.status === 'installed') {
          return {
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'noop',
            status: 'installed',
            reason: 'Already up to date',
          }
        }
        return {
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: file.exists ? 'update' : 'create',
          status: file.status,
          mode: file.data?.mode ?? 0o644,
          content: file.data.desired,
          original: file.data.original,
          summary: `${file.exists ? '更新' : '创建'} Hermes 只读插件 ${file.role === 'manifest' ? 'plugin.yaml' : '__init__.py'}`,
        }
      })

      const hasWrite = plannedFiles.some(f => f.action === 'create' || f.action === 'update')
      return {
        status: hasWrite ? 'planned' : 'noop',
        files: plannedFiles,
      }
    },

    planUninstall(inspected) {
      if (inspected.status === 'conflict') {
        const fallbackReason = inspected.files.find(f => f.reason)?.reason ?? '检测到非受管 Hermes 插件目录冲突，已跳过卸载。'
        return {
          status: 'conflict',
          files: inspected.files.map(file => ({
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'skip',
            status: 'conflict',
            reason: file.reason ?? fallbackReason,
          })),
        }
      }

      const plannedFiles = inspected.files.map(file => {
        if (!file.exists || !file.hasManagedConfig) {
          return {
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'noop',
            status: file.status,
            reason: 'Not installed',
          }
        }
        return {
          role: file.role,
          path: file.path,
          exists: true,
          action: 'delete',
          status: file.status,
          mode: file.data?.mode,
          original: file.data?.original,
          summary: `移除托管 Hermes 只读插件 ${file.role === 'manifest' ? 'plugin.yaml' : '__init__.py'}`,
        }
      })

      const hasDelete = plannedFiles.some(f => f.action === 'delete')
      return {
        status: hasDelete ? 'planned' : 'noop',
        files: plannedFiles,
      }
    },

    async verify(file) {
      const pluginDir = dirname(file.path)
      const dirGuard = await inspectPluginDirectoryGuard(pluginDir)
      if (dirGuard.status === 'conflict' || dirGuard.status === 'invalid_config') {
        throw new Error('Hermes 插件目录已变化，请重新预览。')
      }
      const current = await readRegularNoSymlink(file.path)
      if (!Object.hasOwn(file, 'original') || current.exists !== file.exists ||
        (current.exists && (!current.ok || current.content !== file.original || (file.mode !== undefined && current.mode !== file.mode)))) {
        throw new Error('Hermes 插件配置已变化，请重新预览。')
      }
    },

    async afterDelete(deletedFiles) {
      const dirs = new Set(deletedFiles.map(file => dirname(file.path)))
      for (const pluginDir of dirs) {
        await cleanupPycacheIfSafe(pluginDir)
        await cleanupDsStoreIfSafe(pluginDir)
        await safeRemoveEmptyDir(pluginDir)
      }
    },

    formatPostSetupGuidance() {
      return [`- ${meta.shortLabel}  ${meta.setupHint}`]
    },
  }
}
