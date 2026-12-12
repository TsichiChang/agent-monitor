export function text(value) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function identifier(value, limit = 128) {
  if (text(value) && Buffer.byteLength(value) <= limit) return value
}

export function internalAgent(type) {
  return typeof type === 'string' && /^(?:|prompt[-_]suggestions?|\/?btw|web-fetch)$/.test(type)
}
