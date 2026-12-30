import { scopedId, text } from './shared.js'

export const OPENCLAW_HARNESS = 'openclaw'

export const OPENCLAW_RUNTIME_EXECUTABLES = new Set([
  'node', 'node.exe', 'bun', 'bun.exe', 'deno', 'deno.exe',
])

export const OPENCLAW_VALUE_FLAGS = new Set([
  '-p', '--profile', '-c', '--config', '--state-dir', '--log-level',
  '--port', '--url', '--token', '--password', '--session', '--agent',
  '-m', '--message', '--target',
])

export function openClawInstanceId(key) {
  return scopedId('openclaw:', key, 256)
}

export function formatOpenClawModel(provider, modelId) {
  const cleanModel = text(modelId)
  if (!cleanModel) return undefined
  const cleanProvider = text(provider)
  if (cleanProvider && !cleanModel.startsWith(`${cleanProvider}/`)) {
    return `${cleanProvider}/${cleanModel}`
  }
  return cleanModel
}

export function cleanOpenClawMetadata(meta) {
  const out = {}
  const cwd = text(meta?.cwd)
  const workspaceRoot = text(meta?.workspace_root)
  const title = text(meta?.title)
  const model = text(meta?.model)
  if (cwd) out.cwd = cwd
  if (workspaceRoot) out.workspace_root = workspaceRoot
  if (title) out.title = title
  if (model) out.model = model
  return out
}

export function classifyOpenClawErrorKind(error, errorKind) {
  const kindRaw = typeof errorKind === 'string' ? errorKind.toLowerCase() : ''
  if (kindRaw === 'rate_limit' || kindRaw === 'quota_exhausted') return 'quota_exhausted'
  if (kindRaw === 'timeout' || kindRaw === 'api_error' || kindRaw === 'context_length' || kindRaw === 'refusal') {
    return 'api_error'
  }
  const raw = typeof error === 'string' ? error.toLowerCase() : ''
  if (raw.includes('quota') || raw.includes('rate limit') || raw.includes('429')) return 'quota_exhausted'
  if (
    raw.includes('api') ||
    raw.includes('http') ||
    raw.includes('provider') ||
    raw.includes('upstream') ||
    raw.includes('timeout')
  ) {
    return 'api_error'
  }
  return 'runtime_error'
}
