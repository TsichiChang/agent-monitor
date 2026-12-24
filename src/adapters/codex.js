import { childTopology, instance, internal, metadata, text, turnFields } from './codex/common.js'

const HOOK_BLIND_SPOTS = [
  'approval_state', 'user_question', 'turn_boundary', 'transient_retry',
  'background_tasks', 'process_liveness',
]

export function hook(input) {
  if (!input || input.review_only === true || internal(input.source, input.thread_source)) return []
  if (input.type === 'agent-turn-complete') {
    return hook({
      hook_event_name: 'Stop', thread_id: input['thread-id'],
      turn_id: input['turn-id'], last_assistant_message: input['last-assistant-message']
    })
  }
  const event = input.hook_event_name
  const child = event === 'SubagentStart' || event === 'SubagentStop' ||
    input.agent_type != null || input.agent_id != null
  const id = input.thread_id ?? input.agent_id ?? (child ? null : input.session_id)
  const instance_id = instance(id)
  if (!instance_id) return []
  const emit = (type, payload) => [{ type, instance_id, payload }]
  const turn = turnFields(input.turn_id)
  switch (event) {
    case 'SessionStart':
    case 'SubagentStart': {
      if (input.source === 'compact') return []
      const payload = { ...metadata(input), blind_spots: [...HOOK_BLIND_SPOTS] }
      if (child) {
        payload.topology = childTopology(id, input.parent_thread_id, input.session_id, input.agent_type)
        if (!payload.topology.parent_instance_id) payload.blind_spots.push('subagent_topology')
      }
      const messages = emit('instance.started', payload)
      if (event === 'SubagentStart' && turn.turn_id) messages.push(...emit('turn.started', turn))
      return messages
    }
    case 'UserPromptSubmit':
      return emit('turn.started', turn)
    case 'PreToolUse':
    case 'PostToolUse':
      if (text(input.tool_name)) turn.tool_name = input.tool_name
      return emit('turn.activity', turn)
    case 'PreModelRequest':
    case 'PostModelRequest':
      if (input.kind === 'background_compaction') return []
      return emit('turn.activity', turn)
    case 'PreCompact':
      return emit('compact.started', {})
    case 'PostCompact':
      return emit('compact.ended', {})
    case 'Interrupt':
      return child ? [] : emit('turn.interrupted', turn)
    case 'Stop':
    case 'SubagentStop':
      if (input.decision === 'block') return []
      if (text(input.last_assistant_message)) turn.last_assistant_excerpt = input.last_assistant_message
      return emit('turn.ended', turn)
    case 'SessionEnd':
      return child ? [] : emit('instance.ended', { reason: 'exited' })
    default:
      return []
  }
}

export const mirrorSourceKind = 'daemon'

export async function createMirror(options = {}) {
  const { createDaemonObserver } = await import('./codex/daemon.js')
  return createDaemonObserver(options)
}

export async function scan(options) {
  const scanner = await import('./codex/scan.js')
  return scanner.scan(options)
}
