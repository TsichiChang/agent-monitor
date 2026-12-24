import { join } from 'node:path'
import { profileDirectory } from '../../adapters/shared.js'
import { buildCommand, isManagedCommand } from '../commands.js'
import { isPlainObject, readJsonObjectFile, serializeJson } from '../fs.js'

const CLAUDE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionEnd',
  'PreToolUse',
  'PermissionRequest',
  'PermissionDenied',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Elicitation',
  'ElicitationResult',
  'PreCompact',
  'PostCompact',
  'SubagentStart',
  'SubagentStop',
  'TeammateIdle',
]

const CODEX_EVENTS = [
  'SessionStart',
  'SubagentStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreModelRequest',
  'PostModelRequest',
  'PreCompact',
  'PostCompact',
  'Interrupt',
  'Stop',
  'SubagentStop',
  'SessionEnd',
]

const SYNC_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'SessionEnd',
])

const ALLOWED_HOOK_FLAGS = ['--sync']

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

function createHookSettingsHarness(meta, { role, fileName, events, guidanceLines }) {
  const harness = meta.id
  const expectedSet = new Set(events)

  function desiredHookEntry(event, runtimeSpec) {
    const useSync = Boolean(runtimeSpec.sync) && SYNC_EVENTS.has(event)
    const command = buildCommand({
      ...runtimeSpec,
      subcommand: 'hook',
      harness,
      extraArgs: useSync ? ['--sync'] : [],
    })
    return useSync ? { type: 'command', command } : { type: 'command', command, async: true }
  }

  function isManagedHookItem(item) {
    return (
      isPlainObject(item) &&
      item.type === 'command' &&
      isManagedCommand(item.command, 'hook', harness, { allowedFlags: ALLOWED_HOOK_FLAGS })
    )
  }

  function mergeHookSettingsData(data, runtimeSpec) {
    const next = structuredClone(data)
    if (!isPlainObject(next.hooks)) next.hooks = {}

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
        const remaining = group.hooks.filter(item => !isManagedHookItem(item))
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

    for (const event of events) {
      const desired = desiredHookEntry(event, runtimeSpec)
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
          if (!isManagedHookItem(item)) {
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

  function uninstallHookSettingsData(data) {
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
        const remaining = group.hooks.filter(item => !isManagedHookItem(item))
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

  return {
    id: harness,
    meta,
    usesCLI: meta.usesCLI !== false,
    redactContent: false,
    replanAfterRepoFix: false,

    resolvePaths({ homeDir, env }) {
      const configDir = profileDirectory(harness, { homeDir, env })
      return {
        configDirs: [configDir],
        targetFiles: [{ role, path: join(configDir, fileName) }],
      }
    },

    async inspect(targetFiles, _context, runtimeSpec) {
      const filePath = targetFiles[0].path
      const readResult = await readJsonObjectFile(filePath)
      let file

      if (!readResult.exists) {
        file = {
          role,
          path: filePath,
          exists: false,
          status: 'not_installed',
          hasManagedConfig: false,
        }
      } else if (!readResult.ok) {
        file = {
          role,
          path: filePath,
          exists: true,
          status: 'invalid_config',
          hasManagedConfig: false,
          reason: readResult.error,
        }
      } else {
        const structureError = validateHookSettings(readResult.data, events, filePath)
        if (structureError) {
          file = {
            role,
            path: filePath,
            exists: true,
            status: 'invalid_config',
            hasManagedConfig: false,
            reason: structureError,
          }
        } else if (!readResult.data.hooks) {
          file = {
            role,
            path: filePath,
            exists: true,
            status: 'not_installed',
            hasManagedConfig: false,
            data: readResult.data,
            mode: readResult.mode,
          }
        } else {
          let totalManaged = 0
          let unexpectedManaged = false
          const managedByEvent = new Map()

          for (const [event, groups] of Object.entries(readResult.data.hooks)) {
            if (!Array.isArray(groups)) continue
            const matches = []
            for (const group of groups) {
              if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue
              for (const item of group.hooks) {
                if (isManagedHookItem(item)) {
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
            file = {
              role,
              path: filePath,
              exists: true,
              status: 'not_installed',
              hasManagedConfig: false,
              data: readResult.data,
              mode: readResult.mode,
            }
          } else {
            let allExact = !unexpectedManaged
            if (allExact) {
              for (const event of events) {
                const matches = managedByEvent.get(event)
                if (!matches || matches.length !== 1) {
                  allExact = false
                  break
                }
                const { item, group } = matches[0]
                const desired = desiredHookEntry(event, runtimeSpec)
                if (Object.hasOwn(group, 'matcher') || !isExactHookEntry(item, desired)) {
                  allExact = false
                  break
                }
              }
            }

            file = {
              role,
              path: filePath,
              exists: true,
              status: allExact ? 'installed' : 'outdated',
              hasManagedConfig: true,
              data: readResult.data,
              mode: readResult.mode,
            }
          }
        }
      }

      return { status: file.status, files: [file] }
    },

    planSetup(inspected, _context, runtimeSpec) {
      const file = inspected.files[0]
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

      const nextData = mergeHookSettingsData(file.data ?? {}, runtimeSpec)
      return {
        status: 'planned',
        files: [{
          role: file.role,
          path: file.path,
          exists: file.exists,
          action: file.exists ? 'update' : 'create',
          status: file.status,
          mode: file.mode,
          content: serializeJson(nextData),
          summary: `${file.exists ? 'Merge' : 'Create'} ${events.length} ${harness} hooks`,
        }],
      }
    },

    planUninstall(inspected) {
      const file = inspected.files[0]
      if (!file.exists || !file.hasManagedConfig) {
        return {
          status: 'noop',
          files: [{
            role: file.role,
            path: file.path,
            exists: file.exists,
            action: 'noop',
            status: file.status,
            reason: 'Not installed',
          }],
        }
      }

      const { changed, data } = uninstallHookSettingsData(file.data)
      if (!changed) {
        return {
          status: 'noop',
          files: [{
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
        status: 'planned',
        files: [{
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
    },

    formatPostSetupGuidance() {
      return [
        `- ${harness}:`,
        ...guidanceLines.map(line => `  * ${line}`),
      ]
    },
  }
}

export function createClaudeHarness(meta) {
  return createHookSettingsHarness(meta, {
    role: 'settings',
    fileName: 'settings.json',
    events: CLAUDE_EVENTS,
    guidanceLines: [
      '如遇 Interrupt 事件需 Claude Code >= 2.1.335。',
      '一次性 `claude -p` 如需观测完整回合可参考 `--sync`。',
    ],
  })
}

export function createCodexHarness(meta) {
  return createHookSettingsHarness(meta, {
    role: 'hooks',
    fileName: 'hooks.json',
    events: CODEX_EVENTS,
    guidanceLines: [
      '首次生效前需按 Codex 提示核对并信任 hooks.json。',
      '若已有 app-server 宿主通过 `mirror codex` 接入，避免同一线程重复报告回合结束。',
    ],
  })
}
