import { hash } from 'node:crypto'
import { identifier, internalAgent, text } from './claude/fields.js'

// Command hooks run in separate processes. Keep only a digest of tool arguments.
function permissionId(input, call = input) {
  const key = [input.session_id, input.agent_id, input.prompt_id, call.tool_name, call.tool_input]
  const json = JSON.stringify(key, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  })
  return 'perm:' + hash('sha256', json, 'base64url')
}

function batchResults(input, event) {
  if (!identifier(input.prompt_id) || !Array.isArray(input.tool_calls)) return []
  const counts = new Map()
  for (const call of input.tool_calls) {
    if (!identifier(call?.tool_use_id) || !text(call.tool_name) ||
        !call.tool_input || typeof call.tool_input !== 'object' || Array.isArray(call.tool_input)) return []
    const id = permissionId(input, call)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  // Only the full batch exposes concurrent calls with indistinguishable inputs.
  const messages = [...counts].filter(([, count]) => count === 1)
    .map(([blocker_id]) => event('hitl.resolved', { blocker_id }))
  if (messages.length) messages.push(event('turn.activity'))
  return messages
}

function elicitation(input, event) {
  const server = text(input.mcp_server_name)
  if (!server) return []
  const id = text(input.elicitation_id)
  const blocker_id = id ? identifier('mcp:' + server + ':' + id) : undefined
  if (input.hook_event_name === 'ElicitationResult') {
    const outcomes = { accept: 'answered', decline: 'denied', cancel: 'dismissed' }
    if (!blocker_id || !text(input.action) || !Object.hasOwn(outcomes, input.action)) return []
    return [event('hitl.resolved', { blocker_id, resolution: outcomes[input.action] })]
  }
  const key = [server, input.prompt_id, input.mode, input.message]
  return [event('hitl.requested', {
    kind: input.mode === 'url' ? 'auth_or_trust' : 'user_question',
    blocker_id: blocker_id ?? 'form:' + hash('sha256', JSON.stringify(key), 'base64url'),
  })]
}

function toolEvents(input, event, instance_id) {
  const { hook_event_name: name, tool_name } = input
  if (!text(tool_name)) return []
  if (name === 'PostToolUseFailure' && input.is_interrupt === true) return []
  const id = identifier(input.tool_use_id, 123)
  const blocker_id = id && 'tool:' + id
  const question = tool_name === 'AskUserQuestion'
  const dialog = question || tool_name === 'ExitPlanMode'
  // PreToolUse identifies these dialogs before their ID-less PermissionRequest.
  if (name === 'PermissionRequest' && dialog && !blocker_id) return []
  if (name === 'PermissionRequest' || (name === 'PreToolUse' && dialog)) {
    if (name === 'PermissionRequest' && ['dontAsk', 'bypassPermissions'].includes(input.permission_mode)) return []
    return [event('hitl.requested', {
      kind: question ? 'user_question' : 'permission_approval', tool_name,
      blocker_id: blocker_id ?? permissionId(input),
    })]
  }
  const denied = name === 'PermissionDenied'
  const messages = []
  // A tool can proceed only after its own dialog has closed.
  if (name !== 'PreToolUse' && blocker_id) {
    messages.push(event('hitl.resolved', { blocker_id, resolution: denied ? 'denied' : 'unknown' }))
  }
  const agent = tool_name === 'Agent'
  if (agent && input.tool_input?.run_in_background === false && !input.tool_input.name) {
    messages.push(event(name === 'PreToolUse' ? 'subagent_wait.started' : 'subagent_wait.ended'))
  } else if (!denied) {
    messages.push(event('turn.activity', { tool_name }))
  }
  const agentId = text(input.tool_response?.agentId)
  if (agent && name === 'PostToolUse' && agentId) {
    const child = 'claude:' + input.session_id + ':' + agentId
    if (child !== instance_id && identifier(child, 256)) {
      messages.push(event('topology.linked', {
        link_confidence: 'explicit', parent_instance_id: instance_id,
      }, child))
    }
  }
  return messages
}

export function hook(input) {
  if (!identifier(input?.session_id, 249)) return []
  const { agent_id, agent_type, hook_event_name } = input
  if ((hook_event_name === 'SubagentStart' || hook_event_name === 'SubagentStop') && !agent_id) return []
  if (agent_id !== undefined && !text(agent_id)) return []
  if (agent_id && internalAgent(agent_type)) return []
  const root = 'claude:' + input.session_id
  const instance_id = agent_id ? root + ':' + agent_id : root
  if (Buffer.byteLength(instance_id) > 256) return []
  const event = (type, payload = {}, target = instance_id) => ({ type, instance_id: target, payload })

  switch (input.hook_event_name) {
    case 'SessionStart':
    case 'SubagentStart': {
      if (input.source === 'compact') return []
      const start = event('instance.started', {
        metadata: { cwd: text(input.cwd), model: text(input.model), title: text(input.session_title) },
        blind_spots: ['transient_retry', 'background_tasks', 'process_liveness'],
      })
      if (input.hook_event_name === 'SessionStart') return [start]
      // The shared session is certain. Nested agents can have a different immediate parent.
      start.payload.topology = { session_hint: root, role: 'subagent', member_name: identifier(agent_type) }
      return [start, event('turn.started')]
    }
    case 'SessionEnd':
    case 'SubagentStop': {
      if (hook_event_name === 'SubagentStop' && input.status === 'failed') {
        return [event('error.occurred', { kind: 'unknown', fatal: true })]
      }
      const reason = ['cancelled', 'crashed'].includes(input.reason) ? input.reason : 'exited'
      return [event('instance.ended', { reason })]
    }
    case 'TeammateIdle':
      return [event('idle.entered', { reason: 'waiting_peer' })]
    case 'UserPromptSubmit':
      if (typeof input.prompt === 'string' && /^\/btw(?:\s|$)/.test(input.prompt)) return []
      return [event('turn.started', { turn_id: identifier(input.prompt_id) })]
    case 'PreToolUse':
    case 'PermissionRequest':
    case 'PermissionDenied':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return toolEvents(input, event, instance_id)
    case 'PostToolBatch':
      return batchResults(input, event)
    case 'Elicitation':
    case 'ElicitationResult':
      return elicitation(input, event)
    case 'Interrupt':
      if (input.agent_id || input.source !== 'user' || input.via === 'client') return []
      return ['stop', 'permission_denied', 'rewind'].includes(input.reason)
        ? [event('turn.interrupted')] : []
    case 'PreCompact':
      return [event('compact.started')]
    case 'PostCompact':
      return [event('compact.ended')]
    case 'StopFailure': {
      const code = text(input.error)
      const quota = code === 'quota_exhausted' ||
        /\b(credit balance is too low|insufficient_quota|quota (exhausted|exceeded))\b/i.test(text(input.error_details) ?? '')
      return [event('error.occurred', {
        kind: quota ? 'quota_exhausted' : 'api_error',
        fatal: false,
        error_code: code && /^[a-z_]+$/.test(code) ? code : undefined,
      })]
    }
    case 'Stop':
      if (Array.isArray(input.background_tasks) && input.background_tasks.some(task =>
        task?.type === 'subagent' && task.status === 'running' && text(task.id) && !internalAgent(task.agent_type))) {
        return [event('idle.entered', { reason: 'waiting_subagent' })]
      }
      return [event('turn.ended', { last_assistant_excerpt: text(input.last_assistant_message) })]
    default:
      return []
  }
}

export async function scan(options) {
  const scanner = await import('./claude/scan.js')
  return scanner.scan(options)
}
