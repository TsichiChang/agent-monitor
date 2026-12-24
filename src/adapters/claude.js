import { hash } from 'node:crypto'
import { pickText, prefixed, text } from './shared.js'

const HOOK_BLIND_SPOTS = ['transient_retry', 'background_tasks', 'process_liveness']
const ELICITATION_OUTCOMES = { accept: 'answered', decline: 'denied', cancel: 'dismissed' }

export function identifier(value, limit = 128) {
  return text(value, limit)
}

export function internalAgent(type) {
  return typeof type === 'string' && /^(?:|prompt[-_]suggestions?|\/?btw|web-fetch)$/.test(type)
}

// Command hooks run in separate processes. Keep only a digest of tool arguments.
function permissionId(input, call = input) {
  const key = [input.session_id, input.agent_id, input.prompt_id, call.tool_name, call.tool_input]
  const canonicalJson = JSON.stringify(key, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  })
  return `perm:${hash('sha256', canonicalJson, 'base64url')}`
}

function observeBatchResults(input, emit) {
  if (!identifier(input.prompt_id) || !Array.isArray(input.tool_calls)) return []

  const counts = new Map()
  for (const call of input.tool_calls) {
    const hasObjectInput = call?.tool_input && typeof call.tool_input === 'object' && !Array.isArray(call.tool_input)
    if (!identifier(call?.tool_use_id) || !text(call.tool_name) || !hasObjectInput) return []
    const id = permissionId(input, call)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }

  // Only the full batch exposes concurrent calls with indistinguishable inputs.
  const messages = [...counts]
    .filter(([, count]) => count === 1)
    .map(([blocker_id]) => emit('hitl.resolved', { blocker_id }))
  if (messages.length) messages.push(emit('turn.activity'))
  return messages
}

function observeElicitation(input, emit) {
  const server = text(input.mcp_server_name)
  if (!server) return []

  const blocker_id = prefixed(`mcp:${server}:`, input.elicitation_id, 128)
  if (input.hook_event_name === 'ElicitationResult') {
    if (!blocker_id || !text(input.action) || !Object.hasOwn(ELICITATION_OUTCOMES, input.action)) return []
    return [emit('hitl.resolved', { blocker_id, resolution: ELICITATION_OUTCOMES[input.action] })]
  }

  const fallbackKey = [server, input.prompt_id, input.mode, input.message]
  return [emit('hitl.requested', {
    kind: input.mode === 'url' ? 'auth_or_trust' : 'user_question',
    blocker_id: blocker_id ?? `form:${hash('sha256', JSON.stringify(fallbackKey), 'base64url')}`,
  })]
}

function observeToolEvent(input, emit, instance_id) {
  const { hook_event_name: name, tool_name } = input
  if (!text(tool_name)) return []
  if (name === 'PostToolUseFailure' && input.is_interrupt === true) return []

  const blocker_id = prefixed('tool:', input.tool_use_id, 128)
  const isQuestion = tool_name === 'AskUserQuestion'
  const isDialog = isQuestion || tool_name === 'ExitPlanMode'

  // PreToolUse identifies these dialogs before their ID-less PermissionRequest.
  if (name === 'PermissionRequest' && isDialog && !blocker_id) return []
  if (name === 'PermissionRequest' || (name === 'PreToolUse' && isDialog)) {
    const isAutoApproved = input.permission_mode === 'dontAsk' || input.permission_mode === 'bypassPermissions'
    if (name === 'PermissionRequest' && isAutoApproved) return []
    return [emit('hitl.requested', {
      kind: isQuestion ? 'user_question' : 'permission_approval',
      tool_name,
      blocker_id: blocker_id ?? permissionId(input),
    })]
  }

  const isDenied = name === 'PermissionDenied'
  const messages = []

  // A tool can proceed only after its own dialog has closed.
  if (name !== 'PreToolUse' && blocker_id) {
    messages.push(emit('hitl.resolved', { blocker_id, resolution: isDenied ? 'denied' : 'unknown' }))
  }

  const isAgentTool = tool_name === 'Agent'
  const isBlockingSubagent = isAgentTool && input.tool_input?.run_in_background === false && !input.tool_input.name
  if (isBlockingSubagent) {
    messages.push(emit(name === 'PreToolUse' ? 'subagent_wait.started' : 'subagent_wait.ended'))
  } else if (!isDenied) {
    messages.push(emit('turn.activity', { tool_name }))
  }

  const spawnedAgentId = text(input.tool_response?.agentId)
  if (isAgentTool && name === 'PostToolUse' && spawnedAgentId) {
    const childId = prefixed(`claude:${input.session_id}:`, spawnedAgentId)
    if (childId && childId !== instance_id) {
      messages.push(emit('topology.linked', {
        link_confidence: 'explicit',
        parent_instance_id: instance_id,
      }, childId))
    }
  }
  return messages
}

