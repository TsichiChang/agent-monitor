import { pickText, prefixed, text } from '../text.js'

export { pickText, text }

export function instanceId(id) {
  return prefixed('agy:', id)
}

// Classify confirmed failures locally. Error text can contain command output.
export function errorKind(message) {
  if (!text(message)) return 'unknown'
  if (/quota.{0,40}(exhausted|exceeded|depleted)|(?:exhausted|exceeded|out of).{0,40}quota/i.test(message)) {
    return 'quota_exhausted'
  }
  if (/\b(api error|http [45]\d\d|rate limit|resource_exhausted)\b/i.test(message)) return 'api_error'
  return 'unknown'
}
