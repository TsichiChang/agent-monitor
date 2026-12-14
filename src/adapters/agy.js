import { hash } from 'node:crypto'
import { errorKind, hasText, instanceId } from './agy/common.js'

const hookGaps = [
  'approval_state', 'user_question', 'subagent_topology', 'transient_retry',
  'background_tasks', 'process_liveness',
]
const runtimeLimits = ['MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']

function metadata(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => hasText(value)))
}

function stop({ terminationReason, error, fullyIdle }, emit) {
  if (!hasText(terminationReason)) return []
  if (terminationReason === 'USER_CANCELED') return emit('turn.interrupted')
  if (hasText(error) && runtimeLimits.includes(terminationReason)) {
    return emit('error.occurred', { kind: 'runtime_error', fatal: false, error_code: terminationReason })
  }
  if (terminationReason === 'ERROR' || hasText(error)) {
    return emit('error.occurred', { kind: errorKind(error), fatal: false })
  }
  // continuationActive records a continuation requested by an earlier Stop.
  if (terminationReason === 'NO_TOOL_CALL' && fullyIdle === true) {
    return emit('turn.ended', { skip_classifier: true })
  }
  return emit('state.snapshot', {
    primary_state: 'idle', reason: 'unknown', lifecycle: 'alive',
    confidence: 'inferred', blind_spots: [...hookGaps, 'turn_boundary'],
  })
}

export function hook(input) {
  const instance_id = instanceId(input?.conversationId)
  if (!instance_id) return []
  const emit = (type, payload = {}) => [{ type, instance_id, payload }]
  switch (input.hookEventName) {
    case 'SessionStart':
      return emit('instance.started', {
        metadata: metadata({
          cwd: input.cwd, model: input.modelName,
          workspace_root: Array.isArray(input.workspacePaths) && input.workspacePaths[0],
        }),
        blind_spots: [...hookGaps],
      })
    case 'PreInvocation':
      return emit(input.invocationNum === 0 ? 'turn.started' : 'turn.activity')
    case 'PostInvocation':
      return emit('turn.activity')
    case 'PreToolUse':
    case 'PostToolUse': {
      const name = input.toolCall?.name
      if (!hasText(name)) return []
      if (name !== 'ask_question') return emit('turn.activity', { tool_name: name })
      const { id } = input.toolCall
      const sourceScope = hasText(id) || Number.isSafeInteger(id)
        ? hash('sha256', JSON.stringify([instance_id, id])).slice(0, 16) : 'question'
      if (input.hookEventName === 'PostToolUse') {
        return [{ type: 'turn.activity', instance_id, sourceScope, payload: { tool_name: name } }]
      }
      return [{ type: 'state.snapshot', instance_id, sourceScope, payload: {
        primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive',
        confidence: 'inferred', blind_spots: [...hookGaps],
      } }]
    }
    case 'Stop':
      return stop(input, emit)
    default:
      return []
  }
}

export function neutralResult(input) {
  switch (input?.hookEventName) {
    case 'PreToolUse': return { decision: 'allow' }
    case 'Stop': return { decision: 'stop' }
    case 'SessionStart':
    case 'PreInvocation':
    case 'PostInvocation':
    case 'PostToolUse':
      return {}
  }
}

export function statusLine(input) {
  const instance_id = instanceId(input?.conversation_id ?? input?.session_id)
  if (!instance_id) return []

  let primary_state, reason
  if (input.tool_confirmation_pending === true) {
    primary_state = 'waiting_input'
    reason = 'permission_approval'
  } else if (['working', 'tool_use', 'thinking'].includes(input.agent_state)) {
    primary_state = 'working'
    reason = 'running'
  } else if (input.agent_state === 'idle') {
    primary_state = 'idle'
    reason = 'unknown'
  } else {
    return []
  }

  return [{
    type: 'state.snapshot', instance_id,
    payload: {
      primary_state, reason, lifecycle: 'alive', confidence: 'inferred',
      blind_spots: [
        'user_question', 'subagent_topology', 'transient_retry', 'turn_boundary',
        'background_tasks', 'process_liveness',
      ],
      metadata: metadata({
        cwd: input.cwd, workspace_root: input.workspace?.project_dir, title: input.conversation_title,
        model: input.model?.id, harness_version: input.version,
      }),
    },
  }]
}

export { createAcpObserver } from './agy/acp.js'

export async function scan(options) {
  const { scanActive } = await import('./agy/scan.js')
  return scanActive(options)
}
