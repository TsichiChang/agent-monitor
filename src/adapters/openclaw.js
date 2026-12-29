import { basename } from 'node:path'
import { fingerprint } from '../process.js'
import { createPersistent, socketPath as defaultSocketPath } from '../transport.js'
import { isMonitorDisabled, scopedId, text } from './shared.js'

const HARNESS = 'openclaw'
const DEFAULT_BLIND_SPOTS = ['approval_state']
const RUNTIME_EXECUTABLES = new Set(['node', 'node.exe', 'bun', 'bun.exe', 'deno', 'deno.exe'])
const VALUE_FLAGS = new Set([
  '-p', '--profile', '-c', '--config', '--state-dir', '--log-level',
  '--port', '--url', '--token', '--password', '--session', '--agent',
  '-m', '--message', '--target',
])

const nowIso = () => new Date().toISOString()

function safeCwd() {
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

function parseOpenClawCli(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { subcommand: undefined, hasLocal: false }
  }

  let startIndex = 1
  const firstBin = typeof argv[0] === 'string' ? basename(argv[0]).toLowerCase() : ''
  if (RUNTIME_EXECUTABLES.has(firstBin)) {
    while (startIndex < argv.length && typeof argv[startIndex] === 'string' && argv[startIndex].startsWith('-')) {
      startIndex++
    }
    // Skip script entrypoint after runtime executable (e.g. /usr/local/bin/openclaw).
    startIndex++
  }

  let subcommand
  let hasLocal = false
  let expectFlagValue = false

  for (let i = startIndex; i < argv.length; i++) {
    const token = argv[i]
    if (typeof token !== 'string') continue
    if (token === '--') break
    if (expectFlagValue) {
      expectFlagValue = false
      continue
    }
    if (token.startsWith('-')) {
      if (token === '--local' || token === '--local=true' || token === '--local=1') {
        hasLocal = true
      } else if (token === '--no-local' || token === '--local=false' || token === '--local=0') {
        hasLocal = false
      } else if (VALUE_FLAGS.has(token)) {
        expectFlagValue = true
      }
      continue
    }
    if (subcommand === undefined) {
      subcommand = token
    }
  }

  return { subcommand, hasLocal }
}

export function isLocalInteractiveTuiContext({
  argv = process.argv,
  stdinIsTTY = Boolean(process.stdin?.isTTY),
  stdoutIsTTY = Boolean(process.stdout?.isTTY),
  env = process.env,
} = {}) {
  if (isMonitorDisabled(env)) return false
  if (env?.OPENCLAW_GATEWAY === '1') return false
  if (!stdinIsTTY || !stdoutIsTTY) return false

  const { subcommand, hasLocal } = parseOpenClawCli(argv)
  if (subcommand === 'chat' || subcommand === 'terminal') return true
  if (subcommand === 'tui' && hasLocal) return true
  return false
}

function formatModel(provider, modelId) {
  const cleanModel = text(modelId)
  if (!cleanModel) return undefined
  const cleanProvider = text(provider)
  if (cleanProvider && !cleanModel.startsWith(`${cleanProvider}/`)) {
    return text(`${cleanProvider}/${cleanModel}`, 128) ?? text(cleanModel, 128)
  }
  return text(cleanModel, 128)
}

function classifyErrorKind(error, outcome) {
  if (outcome === 'timeout') return 'api_error'
  const raw = typeof error === 'string' ? error.toLowerCase() : ''
  if (raw.includes('quota') || raw.includes('rate limit') || raw.includes('429')) return 'quota_exhausted'
  if (raw.includes('api') || raw.includes('http') || raw.includes('provider') || raw.includes('upstream')) {
    return 'api_error'
  }
  return 'runtime_error'
}

