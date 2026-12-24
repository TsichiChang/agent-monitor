import { randomUUID } from 'node:crypto'
import { catalog, project, frameError } from './schema.js'

export const MAX_FRAME_BYTES = 64 * 1024

const ELLIPSIS = '…'
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS)
const DEFAULT_TEXT_LIMIT = 512

const PAYLOAD_TEXT_LIMITS = [
  ['activity_summary', DEFAULT_TEXT_LIMIT],
  ['summary', DEFAULT_TEXT_LIMIT],
  ['error_message', DEFAULT_TEXT_LIMIT],
  ['last_assistant_excerpt', 4096],
  ['tool_name', 128],
  ['error_code', 128],
]

const METADATA_TEXT_LIMITS = [
  ['title', DEFAULT_TEXT_LIMIT],
  ['model', 128],
  ['harness_version', 64],
  ['cwd', 1024],
  ['workspace_root', 1024],
]

function redactSecrets(text) {
  return text
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza)[a-z0-9_-]{12,}/gi, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
}

function truncateUtf8(text, maxBytes, keepTail) {
  const bytes = Buffer.from(text)
  let cutIndex = keepTail ? bytes.length - maxBytes : maxBytes - ELLIPSIS_BYTES
  // Step off UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  while ((bytes[cutIndex] & 0xc0) === 0x80) cutIndex += keepTail ? 1 : -1
  return keepTail
    ? bytes.toString('utf8', cutIndex)
    : bytes.toString('utf8', 0, cutIndex) + ELLIPSIS
}

function serializeWithinLimit(frame) {
  const line = JSON.stringify(frame) + '\n'
  return Buffer.byteLength(line) <= MAX_FRAME_BYTES ? line : null
}

export function encodeFrame(input) {
  if (!Object.hasOwn(catalog.payloads, input?.type)) return null

  const frame = project(input)
  const { payload } = frame

  function sanitizeField(object, key, limit = DEFAULT_TEXT_LIMIT) {
    if (typeof object?.[key] !== 'string') return
    let value = redactSecrets(object[key])
    if (Buffer.byteLength(value) > limit) {
      value = truncateUtf8(value, limit, key === 'last_assistant_excerpt')
      frame.truncated = true
    }
    object[key] = value
  }

  for (const [key, limit] of PAYLOAD_TEXT_LIMITS) sanitizeField(payload, key, limit)
  for (const [key, limit] of METADATA_TEXT_LIMITS) sanitizeField(payload.metadata, key, limit)

  if (Array.isArray(payload.pending_blockers)) {
    for (const blocker of payload.pending_blockers) {
      sanitizeField(blocker, 'summary')
      sanitizeField(blocker, 'tool_name', 128)
    }
  }
  if (Array.isArray(payload.background_tasks)) {
    for (const task of payload.background_tasks) sanitizeField(task, 'label')
  }

  if (frameError(frame)) return null
  let line = serializeWithinLimit(frame)
  if (line) return line

  // Stage 1 shedding: drop optional excerpt and task details while keeping counts and blockers.
  // Never drop individual blockers: a partial array would clear live approvals.
  frame.truncated = true
  delete payload.last_assistant_excerpt
  if (payload.background_tasks) {
    payload.background_task_count ??= payload.background_tasks.length
    delete payload.background_tasks
  }
  line = serializeWithinLimit(frame)
  if (line) return line

  // Stage 2 shedding: drop remaining free-text summaries.
  delete payload.activity_summary
  delete payload.error_message
  for (const blocker of payload.pending_blockers ?? []) delete blocker.summary
  return serializeWithinLimit(frame)
}

export function encodeMessage(source, message, seq) {
  if (!source || !message) return null
  const { adapter_id, harness, source_kind } = source
  const { type, instance_id, payload, occurred_at = new Date().toISOString() } = message
  return encodeFrame({
    protocol_version: '1.0',
    event_id: randomUUID(),
    adapter_id,
    harness,
    source_kind,
    occurred_at,
    seq,
    type,
    instance_id,
    payload,
  })
}
