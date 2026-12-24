import { join } from 'node:path'
import { buildCommand, isManagedCommand } from '../commands.js'
import { isPlainObject, readJsonObjectFile, serializeJson } from '../fs.js'

const AGY_DIRECT_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]

const AGY_TOOL_EVENTS = [
  'PreToolUse',
  'PostToolUse',
]

const AGY_HOOK_GROUP_KEY = 'agent-monitor'

function desiredHookGroup(hookCmd) {
  return {
    SessionStart: [{ command: hookCmd }],
    PreInvocation: [{ command: hookCmd }],
    PostInvocation: [{ command: hookCmd }],
    PreToolUse: [{ matcher: '*', hooks: [{ command: hookCmd }] }],
    PostToolUse: [{ matcher: '*', hooks: [{ command: hookCmd }] }],
    Stop: [{ command: hookCmd }],
  }
}

function isExactHookGroup(group, hookCmd) {
  if (!isPlainObject(group)) return false
  const expectedKeys = [...AGY_DIRECT_EVENTS, ...AGY_TOOL_EVENTS]
  if (Object.keys(group).length !== expectedKeys.length) return false

  for (const event of AGY_DIRECT_EVENTS) {
    const entries = group[event]
    if (!Array.isArray(entries) || entries.length !== 1) return false
    const entry = entries[0]
    if (!isPlainObject(entry) || Object.keys(entry).length !== 1 || entry.command !== hookCmd) {
      return false
    }
  }

  for (const event of AGY_TOOL_EVENTS) {
    const entries = group[event]
    if (!Array.isArray(entries) || entries.length !== 1) return false
    const entry = entries[0]
    if (!isPlainObject(entry) || Object.keys(entry).length !== 2 || entry.matcher !== '*') return false
    if (!Array.isArray(entry.hooks) || entry.hooks.length !== 1) return false
    const hook = entry.hooks[0]
    if (!isPlainObject(hook) || Object.keys(hook).length !== 1 || hook.command !== hookCmd) {
      return false
    }
  }

  return true
}

function desiredStatusLine(statusLineCmd) {
  return {
    type: 'command',
    command: statusLineCmd,
    stack_with_default: true,
  }
}

function isManagedStatusLine(value) {
  return (
    isPlainObject(value) &&
    value.type === 'command' &&
    isManagedCommand(value.command, 'statusline', 'agy')
  )
}

function isExactStatusLine(value, desired) {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 3 &&
    value.type === desired.type &&
    value.command === desired.command &&
    value.stack_with_default === desired.stack_with_default
  )
}

function buildStatusLineGuidance(statusLineCmd) {
  return [
    '检测到已有非 agent-monitor 的自定义 statusLine，已保留原配置并跳过写入。',
    `如需旁路接入，请让现有状态栏脚本将标准输入同时转发给：${statusLineCmd}`,
    '详见 docs/usage/agy.md。',
  ].join('\n')
}

