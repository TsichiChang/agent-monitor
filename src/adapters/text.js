export function text(value, maxBytes = Infinity) {
  if (typeof value !== 'string' || !value.trim()) return
  if (maxBytes === Infinity || Buffer.byteLength(value) <= maxBytes) return value
}