export function registerOpenClawPlugin(api, options = {}) {
  if (!api || typeof api.on !== 'function') return

  const env = options.env ?? process.env
  const contextAllowed = isLocalInteractiveTuiContext({
    argv: options.argv ?? process.argv,
    stdinIsTTY: options.stdinIsTTY ?? Boolean(process.stdin?.isTTY),
    stdoutIsTTY: options.stdoutIsTTY ?? Boolean(process.stdout?.isTTY),
    env,
  })
  if (!contextAllowed) return

  const pid = options.pid ?? process.pid
  const localProcess = options.process ?? fingerprint(pid, false)
  const defaultCwd = text(options.cwd ?? safeCwd(), 1024)
  const socketTarget = options.socketPath ?? defaultSocketPath(env)
  const source = {
    harness: HARNESS,
    source_kind: 'extension',
    adapter_id: scopedId('openclaw-local:', String(pid)),
  }

  const active = new Map()
  const aliases = new Map()
  let channel
  let silenced = false

  function resolveKey(event, ctx) {
    const rawKey = text(ctx?.sessionKey) ?? text(event?.sessionKey)
    const rawId = text(ctx?.sessionId) ?? text(event?.sessionId)

    if (rawKey && active.has(rawKey)) {
      if (rawId) aliases.set(rawId, rawKey)
      return rawKey
    }
    if (rawKey && aliases.has(rawKey)) {
      const canonical = aliases.get(rawKey)
      if (rawId) aliases.set(rawId, canonical)
      return canonical
    }
    if (rawId && active.has(rawId)) {
      if (rawKey) aliases.set(rawKey, rawId)
      return rawId
    }
    if (rawId && aliases.has(rawId)) {
      const canonical = aliases.get(rawId)
      if (rawKey) aliases.set(rawKey, canonical)
      return canonical
    }
    const chosen = rawKey ?? rawId
    if (!chosen) return undefined
    if (rawKey && rawId && rawKey !== rawId) {
      aliases.set(rawId, chosen)
    }
    return chosen
  }

  function instanceIdFor(key) {
    return scopedId('openclaw:', key, 256)
  }

  function cleanMetadata(meta) {
    const out = {}
    if (text(meta.cwd, 1024)) out.cwd = text(meta.cwd, 1024)
    if (text(meta.workspace_root, 1024)) out.workspace_root = text(meta.workspace_root, 1024)
    if (text(meta.title, 512)) out.title = text(meta.title, 512)
    if (text(meta.model, 128)) out.model = text(meta.model, 128)
    return out
  }

  function updateRowMetadata(row, event, ctx) {
    const workspaceRoot = text(ctx?.workspaceDir, 1024)
    const title = text(event?.title ?? ctx?.title, 512)
    const model = formatModel(ctx?.modelProviderId ?? event?.provider, ctx?.modelId ?? event?.model)

    let changed = false
    if (workspaceRoot && row.metadata.workspace_root !== workspaceRoot) {
      row.metadata.workspace_root = workspaceRoot
      changed = true
    }
    if (title && row.metadata.title !== title) {
      row.metadata.title = title
      changed = true
    }
    if (model && row.metadata.model !== model) {
      row.metadata.model = model
      changed = true
    }
    return changed
  }

  function buildSnapshot(row) {
    const primary_state = row.compacting ? 'working' : row.state
    const reason = row.compacting ? 'compacting' : row.reason
    const payload = {
      primary_state,
      reason,
      lifecycle: 'alive',
      blind_spots: [...DEFAULT_BLIND_SPOTS],
      metadata: cleanMetadata(row.metadata),
    }
    if (localProcess) payload.process = { ...localProcess, shared: false }
    if (row.topology) payload.topology = { ...row.topology }
    return {
      type: 'state.snapshot',
      instance_id: row.instance_id,
      occurred_at: row.occurred_at,
      payload,
    }
  }

  function ensureChannel() {
    if (silenced) return undefined
    if (!channel) {
      channel = createPersistent(source, {
        path: socketTarget,
        syncBatch: () => ({ snapshots: Array.from(active.values(), buildSnapshot), scope: 'full' }),
        defaultBlindSpots: DEFAULT_BLIND_SPOTS,
      })
    }
    return channel
  }

  function send(row, type, payload = {}) {
    if (silenced) return
    const conn = ensureChannel()
    if (!conn) return
    row.occurred_at = nowIso()
    conn.send({
      type,
      instance_id: row.instance_id,
      occurred_at: row.occurred_at,
      payload,
    })
  }

  function ensureSession(key, event, ctx, extra = {}) {
    let row = active.get(key)
    if (row) {
      updateRowMetadata(row, event, ctx)
      if (extra.topology && !row.topology?.parent_instance_id && extra.topology.parent_instance_id) {
        row.topology = { ...row.topology, ...extra.topology }
        send(row, 'topology.linked', { ...extra.topology })
      }
      return row
    }
    const instance_id = instanceIdFor(key)
    if (!instance_id) return undefined
    row = {
      key,
      instance_id,
      occurred_at: nowIso(),
      state: 'idle',
      reason: 'initialized',
      compacting: false,
      runId: undefined,
      interruptedRunId: undefined,
      interrupted: false,
      topology: extra.topology ? { ...extra.topology } : undefined,
      metadata: cleanMetadata({
        cwd: extra.cwd ?? defaultCwd,
        workspace_root: extra.workspace_root ?? text(ctx?.workspaceDir, 1024),
        title: extra.title ?? text(event?.title ?? ctx?.title, 512),
        model: extra.model ?? formatModel(ctx?.modelProviderId ?? event?.provider, ctx?.modelId ?? event?.model),
      }),
    }
    active.set(key, row)
    const startPayload = {
      initial_reason: 'initialized',
      metadata: cleanMetadata(row.metadata),
      blind_spots: [...DEFAULT_BLIND_SPOTS],
    }
    if (localProcess) startPayload.process = { ...localProcess, shared: false }
    if (row.topology) startPayload.topology = { ...row.topology }
    send(row, 'instance.started', startPayload)
    return row
  }

  function startTurn(row, runId) {
    row.interrupted = false
    row.interruptedRunId = undefined
    if (runId) row.runId = runId
    row.state = 'working'
    row.reason = 'running'
    const payload = { metadata: cleanMetadata(row.metadata) }
    if (row.runId) payload.turn_id = row.runId
    send(row, 'turn.started', payload)
  }

  function resolveRawKey(rawKey) {
    const clean = text(rawKey)
    if (!clean) return undefined
    if (active.has(clean)) return clean
    if (aliases.has(clean)) return aliases.get(clean)
    return clean
  }

  function closeChannel() {
    const conn = channel
    channel = undefined
    return conn?.close()
  }

  if (typeof options.onCleanup === 'function') {
    options.onCleanup(() => {
      active.clear()
      return closeChannel()
    })
  }

  function safely(fn) {
    return (event, ctx) => {
      if (silenced) return undefined
      try {
        fn(event, ctx)
      } catch {
        // Fail-closed hooks (before_agent_run / before_tool_call) must never throw or return non-undefined.
      }
      return undefined
    }
  }

  api.on('gateway_start', () => {
    silenced = true
    active.clear()
    void closeChannel()
    return undefined
  })

  api.on('session_start', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    ensureSession(key, event, ctx)
  }))

  api.on('before_agent_run', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = ensureSession(key, event, ctx)
    if (!row) return
    startTurn(row, text(ctx?.runId ?? event?.runId, 128))
  }))

  api.on('model_call_started', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = ensureSession(key, event, ctx)
    if (!row) return
    const runId = text(event?.runId ?? ctx?.runId, 128)
    if (row.state !== 'working') {
      startTurn(row, runId)
      return
    }
    const payload = { metadata: cleanMetadata(row.metadata) }
    if (runId ?? row.runId) payload.turn_id = runId ?? row.runId
    send(row, 'turn.activity', payload)
  }))

  api.on('subagent_spawned', safely((event, ctx) => {
    const childKey = resolveRawKey(event?.childSessionKey ?? event?.targetSessionKey ?? ctx?.childSessionKey)
    if (!childKey) return
    const parentKey = resolveRawKey(
      ctx?.requesterSessionKey ??
      event?.requesterSessionKey ??
      event?.parentSessionKey ??
      event?.requester?.sessionKey,
    )
    const childId = instanceIdFor(childKey)
    const parentId = parentKey ? instanceIdFor(parentKey) : undefined
    const parentRow = parentKey ? active.get(parentKey) : undefined
    const topology = parentId && parentId !== childId
      ? { parent_instance_id: parentId, link_confidence: 'explicit', role: 'subagent' }
      : { role: 'subagent' }

    const row = ensureSession(childKey, event, ctx, {
      topology,
      cwd: parentRow?.metadata.cwd ?? defaultCwd,
      workspace_root: parentRow?.metadata.workspace_root,
      title: text(event?.label, 512) ?? text(event?.agentId, 512),
      model: formatModel(event?.resolvedProvider, event?.resolvedModel),
    })
    if (!row) return
    if (row.state !== 'working') {
      startTurn(row, text(event?.runId ?? ctx?.runId, 128))
    }
  }))

  api.on('subagent_ended', safely((event, ctx) => {
    const childKey = resolveRawKey(event?.targetSessionKey ?? event?.childSessionKey ?? ctx?.childSessionKey)
    if (!childKey) return
    const row = active.get(childKey)
    if (!row) return
    active.delete(childKey)
    row.compacting = false
    row.runId = undefined

    const outcome = text(event?.outcome)
    const reason = text(event?.reason)
    if (outcome === 'error' || outcome === 'timeout' || Boolean(event?.error)) {
      const kind = classifyErrorKind(event?.error, outcome)
      row.state = 'error'
      row.reason = kind
      send(row, 'error.occurred', { kind, fatal: true })
      return
    }

    const endReason = (
      outcome === 'killed' || outcome === 'cancelled' ||
      reason === 'cancelled' || reason === 'aborted' || reason === 'deleted'
    ) ? 'cancelled' : 'exited'
    send(row, 'instance.ended', { reason: endReason })
  }))

  api.on('before_tool_call', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = ensureSession(key, event, ctx)
    if (!row) return
    const toolName = text(event?.toolName ?? ctx?.toolName, 128)
    if (row.state !== 'working') {
      row.state = 'working'
      row.reason = 'running'
      const startPayload = { metadata: cleanMetadata(row.metadata) }
      if (text(event?.runId ?? ctx?.runId, 128)) startPayload.turn_id = text(event?.runId ?? ctx?.runId, 128)
      send(row, 'turn.started', startPayload)
    }
    const payload = {}
    if (toolName) payload.tool_name = toolName
    if (row.runId) payload.turn_id = row.runId
    send(row, 'turn.activity', payload)
  }))

  api.on('after_tool_call', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = active.get(key)
    if (!row || row.state !== 'working') return
    const toolName = text(event?.toolName ?? ctx?.toolName, 128)
    const payload = {}
    if (toolName) payload.tool_name = toolName
    if (row.runId) payload.turn_id = row.runId
    send(row, 'turn.activity', payload)
  }))

  api.on('before_compaction', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = ensureSession(key, event, ctx)
    if (!row || row.compacting) return
    row.compacting = true
    send(row, 'compact.started', {})
  }))

  api.on('after_compaction', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = active.get(key)
    if (!row || !row.compacting) return
    row.compacting = false
    send(row, 'compact.ended', {})
  }))

  api.on('run_stopped', safely((event, ctx) => {
    const targets = new Set()
    const directKey = resolveKey(event, ctx)
    if (directKey && active.has(directKey)) targets.add(active.get(directKey))

    if (Array.isArray(event?.sessions)) {
      for (const entry of event.sessions) {
        const key = resolveKey(entry, entry)
        if (key && active.has(key)) targets.add(active.get(key))
      }
    }
    const stoppedRunIds = new Set(Array.isArray(event?.runIds) ? event.runIds.filter(Boolean) : [])
    if (stoppedRunIds.size > 0) {
      for (const row of active.values()) {
        if (row.runId && stoppedRunIds.has(row.runId)) targets.add(row)
      }
    }

    for (const row of targets) {
      const turnId = row.runId
      row.interrupted = true
      row.interruptedRunId = turnId
      row.runId = undefined
      row.compacting = false
      row.state = 'idle'
      row.reason = 'user_interrupted'
      const payload = {}
      if (turnId) payload.turn_id = turnId
      send(row, 'turn.interrupted', payload)
    }
  }))

  api.on('agent_end', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = active.get(key)
    if (!row) return
    updateRowMetadata(row, event, ctx)

    const runId = text(event?.runId ?? ctx?.runId, 128) ?? row.runId
    const wasStopped = row.interrupted && (!runId || !row.interruptedRunId || runId === row.interruptedRunId)
    if (wasStopped) {
      row.interrupted = false
      row.interruptedRunId = undefined
      return
    }

    row.compacting = false
    row.runId = undefined
    if (event?.aborted === true) {
      row.state = 'idle'
      row.reason = 'user_interrupted'
      const payload = {}
      if (runId) payload.turn_id = runId
      send(row, 'turn.interrupted', payload)
      return
    }

    if (event?.success === false || (event?.success !== true && Boolean(event?.error))) {
      const kind = classifyErrorKind(event?.error)
      row.state = 'error'
      row.reason = kind
      send(row, 'error.occurred', { kind })
      return
    }

    row.state = 'finished'
    row.reason = 'turn_completed'
    const payload = { skip_classifier: true, metadata: cleanMetadata(row.metadata) }
    if (runId) payload.turn_id = runId
    send(row, 'turn.ended', payload)
  }))

  api.on('session_end', safely((event, ctx) => {
    const key = resolveKey(event, ctx)
    if (!key) return
    const row = active.get(key)
    if (!row) return
    active.delete(key)
    const endReason = event?.reason === 'deleted' ? 'cancelled' : 'exited'
    send(row, 'instance.ended', { reason: endReason })
    if (active.size === 0 && (event?.reason === 'shutdown' || event?.reason === 'restart')) {
      void closeChannel()
    }
  }))
}
