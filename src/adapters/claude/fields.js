import { pickText, prefixed, text } from '../text.js'

export { pickText, prefixed, text }

export function identifier(value, limit = 128) {
  return text(value, limit)
}

export function internalAgent(type) {
  return typeof type === 'string' && /^(?:|prompt[-_]suggestions?|\/?btw|web-fetch)$/.test(type)
}
