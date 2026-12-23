import {
  AGY_DIRECT_EVENTS,
  AGY_HOOK_GROUP_KEY,
  AGY_TOOL_EVENTS,
  CLAUDE_EVENTS,
  CODEX_EVENTS,
  HARNESSES,
  isDsh,
  SYNC_EVENTS,
} from './constants.js'
import {
  buildCommand,
  buildPiExtensionContent,
  isManagedCommand,
  parseManagedPiExtension,
} from './commands.js'
import { detectEnvironment, findExecutable, harnessPaths, resolveContext } from './detect.js'
import { inspectDshFile, planDsh, verifyDshFile } from './dsh.js'
import {
  atomicWriteFile,
  backupFile,
  isPlainObject,
  readJsonObjectFile,
  readTextFile,
  resolveBackupDir,
  safeDeleteFile,
} from './fs.js'

function serializeJson(data) {
  return `${JSON.stringify(data, null, 2)}\n`
}

async function resolveCommands(context, { runtime = 'node', sync = false } = {}) {
  if (runtime !== 'node' && runtime !== 'bun') {
    throw new Error(`Unsupported hook runtime "${runtime}". Expected "node" or "bun"`)
  }

  let bunPath = context.bunPath
  if (runtime === 'bun' && bunPath === undefined) {
    bunPath = await findExecutable('bun', context.pathEnv)
  }
  if (runtime === 'bun' && !bunPath) {
    throw new Error('Bun executable not found in PATH; install bun or omit --hook-runtime bun')
  }

  const base = {
    repoDir: context.repoDir,
    nodePath: context.nodePath,
    bunPath,
    runtime,
  }

  return {
    runtime,
    sync,
    hookCommand(harness, eventSync = false) {
      return buildCommand({ ...base, subcommand: 'hook', harness, sync: eventSync })
    },
    agyStatusLineCommand() {
      return buildCommand({ ...base, subcommand: 'statusline', harness: 'agy', sync: false })
    },
    piContent: buildPiExtensionContent(context.repoDir),
  }
}

function desiredHookEntry(harness, event, commands, sync) {
  const useSync = sync && SYNC_EVENTS.has(event)
  const command = commands.hookCommand(harness, useSync)
  return useSync ? { type: 'command', command } : { type: 'command', command, async: true }
}

function isManagedHookItem(item, harness) {
  return isPlainObject(item) && item.type === 'command' && isManagedCommand(item.command, 'hook', harness)
}

function isExactHookEntry(item, desired) {
  if (!isPlainObject(item)) return false
  const keys = Object.keys(item)
  const desiredKeys = Object.keys(desired)
  if (keys.length !== desiredKeys.length) return false
  if (item.type !== desired.type || item.command !== desired.command) return false
  if (desired.async === true) return item.async === true
  return !Object.hasOwn(item, 'async')
}

function validateHookSettings(data, expectedEvents, filePath) {
  if (!Object.hasOwn(data, 'hooks') || data.hooks === undefined) return null
  if (!isPlainObject(data.hooks)) {
    return `Expected "hooks" to be a JSON object in ${filePath}`
  }
  for (const event of expectedEvents) {
    if (Object.hasOwn(data.hooks, event) && data.hooks[event] !== undefined && !Array.isArray(data.hooks[event])) {
      return `Expected "hooks.${event}" to be a JSON array in ${filePath}`
    }
  }
  return null
}

