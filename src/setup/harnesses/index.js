import catalog from '../../harnesses.json' with { type: 'json' }
import { createAgyHarness } from './agy.js'
import { createDshHarness } from './dsh.js'
import { createHermesHarness } from './hermes.js'
import { createClaudeHarness, createCodexHarness } from './hook-settings.js'
import { createOpenClawHarness } from './openclaw.js'
import { createPiHarness } from './pi.js'

const HARNESS_FACTORIES = {
  claude: createClaudeHarness,
  codex: createCodexHarness,
  agy: createAgyHarness,
  pi: createPiHarness,
  openclaw: createOpenClawHarness,
  hermes: createHermesHarness,
}

function buildHarnessConfig(entry) {
  if (entry.dshProfile) return createDshHarness(entry)
  const factory = HARNESS_FACTORIES[entry.id]
  if (!factory) {
    throw new Error(`No setup harness config registered for "${entry.id}"`)
  }
  return factory(entry)
}

const REGISTRY = new Map(
  catalog
    .filter(entry => entry.setup)
    .map(entry => [entry.id, buildHarnessConfig(entry)]),
)

export const HARNESSES = [...REGISTRY.keys()]
export const HARNESS_ORDER = Object.freeze([...HARNESSES])
export const SCAN_HARNESSES = Object.freeze(catalog.filter(entry => entry.scan).map(entry => entry.id))

function cloneEntry(entry) {
  return { ...entry, ...(entry.launch && { launch: [...entry.launch] }) }
}

export function harnessMetadata(id) {
  if (id === undefined) return catalog.map(cloneEntry)
  const entry = catalog.find(item => item.id === id)
  return entry ? cloneEntry(entry) : undefined
}

export function findHarnessConfig(id) {
  return REGISTRY.get(id)
}

export function getHarnessConfig(id) {
  const config = REGISTRY.get(id)
  if (!config) {
    throw new Error(`Unsupported harness "${id}". Supported harnesses: ${HARNESSES.join(', ')}`)
  }
  return config
}

export function parseHarnessList(values) {
  const list = Array.isArray(values) ? values : [values]
  const selected = []
  const seen = new Set()

  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(`Invalid --harness value: expected one or more of ${HARNESSES.join(', ')}`)
    }
    for (const part of raw.split(',')) {
      const name = part.trim()
      if (!name || !REGISTRY.has(name)) {
        throw new Error(`Unsupported harness "${name}". Supported harnesses: ${HARNESSES.join(', ')}`)
      }
      if (!seen.has(name)) {
        seen.add(name)
        selected.push(name)
      }
    }
  }

  return selected
}