export function hook(input) {
  const rootId = prefixed('claude:', input?.session_id)
  if (!rootId) return []

  const { agent_id, agent_type, hook_event_name } = input
  if ((hook_event_name === 'SubagentStart' || hook_event_name === 'SubagentStop') && !agent_id) return []
  if (agent_id !== undefined && !text(agent_id)) return []
  if (agent_id && internalAgent(agent_type)) return []

  const instance_id = agent_id ? prefixed(`${rootId}:`, agent_id) : rootId
  if (!instance_id) return []

  const emit = (type, payload = {}, target = instance_id) => ({ type, instance_id: target, payload })

  switch (hook_event_name) {
    case 'SessionStart':
    case 'SubagentStart': {
      if (input.source === 'compact') return []
      const start = emit('instance.started', {
        metadata: pickText({ cwd: input.cwd, model: input.model, title: input.session_title }),
        blind_spots: [...HOOK_BLIND_SPOTS],
      })
      if (hook_event_name === 'SessionStart') return [start]
      // The shared session is certain. Nested agents can have a different immediate parent.
      start.payload.topology = {
        session_hint: rootId,
        role: 'subagent',
        member_name: identifier(agent_type),
      }
      return [start, emit('turn.started')]
    }

    case 'SessionEnd':
    case 'SubagentStop': {
      if (hook_event_name === 'SubagentStop' && input.status === 'failed') {
        return [emit('error.occurred', { kind: 'unknown', fatal: true })]
      }
      const reason = input.reason === 'cancelled' || input.reason === 'crashed' ? input.reason : 'exited'
      return [emit('instance.ended', { reason })]
    }

    case 'TeammateIdle':
      return [emit('idle.entered', { reason: 'waiting_peer' })]

    case 'UserPromptSubmit':
      if (typeof input.prompt === 'string' && /^\/btw(?:\s|$)/.test(input.prompt)) return []
      return [emit('turn.started', { turn_id: identifier(input.prompt_id) })]

    case 'PreToolUse':
    case 'PermissionRequest':
    case 'PermissionDenied':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return observeToolEvent(input, emit, instance_id)

    case 'PostToolBatch':
      return observeBatchResults(input, emit)

    case 'Elicitation':
    case 'ElicitationResult':
      return observeElicitation(input, emit)

    case 'Interrupt':
      if (agent_id || input.source !== 'user') return []
      return input.reason === 'stop' || input.reason === 'permission_denied' || input.reason === 'rewind'
        ? [emit('turn.interrupted')]
        : []

    case 'PreCompact':
      return [emit('compact.started')]

    case 'PostCompact':
      return [emit('compact.ended')]

    case 'StopFailure': {
      const code = text(input.error)
      const isQuotaError = code === 'quota_exhausted' ||
        /\b(credit balance is too low|insufficient_quota|quota (exhausted|exceeded))\b/i.test(text(input.error_details) ?? '')
      return [emit('error.occurred', {
        kind: isQuotaError ? 'quota_exhausted' : 'api_error',
        fatal: false,
        error_code: code && /^[a-z_]+$/.test(code) ? code : undefined,
      })]
    }

    case 'Stop': {
      const hasRunningSubagent = Array.isArray(input.background_tasks) && input.background_tasks.some(task =>
        task?.type === 'subagent' &&
        task.status === 'running' &&
        text(task.id) &&
        !internalAgent(task.agent_type)
      )
      if (hasRunningSubagent) return [emit('idle.entered', { reason: 'waiting_subagent' })]
      return [emit('turn.ended', { last_assistant_excerpt: text(input.last_assistant_message) })]
    }

    default:
      return []
  }
}

export async function scan(options) {
  const scanner = await import('./claude/scan.js')
  return scanner.scan(options)
}