function inspectHookSettingsFile(harness, expectedEvents, filePath, readResult, commands, sync) {
  if (!readResult.exists) {
    return {
      role: harness === 'claude' ? 'settings' : 'hooks',
      path: filePath,
      exists: false,
      status: 'not_installed',
      hasManagedConfig: false,
    }
  }

  if (!readResult.ok) {
    return {
      role: harness === 'claude' ? 'settings' : 'hooks',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: readResult.error,
    }
  }

  const structureError = validateHookSettings(readResult.data, expectedEvents, filePath)
  if (structureError) {
    return {
      role: harness === 'claude' ? 'settings' : 'hooks',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: structureError,
    }
  }

  const hooks = readResult.data.hooks
  if (!hooks) {
    return {
      role: harness === 'claude' ? 'settings' : 'hooks',
      path: filePath,
      exists: true,
      status: 'not_installed',
      hasManagedConfig: false,
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  const expectedSet = new Set(expectedEvents)
  let totalManaged = 0
  let unexpectedManaged = false
  const managedByEvent = new Map()

  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const matches = []
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue
      for (const item of group.hooks) {
        if (isManagedHookItem(item, harness)) {
          totalManaged++
          matches.push({ item, group })
        }
      }
    }
    if (matches.length > 0) {
      if (!expectedSet.has(event)) unexpectedManaged = true
      managedByEvent.set(event, matches)
    }
  }

  if (totalManaged === 0) {
    return {
      role: harness === 'claude' ? 'settings' : 'hooks',
      path: filePath,
      exists: true,
      status: 'not_installed',
      hasManagedConfig: false,
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  let allExact = !unexpectedManaged
  if (allExact) {
    for (const event of expectedEvents) {
      const matches = managedByEvent.get(event)
      if (!matches || matches.length !== 1) {
        allExact = false
        break
      }
      const { item, group } = matches[0]
      const desired = desiredHookEntry(harness, event, commands, sync)
      if (Object.hasOwn(group, 'matcher') || !isExactHookEntry(item, desired)) {
        allExact = false
        break
      }
    }
  }

  return {
    role: harness === 'claude' ? 'settings' : 'hooks',
    path: filePath,
    exists: true,
    status: allExact ? 'installed' : 'outdated',
    hasManagedConfig: true,
    data: readResult.data,
    mode: readResult.mode,
  }
}

function mergeHookSettingsData(data, harness, expectedEvents, commands, sync) {
  const next = structuredClone(data)
  if (!isPlainObject(next.hooks)) next.hooks = {}

  const expectedSet = new Set(expectedEvents)

  // Clean up any managed entries attached to events no longer in the expected set.
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (expectedSet.has(event) || !Array.isArray(groups)) continue
    let eventChanged = false
    const nextGroups = []
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group)
        continue
      }
      const remaining = group.hooks.filter(item => !isManagedHookItem(item, harness))
      if (remaining.length === group.hooks.length) {
        nextGroups.push(group)
      } else {
        eventChanged = true
        if (remaining.length > 0) nextGroups.push({ ...group, hooks: remaining })
      }
    }
    if (eventChanged) {
      if (nextGroups.length === 0) delete next.hooks[event]
      else next.hooks[event] = nextGroups
    }
  }

  for (const event of expectedEvents) {
    const desired = desiredHookEntry(harness, event, commands, sync)
    const groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : []

    let replaced = false
    const nextGroups = []
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group)
        continue
      }

      const hasMatcher = Object.hasOwn(group, 'matcher')
      let groupModified = false
      const nextHooks = []

      for (const item of group.hooks) {
        if (!isManagedHookItem(item, harness)) {
          nextHooks.push(item)
          continue
        }
        groupModified = true
        if (!replaced && !hasMatcher) {
          nextHooks.push(desired)
          replaced = true
        }
      }

      if (!groupModified) {
        nextGroups.push(group)
      } else if (nextHooks.length > 0) {
        nextGroups.push({ ...group, hooks: nextHooks })
      }
    }

    if (!replaced) {
      nextGroups.push({ hooks: [desired] })
    }
    next.hooks[event] = nextGroups
  }

  return next
}

