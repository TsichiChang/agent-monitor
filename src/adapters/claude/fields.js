import { text } from '../text.js'

export { text }

export function identifier(value, limit = 128) {
  return text(value, limit)
}

export function internalAgent(type) {
  return typeof type === 'string' && /^(?:|prompt[-_]suggestions?|\/?btw|web-fetch)$/.test(type)
}
