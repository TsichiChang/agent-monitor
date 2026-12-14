import { createHash } from 'node:crypto'

export function text(value) {
  return typeof value === 'string' && value.length ? value : undefined
}

export function scopedId(prefix, id, limit = 128) {
  if (Buffer.byteLength(prefix + id) <= limit) return prefix + id
  return prefix + 'sha256:' + createHash('sha256').update(id).digest('hex')
}

// The host has already matched both ends of these relationships.
export function relationship(input) {
  if (!['explicit', 'heuristic'].includes(input?.link_confidence)) return
  const fields = {
    parent_instance_id: 256, group_id: 128, forked_from: 256, member_name: 128, role: 64,
  }
  const result = {}
  for (const [field, limit] of Object.entries(fields)) {
    const value = input[field]
    if (typeof value === 'string' && value && Buffer.byteLength(value) <= limit) result[field] = value
    if (value === null && ['parent_instance_id', 'group_id'].includes(field)) result[field] = null
  }
  if (['participant', 'auxiliary'].includes(input.participation)) result.participation = input.participation
  if (Object.keys(result).length) return { ...result, link_confidence: input.link_confidence }
}

export function terminalState(event) {
  if (event.type !== 'program_status' || event.app !== 'pi') return
  switch (event.state) {
    case 'working': return { primary_state: 'working', reason: 'running' }
    case 'done': return { primary_state: 'finished', reason: 'turn_completed' }
    case 'idle': return { primary_state: 'idle', reason: 'unknown', confidence: 'inferred' }
    case 'error': return { primary_state: 'error', reason: 'unknown' }
    case 'blocked': {
      const kinds = { permission: 'permission_approval', question: 'user_question', auth: 'auth_or_trust' }
      const reason = Object.hasOwn(kinds, event.kind) ? kinds[event.kind] : 'unknown'
      return { primary_state: 'waiting_input', reason }
    }
  }
}

// pi's crash log has no PID. Require the observing host's exact run window
// and verified process loss, including when several sessions use the same cwd.
export function matchedCrash({ processGone, sessionFile, startedAt, endedAt, records }) {
  if (processGone !== true || typeof sessionFile !== 'string' || !sessionFile || !Array.isArray(records)) return
  const start = Date.parse(startedAt)
  const end = Date.parse(endedAt)
  const matches = records.filter(record => {
    if (record?.sessionFile !== sessionFile || typeof record.timestamp !== 'string') return false
    const time = Date.parse(record.timestamp)
    return start <= time && time <= end
  })
  if (matches.length === 1 && ['fatal_error', 'uncaught_exception'].includes(matches[0].kind)) {
    return new Date(matches[0].timestamp).toISOString()
  }
}