function uninstallHookSettingsData(data, harness) {
  const next = structuredClone(data)
  if (!isPlainObject(next.hooks)) return { changed: false, data: next }

  let changed = false
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) continue
    let eventChanged = false
    const nextGroups = []

    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group)
        continue
      }
      const remaining = group.hooks.filter(item => !isManagedHookItem(item, harness))
      if (remaining.length === group.hooks.length) {
        nextGroups.push(group)
      } else {
        changed = true
        eventChanged = true
        if (remaining.length > 0) {
          nextGroups.push({ ...group, hooks: remaining })
        }
      }
    }

    if (eventChanged) {
      if (nextGroups.length === 0) delete next.hooks[event]
      else next.hooks[event] = nextGroups
    }
  }

  if (changed && Object.keys(next.hooks).length === 0) {
    delete next.hooks
  }

  return { changed, data: next }
}

function desiredAgyHookGroup(hookCmd) {
  return {
    SessionStart: [{ command: hookCmd }],
    PreInvocation: [{ command: hookCmd }],
    PostInvocation: [{ command: hookCmd }],
    PreToolUse: [{ matcher: '*', hooks: [{ command: hookCmd }] }],
    PostToolUse: [{ matcher: '*', hooks: [{ command: hookCmd }] }],
    Stop: [{ command: hookCmd }],
  }
}

function isExactAgyHookGroup(group, hookCmd) {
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

function desiredAgyStatusLine(statusLineCmd) {
  return {
    type: 'command',
    command: statusLineCmd,
    stack_with_default: true,
  }
}

function isManagedAgyStatusLine(value) {
  return (
    isPlainObject(value) &&
    value.type === 'command' &&
    isManagedCommand(value.command, 'statusline', 'agy')
  )
}

function isExactAgyStatusLine(value, desired) {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 3 &&
    value.type === desired.type &&
    value.command === desired.command &&
    value.stack_with_default === desired.stack_with_default
  )
}

function buildAgyStatusLineGuidance(statusLineCmd) {
  return [
    '检测到已有非 agent-monitor 的自定义 statusLine，已保留原配置并跳过写入。',
    `如需旁路接入，请让现有状态栏脚本将标准输入同时转发给：${statusLineCmd}`,
    '详见 docs/usage/agy.md。',
  ].join('\n')
}

function inspectAgyHooksFile(filePath, readResult, hookCmd) {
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
    status: isExactAgyHookGroup(group, hookCmd) ? 'installed' : 'outdated',
    hasManagedConfig: true,
    data: readResult.data,
    mode: readResult.mode,
  }
}

function inspectAgyStatusLineFile(filePath, readResult, statusLineCmd) {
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
  if (!isManagedAgyStatusLine(existing)) {
    return {
      role: 'statusline',
      path: filePath,
      exists: true,
      status: 'conflict',
      hasManagedConfig: false,
      reason: `Existing non-managed statusLine in ${filePath}`,
      manualGuidance: buildAgyStatusLineGuidance(statusLineCmd),
      data: readResult.data,
      mode: readResult.mode,
    }
  }

  const desired = desiredAgyStatusLine(statusLineCmd)
  return {
    role: 'statusline',
    path: filePath,
    exists: true,
    status: isExactAgyStatusLine(existing, desired) ? 'installed' : 'outdated',
    hasManagedConfig: true,
    data: readResult.data,
    mode: readResult.mode,
  }
}

