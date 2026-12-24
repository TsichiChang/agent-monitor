import { hash } from 'node:crypto'
import { pickText, prefixed, text } from './shared.js'

const HOOK_GAPS = [
  'approval_state', 'user_question', 'subagent_topology', 'transient_retry',
  'background_tasks', 'process_liveness',
]
const STATUS_LINE_GAPS = [
  'user_question', 'subagent_topology', 'transient_retry', 'turn_boundary',
  'background_tasks', 'process_liveness',
]
const RUNTIME_LIMITS = new Set(['MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'])
const ACTIVE_AGENT_STATES = new Set(['working', 'tool_use', 'thinking'])

export function instanceId(id) {
  return prefixed('agy:', id)
}

// Classify confirmed failures locally. Error text can contain command output.
export function errorKind(message) {
  if (!text(message)) return 'unknown'
  if (/quota.{0,40}(exhausted|exceeded|depleted)|(?:exhausted|exceeded|out of).{0,40}quota/i.test(message)) {
    return 'quota_exhausted'
  }
  if (/\b(api error|http [45]\d\d|rate limit|resource_exhausted)\b/i.test(message)) return 'api_error'
  return 'unknown'
}

function stop({ terminationReason, error, fullyIdle }, emit) {
  if (!text(terminationReason)) return []
  if (terminationReason === 'USER_CANCELED') return emit('turn.interrupted')
  if (text(error) && RUNTIME_LIMITS.has(terminationReason)) {
    return emit('error.occurred', { kind: 'runtime_error', fatal: false, error_code: terminationReason })
  }
  if (terminationReason === 'ERROR' || text(error)) {
    return emit('error.occurred', { kind: errorKind(error), fatal: false })
  }
  // continuationActive records a continuation requested by an earlier Stop.
  if (terminationReason === 'NO_TOOL_CALL' && fullyIdle === true) {
    return emit('turn.ended', { skip_classifier: true })
  }
  return emit('state.snapshot', {
    primary_state: 'idle', reason: 'unknown', lifecycle: 'alive',
    confidence: 'inferred', blind_spots: [...HOOK_GAPS, 'turn_boundary'],
  })
}

export function hook(input) {
  const instance_id = instanceId(input?.conversationId)
  if (!instance_id) return []
  const emit = (type, payload = {}) => [{ type, instance_id, payload }]
  switch (input.hookEventName) {
    case 'SessionStart':
      return emit('instance.started', {
        metadata: pickText({
          cwd: input.cwd, model: input.modelName,
          workspace_root: Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined,
        }),
        blind_spots: [...HOOK_GAPS],
      })
    case 'PreInvocation':
      return emit(input.invocationNum === 0 ? 'turn.started' : 'turn.activity')
    case 'PostInvocation':
      return emit('turn.activity')
    case 'PreToolUse':
    case 'PostToolUse': {
      const name = input.toolCall?.name
      if (!text(name)) return []
      if (name !== 'ask_question') return emit('turn.activity', { tool_name: name })
      const { id } = input.toolCall
      const sourceScope = text(id) || Number.isSafeInteger(id)
        ? hash('sha256', JSON.stringify([instance_id, id])).slice(0, 16) : 'question'
      if (input.hookEventName === 'PostToolUse') {
        return [{ type: 'turn.activity', instance_id, sourceScope, payload: { tool_name: name } }]
      }
      return [{ type: 'state.snapshot', instance_id, sourceScope, payload: {
        primary_state: 'waiting_input', reason: 'user_question', lifecycle: 'alive',
        confidence: 'inferred', blind_spots: [...HOOK_GAPS],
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
  } else if (ACTIVE_AGENT_STATES.has(input.agent_state)) {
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
      blind_spots: [...STATUS_LINE_GAPS],
      metadata: pickText({
        cwd: input.cwd, workspace_root: input.workspace?.project_dir, title: input.conversation_title,
        model: input.model?.id, harness_version: input.version,
      }),
    },
  }]
}

export const syncHook = true
export const mirrorSourceKind = 'acp'

export async function createMirror(options = {}) {
  const { createAcpObserver } = await import('./agy/acp.js')
  let { childIndex } = options
  if (childIndex === undefined && !options.scope) {
    const { createChildIndex } = await import('./agy/scan.js')
    childIndex = createChildIndex()
  }
  return createAcpObserver({ ...options, childIndex })
}

export async function readConversationSnapshots(root, ids, scannedAt = new Date().toISOString(), onIncomplete) {
  const { readConversationSnapshots: read } = await import('./agy/scan.js')
  return read(root, ids, scannedAt, onIncomplete)
}

export async function scan(options) {
  const { scanActive } = await import('./agy/scan.js')
  return scanActive(options)
}
