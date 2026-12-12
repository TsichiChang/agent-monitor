import validators from './validators.cjs'

export const { validFrame, validReadModel, catalog } = validators

function pick(input, keys) {
  const out = {}
  for (const key of keys) {
    if (input?.[key] !== undefined) out[key] = input[key]
  }
  return out
}

// Copy only v1 fields, including nested structures. Extensions never reach state or logs.
export function project(frame) {
  const result = pick(frame, catalog.envelope)
  const payload = pick(frame.payload, catalog.payloads[frame.type])
  for (const [key, keys] of Object.entries(catalog.objects)) {
    if (payload[key] === undefined) continue
    payload[key] = Array.isArray(payload[key])
      ? payload[key].map(item => pick(item, keys))
      : pick(payload[key], keys)
  }
  result.payload = payload
  return result
}

export function frameError(input) {
  if (typeof input?.protocol_version === 'string' && !input.protocol_version.startsWith('1.')) {
    return 'incompatible_version'
  }
  if (typeof input?.type === 'string' && !Object.hasOwn(catalog.payloads, input.type)) {
    return 'unknown_type_dropped'
  }
  if (!validFrame(input) || Buffer.byteLength(input.adapter_id) > 128 ||
      Buffer.byteLength(input.event_id) > 128 || Buffer.byteLength(input.instance_id ?? '') > 256) {
    return 'invalid_frame_dropped'
  }
}

export function readFrame(input) {
  const error = frameError(input)
  if (error) return { error }
  const frame = project(input)
  if (frame.type === 'state.snapshot' && !catalog.reasons.includes(frame.payload.reason)) {
    frame.payload.reason = 'unknown'
  }
  return { frame }
}