function combineAgyStatus(hooksFile, statusLineFile) {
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

function inspectPiFile(filePath, readResult, desiredContent) {
  if (!readResult.exists) {
    return {
      role: 'extension',
      path: filePath,
      exists: false,
      status: 'not_installed',
      hasManagedConfig: false,
    }
  }
  if (!readResult.ok) {
    return {
      role: 'extension',
      path: filePath,
      exists: true,
      status: 'invalid_config',
      hasManagedConfig: false,
      reason: readResult.error,
    }
  }
  if (!parseManagedPiExtension(readResult.content)) {
    return {
      role: 'extension',
      path: filePath,
      exists: true,
      status: 'conflict',
      hasManagedConfig: false,
      reason: `Existing non-managed pi extension at ${filePath}; refusing to overwrite or delete`,
      mode: readResult.mode,
    }
  }

  return {
    role: 'extension',
    path: filePath,
    exists: true,
    status: readResult.content === desiredContent ? 'installed' : 'outdated',
    hasManagedConfig: true,
    mode: readResult.mode,
  }
}

async function inspectHarnessInternal(harness, context, commands) {
  const { targetFiles } = harnessPaths(harness, context)

  if (harness === 'claude' || harness === 'codex') {
    const filePath = targetFiles[0].path
    const expectedEvents = harness === 'claude' ? CLAUDE_EVENTS : CODEX_EVENTS
    const readResult = await readJsonObjectFile(filePath)
    const file = inspectHookSettingsFile(harness, expectedEvents, filePath, readResult, commands, commands.sync)
    return {
      harness,
      status: file.status,
      hasManagedConfig: file.hasManagedConfig,
      files: [file],
      conflicts: [],
      invalidFiles: file.status === 'invalid_config' ? [{ path: file.path, reason: file.reason }] : [],
      manualGuidance: [],
    }
  }

  if (harness === 'agy') {
    const [hooksTarget, statusLineTarget] = targetFiles
    const [hooksRead, statusLineRead] = await Promise.all([
      readJsonObjectFile(hooksTarget.path),
      readJsonObjectFile(statusLineTarget.path),
    ])
    const hookCmd = commands.hookCommand('agy', false)
    const statusLineCmd = commands.agyStatusLineCommand()
    const hooksFile = inspectAgyHooksFile(hooksTarget.path, hooksRead, hookCmd)
    const statusLineFile = inspectAgyStatusLineFile(statusLineTarget.path, statusLineRead, statusLineCmd)
    const files = [hooksFile, statusLineFile]
    const status = combineAgyStatus(hooksFile, statusLineFile)
    return {
      harness,
      status,
      hasManagedConfig: hooksFile.hasManagedConfig || statusLineFile.hasManagedConfig,
      files,
      conflicts: files.filter(f => f.status === 'conflict').map(f => ({
        role: f.role,
        path: f.path,
        reason: f.reason,
        manualGuidance: f.manualGuidance,
      })),
      invalidFiles: files.filter(f => f.status === 'invalid_config').map(f => ({
        role: f.role,
        path: f.path,
        reason: f.reason,
      })),
      manualGuidance: files.filter(f => f.manualGuidance).map(f => f.manualGuidance),
    }
  }

  if (harness === 'pi' || isDsh(harness)) {
    const filePath = targetFiles[0].path
    const file = isDsh(harness)
      ? await inspectDshFile(targetFiles[0], context.repoDir)
      : inspectPiFile(filePath, await readTextFile(filePath), commands.piContent)
    return {
      harness,
      status: file.status,
      hasManagedConfig: file.hasManagedConfig,
      files: [file],
      conflicts: file.status === 'conflict' ? [{ role: file.role, path: file.path, reason: file.reason }] : [],
      invalidFiles: file.status === 'invalid_config' ? [{ role: file.role, path: file.path, reason: file.reason }] : [],
      manualGuidance: [],
    }
  }

  throw new Error(`Unsupported harness "${harness}". Supported harnesses: ${HARNESSES.join(', ')}`)
}

function stripInternalFileFields(file) {
  const { data: _data, ...publicFields } = file
  return publicFields
}

export async function inspectHarness(harness, options = {}) {
  const context = resolveContext(options)
  const commands = await resolveCommands(context, {
    runtime: options.runtime ?? 'node',
    sync: options.sync ?? false,
  })
  const result = await inspectHarnessInternal(harness, context, commands)
  return {
    ...result,
    files: result.files.map(stripInternalFileFields),
  }
}

export async function inspectAll(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const runtime = options.runtime ?? 'node'
  const sync = options.sync ?? false
  const envReport = await detectEnvironment({ ...context, harnesses: harnessList })
  const commands = await resolveCommands(
    { ...context, bunPath: envReport.bunPath },
    { runtime, sync },
  )

  const harnesses = await Promise.all(
    envReport.harnesses.map(async detected => {
      const inspected = await inspectHarnessInternal(detected.harness, context, commands)
      return {
        ...detected,
        status: inspected.status,
        hasManagedConfig: inspected.hasManagedConfig,
        files: inspected.files.map(stripInternalFileFields),
        conflicts: inspected.conflicts,
        invalidFiles: inspected.invalidFiles,
        manualGuidance: inspected.manualGuidance,
      }
    }),
  )

  return {
    repo: envReport.repo,
    nodePath: envReport.nodePath,
    bunPath: envReport.bunPath,
    runtime,
    sync,
    harnesses,
  }
}

function planHarnessSetup(inspected, commands) {
  const { harness, files } = inspected
  if (isDsh(harness)) return planDsh(inspected, 'setup')

  // Corrupt JSON or unreadable target file blocks any write for this harness.
  if (inspected.status === 'invalid_config') {
    const invalidReason = inspected.invalidFiles.map(f => f.reason).join('; ')
    return {
      harness,
      currentStatus: inspected.status,
      status: 'invalid_config',
      conflicts: inspected.conflicts,
      invalidFiles: inspected.invalidFiles,
      manualGuidance: inspected.manualGuidance,
      files: files.map(file => ({
        harness,
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: 'skip',
        status: 'invalid_config',
        reason: file.status === 'invalid_config' ? file.reason : `Skipped because ${harness} has invalid config: ${invalidReason}`,
      })),
    }
  }

  if (harness === 'claude' || harness === 'codex') {
    const file = files[0]
    if (file.status === 'installed') {
      return {
        harness,
        currentStatus: inspected.status,
        status: 'noop',
        conflicts: [],
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: 'noop',
          status: 'installed',
          reason: 'Already up to date',
        }],
      }
    }

    const expectedEvents = harness === 'claude' ? CLAUDE_EVENTS : CODEX_EVENTS
    const nextData = mergeHookSettingsData(file.data ?? {}, harness, expectedEvents, commands, commands.sync)
    return {
      harness,
      currentStatus: inspected.status,
      status: 'planned',
      conflicts: [],
      invalidFiles: [],
      manualGuidance: [],
      files: [{
        harness,
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: file.exists ? 'update' : 'create',
        status: file.status,
        mode: file.mode,
        content: serializeJson(nextData),
        summary: `${file.exists ? 'Merge' : 'Create'} ${expectedEvents.length} ${harness} hooks`,
      }],
    }
  }

  if (harness === 'agy') {
    const [hooksFile, statusLineFile] = files
    const hookCmd = commands.hookCommand('agy', false)
    const statusLineCmd = commands.agyStatusLineCommand()
    const plannedFiles = []

    if (hooksFile.status === 'installed') {
      plannedFiles.push({
        harness,
        role: hooksFile.role,
        path: hooksFile.path,
        exists: hooksFile.exists,
        action: 'noop',
        status: 'installed',
        reason: 'Already up to date',
      })
    } else {
      const nextHooks = structuredClone(hooksFile.data ?? {})
      nextHooks[AGY_HOOK_GROUP_KEY] = desiredAgyHookGroup(hookCmd)
      plannedFiles.push({
        harness,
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
        harness,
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
        harness,
        role: statusLineFile.role,
        path: statusLineFile.path,
        exists: statusLineFile.exists,
        action: 'noop',
        status: 'installed',
        reason: 'Already up to date',
      })
    } else {
      const nextSettings = structuredClone(statusLineFile.data ?? {})
      nextSettings.statusLine = desiredAgyStatusLine(statusLineCmd)
      plannedFiles.push({
        harness,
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
      harness,
      currentStatus: inspected.status,
      status: hasWrite ? (hasConflict ? 'partial' : 'planned') : (hasConflict ? 'conflict' : 'noop'),
      conflicts: inspected.conflicts,
      invalidFiles: [],
      manualGuidance: inspected.manualGuidance,
      files: plannedFiles,
    }
  }

  if (harness === 'pi') {
    const file = files[0]
    if (file.status === 'conflict') {
      return {
        harness,
        currentStatus: inspected.status,
        status: 'conflict',
        conflicts: inspected.conflicts,
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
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
        harness,
        currentStatus: inspected.status,
        status: 'noop',
        conflicts: [],
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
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
      harness,
      currentStatus: inspected.status,
      status: 'planned',
      conflicts: [],
      invalidFiles: [],
      manualGuidance: [],
      files: [{
        harness,
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: file.exists ? 'update' : 'create',
        status: file.status,
        mode: file.mode,
        content: commands.piContent,
        summary: `${file.exists ? 'Update' : 'Create'} pi extension`,
      }],
    }
  }

  throw new Error(`Unsupported harness "${harness}"`)
}

function planHarnessUninstall(inspected) {
  const { harness, files } = inspected
  if (isDsh(harness)) return planDsh(inspected, 'uninstall')

  if (inspected.status === 'invalid_config') {
    const invalidReason = inspected.invalidFiles.map(f => f.reason).join('; ')
    return {
      harness,
      currentStatus: inspected.status,
      status: 'invalid_config',
      conflicts: inspected.conflicts,
      invalidFiles: inspected.invalidFiles,
      manualGuidance: [],
      files: files.map(file => ({
        harness,
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: 'skip',
        status: 'invalid_config',
        reason: file.status === 'invalid_config' ? file.reason : `Skipped because ${harness} has invalid config: ${invalidReason}`,
      })),
    }
  }

  if (harness === 'claude' || harness === 'codex') {
    const file = files[0]
    if (!file.exists || !file.hasManagedConfig) {
      return {
        harness,
        currentStatus: inspected.status,
        status: 'noop',
        conflicts: [],
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: 'noop',
          status: file.status,
          reason: 'Not installed',
        }],
      }
    }

    const { changed, data } = uninstallHookSettingsData(file.data, harness)
    if (!changed) {
      return {
        harness,
        currentStatus: inspected.status,
        status: 'noop',
        conflicts: [],
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: 'noop',
          status: file.status,
          reason: 'No managed entries found',
        }],
      }
    }

    return {
      harness,
      currentStatus: inspected.status,
      status: 'planned',
      conflicts: [],
      invalidFiles: [],
      manualGuidance: [],
      files: [{
        harness,
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: 'update',
        status: file.status,
        mode: file.mode,
        content: serializeJson(data),
        summary: `Remove managed ${harness} hooks`,
      }],
    }
  }

  if (harness === 'agy') {
    const [hooksFile, statusLineFile] = files
    const plannedFiles = []

    if (hooksFile.exists && hooksFile.hasManagedConfig) {
      const nextHooks = structuredClone(hooksFile.data)
      delete nextHooks[AGY_HOOK_GROUP_KEY]
      plannedFiles.push({
        harness,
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
        harness,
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
        harness,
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
        harness,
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
        harness,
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
      harness,
      currentStatus: inspected.status,
      status: hasWrite ? 'planned' : (hasConflict ? 'conflict' : 'noop'),
      conflicts: inspected.conflicts,
      invalidFiles: [],
      manualGuidance: [],
      files: plannedFiles,
    }
  }

  if (harness === 'pi') {
    const file = files[0]
    if (!file.exists) {
      return {
        harness,
        currentStatus: inspected.status,
        status: 'noop',
        conflicts: [],
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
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
        harness,
        currentStatus: inspected.status,
        status: 'conflict',
        conflicts: inspected.conflicts,
        invalidFiles: [],
        manualGuidance: [],
        files: [{
          harness,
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
      harness,
      currentStatus: inspected.status,
      status: 'planned',
      conflicts: [],
      invalidFiles: [],
      manualGuidance: [],
      files: [{
        harness,
        role: file.role,
        path: file.path,
        exists: true,
        action: 'delete',
        status: file.status,
        mode: file.mode,
        summary: 'Remove managed pi extension',
      }],
    }
  }

  throw new Error(`Unsupported harness "${harness}"`)
}

function summarizePlan(operation, meta, harnessPlans) {
  const files = harnessPlans.flatMap(h => h.files)
  const hasChanges = files.some(f => f.action === 'create' || f.action === 'update' || f.action === 'delete')
  const needsBackup = files.some(f => (f.action === 'update' || f.action === 'delete') && f.exists)
  const hasConflicts = files.some(f => f.status === 'conflict')
  const hasErrors = files.some(f => f.status === 'invalid_config')

  return {
    operation,
    ...meta,
    harnesses: harnessPlans,
    files,
    hasChanges,
    needsBackup,
    hasConflicts,
    hasErrors,
  }
}

export async function planSetup(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const runtime = options.runtime ?? 'node'
  const sync = options.sync ?? false
  const commands = await resolveCommands(context, { runtime, sync })
  const backupDir = resolveBackupDir(context)

  const inspectedList = await Promise.all(
    harnessList.map(harness => inspectHarnessInternal(harness, context, commands)),
  )
  const harnessPlans = inspectedList.map(inspected => planHarnessSetup(inspected, commands))

  return summarizePlan('setup', {
    homeDir: context.homeDir,
    repoDir: context.repoDir,
    runtime,
    sync,
    backupDir,
  }, harnessPlans)
}

export async function planUninstall(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const commands = await resolveCommands(context, { runtime: 'node', sync: false })
  const backupDir = resolveBackupDir(context)

  const inspectedList = await Promise.all(
    harnessList.map(harness => inspectHarnessInternal(harness, context, commands)),
  )
  const harnessPlans = inspectedList.map(inspected => planHarnessUninstall(inspected))

  return summarizePlan('uninstall', {
    homeDir: context.homeDir,
    repoDir: context.repoDir,
    backupDir,
  }, harnessPlans)
}

export async function applyPlan(plan, options = {}) {
  const dryRun = options.dryRun === true
  const homeDir = options.homeDir ?? plan.homeDir
  const backupDir = options.now ? resolveBackupDir({ homeDir, now: options.now }) : plan.backupDir

  const created = []
  const updated = []
  const deleted = []
  const skipped = []
  const noop = []
  const backups = []

  for (const file of plan.files) {
    if (file.action === 'skip') {
      skipped.push(file)
      continue
    }
    if (file.action === 'noop') {
      noop.push(file)
      continue
    }

    if (dryRun) {
      if (file.action === 'create') created.push(file)
      else if (file.action === 'update') updated.push(file)
      else if (file.action === 'delete') deleted.push(file)
      continue
    }

    if (isDsh(file.harness)) await verifyDshFile(file)
    if ((file.action === 'update' || file.action === 'delete') && file.exists) {
      const backupPath = await backupFile(file.path, { backupDir, homeDir })
      backups.push({ sourcePath: file.path, backupPath })
    }

    if (file.action === 'create') {
      await atomicWriteFile(file.path, file.content, { mode: file.mode })
      created.push(file)
    } else if (file.action === 'update') {
      await atomicWriteFile(file.path, file.content, { mode: file.mode })
      updated.push(file)
    } else if (file.action === 'delete') {
      await safeDeleteFile(file.path)
      deleted.push(file)
    }
  }

  return {
    operation: plan.operation,
    dryRun,
    backupDir: !dryRun && backups.length > 0 ? backupDir : (dryRun && plan.needsBackup ? backupDir : null),
    backups,
    created,
    updated,
    deleted,
    skipped,
    noop,
    harnesses: plan.harnesses,
  }
}
