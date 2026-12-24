import { hash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const MAX_ISO_MS = 253402300800000

export function text(value, maxBytes = Infinity) {
  if (typeof value !== 'string' || !value.trim()) return
  if (maxBytes === Infinity || Buffer.byteLength(value) <= maxBytes) return value
}

export function prefixed(prefix, id, maxBytes = 256) {
  if (text(id, maxBytes - Buffer.byteLength(prefix))) return prefix + id
}

export function scopedId(prefix, id, maxBytes = 128) {
  if (!text(id)) return
  return prefixed(prefix, id, maxBytes) ?? `${prefix}sha256:${hash('sha256', id)}`
}

export function pickText(fields) {
  const result = {}
  for (const [key, value] of Object.entries(fields)) {
    if (text(value)) result[key] = value
  }
  return result
}

export function isMonitorDisabled(env = process.env) {
  const value = env?.AGENT_MONITOR_DISABLED
  return value === '1' || value === 'true'
}

export function utcTime(value, { unit = 'ms', requireUtcSuffix = false } = {}) {
  let ms
  if (typeof value === 'number') {
    if (requireUtcSuffix) return
    ms = unit === 's' ? value * 1000 : value
  } else if (text(value)) {
    if (requireUtcSuffix && !value.endsWith('Z')) return
    ms = Date.parse(value)
  } else {
    return
  }
  if (Number.isFinite(ms) && ms >= 0 && ms < MAX_ISO_MS) return new Date(ms).toISOString()
}

// The scanner and its reconciliation scope must refer to the same directory.
export function profileDirectory(harness, { homeDir = homedir(), env = process.env } = {}) {
  if (harness === 'codex') return resolve(env.CODEX_HOME || join(homeDir, '.codex'))
  if (harness === 'claude') return resolve(env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude'))
  return resolve(homeDir)
}