function inspectHooksFile(filePath, readResult, hookCmd) {
  if (!readResult.exists) {
    return {
      role: 'hooks',
      path: filePath,
      exists: false,
      status: 'not_installed',
      hasManagedConfig: false,
    }
  }
  if (!readResult.ok) {
    return {
      role: 'hooks',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: readResult.error,
    }
  }
  if (!Object.hasOwn(readResult.data, AGY_HOOK_GROUP_KEY)) {
    return {
      role: 'hooks',
      path: filePath,
      exists: true,
      status: 'not_installed',
      hasManagedConfig: false,
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  const group = readResult.data[AGY_HOOK_GROUP_KEY]
  if (!isPlainObject(group)) {
    return {
      role: 'hooks',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: `Expected "${AGY_HOOK_GROUP_KEY}" to be a JSON object in ${filePath}`,
    }
  }

  return {
    role: 'hooks',
    path: filePath,
    exists: true,
    status: isExactHookGroup(group, hookCmd) ? 'installed' : 'outdated',
    hasManagedConfig: true,
    data: readResult.data,
    mode: readResult.mode,
  }
}

function inspectStatusLineFile(filePath, readResult, statusLineCmd) {
  if (!readResult.exists) {
    return {
      role: 'statusline',
      path: filePath,
      exists: false,
      status: 'not_installed',
      hasManagedConfig: false,
    }
  }
  if (!readResult.ok) {
    return {
      role: 'statusline',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: readResult.error,
    }
  }
  if (!Object.hasOwn(readResult.data, 'statusLine')) {
    return {
      role: 'statusline',
      path: filePath,
      exists: true,
      status: 'not_installed',
      hasManagedConfig: false,
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  const existing = readResult.data.statusLine
  if (!isManagedStatusLine(existing)) {
    return {
      role: 'statusline',
      path: filePath,
      exists: true,
      status: 'conflict',
      hasManagedConfig: false,
      reason: `Existing non-managed statusLine in ${filePath}`,
      manualGuidance: buildStatusLineGuidance(statusLineCmd),
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  const desired = desiredStatusLine(statusLineCmd)
  return {
    role: 'statusline',
    path: filePath,
    exists: true,
    status: isExactStatusLine(existing, desired) ? 'installed' : 'outdated',
    hasManagedConfig: true,
    data: readResult.data,
    mode: readResult.mode,
  }
}

function combineStatus(hooksFile, statusLineFile) {
  if (hooksFile.status === 'invalid_config' || statusLineFile.status === 'invalid_config') {
    return 'invalid_config'
  }
  if (statusLineFile.status === 'conflict') {
    return 'conflict'
  }
  if (hooksFile.status === 'installed' && statusLineFile.status === 'installed') {
    return 'installed'
  }
  if (hooksFile.status === 'not_installed' && statusLineFile.status === 'not_installed') {
    return 'not_installed'
  }
  if (hooksFile.status === 'not_installed' || statusLineFile.status === 'not_installed') {
    return 'partial'
  }
  return 'outdated'
}

export function createAgyHarness(meta) {
  const hookCommand = runtimeSpec => buildCommand({ ...runtimeSpec, subcommand: 'hook', harness: 'agy' })
  const statusLineCommand = runtimeSpec => buildCommand({ ...runtimeSpec, subcommand: 'statusline', harness: 'agy' })

  return {
    id: meta.id,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: false,
    replanAfterRepoFix: false,

    resolvePaths({ homeDir }) {
      const hooksDir = join(homeDir, '.gemini', 'config')
      const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
      return {
        configDirs: [hooksDir, cliDir],
        targetFiles: [
          { role: 'hooks', path: join(hooksDir, 'hooks.json') },
          { role: 'statusline', path: join(cliDir, 'settings.json') },
        ],
      }
    },

    async inspect(targetFiles, _context, runtimeSpec) {
      const [hooksTarget, statusLineTarget] = targetFiles
      const [hooksRead, statusLineRead] = await Promise.all([
        readJsonObjectFile(hooksTarget.path),
        readJsonObjectFile(statusLineTarget.path),
      ])
      const hooksFile = inspectHooksFile(hooksTarget.path, hooksRead, hookCommand(runtimeSpec))
      const statusLineFile = inspectStatusLineFile(statusLineTarget.path, statusLineRead, statusLineCommand(runtimeSpec))
      return {
        status: combineStatus(hooksFile, statusLineFile),
        files: [hooksFile, statusLineFile],
      }
    },

    planSetup(inspected, _context, runtimeSpec) {
      const [hooksFile, statusLineFile] = inspected.files
      const hookCmd = hookCommand(runtimeSpec)
      const statusLineCmd = statusLineCommand(runtimeSpec)
      const plannedFiles = []

      if (hooksFile.status === 'installed') {
        plannedFiles.push({
          role: hooksFile.role,
          path: hooksFile.path,
          exists: hooksFile.exists,
          action: 'noop',
          status: 'installed',
          reason: 'Already up to date',
        })
      } else {
        const nextHooks = structuredClone(hooksFile.data ?? {})
        nextHooks[AGY_HOOK_GROUP_KEY] = desiredHookGroup(hookCmd)
        plannedFiles.push({
          role: hooksFile.role,
          path: hooksFile.path,
          exists: hooksFile.exists,
          action: hooksFile.exists ? 'update' : 'create',
          status: hooksFile.status,
          mode: hooksFile.mode,
          content: serializeJson(nextHooks),
          summary: `${hooksFile.exists ? 'Update' : 'Create'} agy "${AGY_HOOK_GROUP_KEY}" hook group`,
        })
      }

      if (statusLineFile.status === 'conflict') {
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: 'skip',
          status: 'conflict',
          reason: statusLineFile.reason,
          manualGuidance: statusLineFile.manualGuidance,
        })
      } else if (statusLineFile.status === 'installed') {
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: 'noop',
          status: 'installed',
          reason: 'Already up to date',
        })
      } else {
        const nextSettings = structuredClone(statusLineFile.data ?? {})
        nextSettings.statusLine = desiredStatusLine(statusLineCmd)
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: statusLineFile.exists ? 'update' : 'create',
          status: statusLineFile.status,
          mode: statusLineFile.mode,
          content: serializeJson(nextSettings),
          summary: `${statusLineFile.exists ? 'Update' : 'Create'} agy statusLine`,
        })
      }

      const hasWrite = plannedFiles.some(f => f.action === 'create' || f.action === 'update')
      const hasConflict = plannedFiles.some(f => f.status === 'conflict')
      return {
        status: hasWrite ? (hasConflict ? 'partial' : 'planned') : (hasConflict ? 'conflict' : 'noop'),
        files: plannedFiles,
      }
    },

    planUninstall(inspected) {
      const [hooksFile, statusLineFile] = inspected.files
      const plannedFiles = []

      if (hooksFile.exists && hooksFile.hasManagedConfig) {
        const nextHooks = structuredClone(hooksFile.data)
        delete nextHooks[AGY_HOOK_GROUP_KEY]
        plannedFiles.push({
          role: hooksFile.role,
          path: hooksFile.path,
          exists: hooksFile.exists,
          action: 'update',
          status: hooksFile.status,
          mode: hooksFile.mode,
          content: serializeJson(nextHooks),
          summary: `Remove agy "${AGY_HOOK_GROUP_KEY}" hook group`,
        })
      } else {
        plannedFiles.push({
          role: hooksFile.role,
          path: hooksFile.path,
          exists: hooksFile.exists,
          action: 'noop',
          status: hooksFile.status,
          reason: 'Not installed',
        })
      }

      if (statusLineFile.status === 'conflict') {
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: 'skip',
          status: 'conflict',
          reason: statusLineFile.reason,
        })
      } else if (statusLineFile.exists && statusLineFile.hasManagedConfig) {
        const nextSettings = structuredClone(statusLineFile.data)
        delete nextSettings.statusLine
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: 'update',
          status: statusLineFile.status,
          mode: statusLineFile.mode,
          content: serializeJson(nextSettings),
          summary: 'Remove managed agy statusLine',
        })
      } else {
        plannedFiles.push({
          role: statusLineFile.role,
          path: statusLineFile.path,
          exists: statusLineFile.exists,
          action: 'noop',
          status: statusLineFile.status,
          reason: 'Not installed',
        })
      }

      const hasWrite = plannedFiles.some(f => f.action === 'update' || f.action === 'delete')
      const hasConflict = plannedFiles.some(f => f.status === 'conflict')
      return {
        status: hasWrite ? 'planned' : (hasConflict ? 'conflict' : 'noop'),
        files: plannedFiles,
      }
    },

    formatPostSetupGuidance(harnessPlan) {
      return [
        '- agy:',
        ...(harnessPlan.manualGuidance ?? []).flatMap(g => g.split('\n').map(line => `  * ${line}`)),
        '  * 若已有 ACP 宿主使用 `mirror agy`，注意同一会话只选一处报回合起止。',
      ]
    },
  }
}
