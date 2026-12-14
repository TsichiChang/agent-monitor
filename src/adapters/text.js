export function text(value, maxBytes = Infinity) {
  if (typeof value !== 'string' || !value.trim()) return
  if (maxBytes === Infinity || Buffer.byteLength(value) <= maxBytes) return value
}

export function prefixed(prefix, id, maxBytes = 256) {
  if (text(id, maxBytes - Buffer.byteLength(prefix))) return prefix + id
}

export function pickText(fields) {
  const result = {}
  for (const [key, value] of Object.entries(fields)) {
    if (text(value)) result[key] = value
  }
  return result
}
