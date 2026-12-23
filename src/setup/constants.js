import catalog from '../harnesses.json' with { type: 'json' }

export const HARNESSES = catalog.filter(entry => entry.setup).map(entry => entry.id)
export const SCAN_HARNESSES = catalog.filter(entry => entry.scan).map(entry => entry.id)
export const harnessDefinition = id => catalog.find(entry => entry.id === id)
export const isDsh = id => Boolean(harnessDefinition(id)?.dshProfile)

export const CLAUDE_EVENTS = [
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

export const CODEX_EVENTS = [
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

export const SYNC_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'SessionEnd',
])

export const AGY_DIRECT_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]

export const AGY_TOOL_EVENTS = [
  'PreToolUse',
  'PostToolUse',
]

export const AGY_HOOK_GROUP_KEY = 'agent-monitor'

export function parseHarnessList(values) {
  const list = Array.isArray(values) ? values : [values]
  const selected = []
  const seen = new Set()

  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(`Invalid --harness value: expected one or more of ${HARNESSES.join(', ')}`)
    }
    for (const part of raw.split(',')) {
      const name = part.trim()
      if (!name || !HARNESSES.includes(name)) {
        throw new Error(`Unsupported harness "${name}". Supported harnesses: ${HARNESSES.join(', ')}`)
      }
      if (!seen.has(name)) {
        seen.add(name)
        selected.push(name)
      }
    }
  }

  return selected
}
