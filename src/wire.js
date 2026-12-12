import { catalog, project, frameError } from './schema.js'

export const MAX_FRAME_BYTES = 64 * 1024

function redact(text) {
  return text
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza)[a-z0-9_-]{12,}/gi, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
}

function clip(text, limit, tail) {
  const bytes = Buffer.from(text)
  let index = tail ? bytes.length - limit : limit - 3
  while ((bytes[index] & 0xc0) === 0x80) index += tail ? 1 : -1
  return tail ? bytes.toString('utf8', index) : bytes.toString('utf8', 0, index) + '…'
}

export function encodeFrame(input) {
  if (!Object.hasOwn(catalog.payloads, input?.type)) return null
  const frame = project(input)
  const { payload } = frame
  function clean(object, key, limit = 512) {
    if (typeof object?.[key] !== 'string') return
    let text = redact(object[key])
    if (Buffer.byteLength(text) > limit) {
      text = clip(text, limit, key === 'last_assistant_excerpt')
      frame.truncated = true
    }
    object[key] = text
  }
  clean(payload, 'activity_summary')
  clean(payload, 'summary')
  clean(payload, 'error_message')
  clean(payload, 'last_assistant_excerpt', 4096)
  clean(payload.metadata, 'title')
  clean(payload.metadata, 'model', 128)
  clean(payload.metadata, 'harness_version', 64)
  clean(payload.metadata, 'cwd', 1024)
  clean(payload.metadata, 'workspace_root', 1024)
  clean(payload, 'tool_name', 128)
  clean(payload, 'error_code', 128)
  if (Array.isArray(payload.pending_blockers)) {
    for (const blocker of payload.pending_blockers) {
      clean(blocker, 'summary')
      clean(blocker, 'tool_name', 128)
    }
  }
  if (Array.isArray(payload.background_tasks)) {
    for (const task of payload.background_tasks) clean(task, 'label')
  }

  if (frameError(frame)) return null
  let line = JSON.stringify(frame) + '\n'
  if (Buffer.byteLength(line) <= MAX_FRAME_BYTES) return line

  // Never drop individual blockers: a partial array would clear live approvals.
  frame.truncated = true
  delete payload.last_assistant_excerpt
  if (payload.background_tasks) {
    payload.background_task_count ??= payload.background_tasks.length
    delete payload.background_tasks
  }
  line = JSON.stringify(frame) + '\n'
  if (Buffer.byteLength(line) <= MAX_FRAME_BYTES) return line
  delete payload.activity_summary
  delete payload.error_message
  for (const blocker of payload.pending_blockers ?? []) delete blocker.summary
  line = JSON.stringify(frame) + '\n'
  return Buffer.byteLength(line) <= MAX_FRAME_BYTES ? line : null
}
