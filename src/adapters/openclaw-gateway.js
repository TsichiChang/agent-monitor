import { execFile } from 'node:child_process'
import { existsSync, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseJson5 } from '../setup/json5.js'
import {
  clearGatewayStatus,
  loadActiveGatewayObserver,
  OPENCLAW_GATEWAY_CLIENT_PROFILE,
  readNoSymlinkFile,
  resolveGatewayObserverPaths,
  resolveOpenClawConfigPaths,
  signDeviceChallenge,
  writePairingRequiredStatus,
} from '../setup/openclaw-gateway-state.js'
import { createPersistent } from '../transport.js'
import {
  classifyOpenClawErrorKind,
  cleanOpenClawMetadata,
  formatOpenClawModel,
  OPENCLAW_HARNESS,
  OPENCLAW_RUNTIME_EXECUTABLES,
  OPENCLAW_VALUE_FLAGS,
  openClawInstanceId,
} from './openclaw-shared.js'
import { isMonitorDisabled, scopedId, text } from './shared.js'

const execFileAsync = promisify(execFile)

const DEFAULT_PORT = 18789
const DEV_PROFILE_PORT = 19001
const DEFAULT_RECONNECT_MIN_MS = 250
const DEFAULT_RECONNECT_MAX_MS = 5000
const DEFAULT_PAIRING_RETRY_MS = 60_000
const DEFAULT_PROCESS_REFRESH_MS = 5000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PS_ENV = { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }

const NON_TUI_CHANNELS = new Set([
  'telegram', 'discord', 'slack', 'whatsapp', 'signal', 'imessage',
  'webchat', 'cron', 'heartbeat', 'irc', 'matrix', 'line', 'feishu',
  'lark', 'dingtalk', 'wecom', 'teams', 'msteams', 'googlechat', 'webhook',
])

const NON_TUI_CREATED_VIA = new Set(['channel', 'cron', 'talk', 'internal'])
const NON_TUI_KEY_SEGMENT_RE = /(?:^|:)(?:cron|heartbeat|webchat|telegram|discord|slack|whatsapp|signal|imessage|feishu|lark|dingtalk|wecom|line|matrix|irc|teams|msteams|googlechat|webhook|channel)(?::|$)/i

function isLoopbackWsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function astToJs(node) {
  if (!node || typeof node !== 'object') return undefined
  if (node.type === 'string' || node.type === 'primitive') return node.value
  if (node.type === 'array') return node.elements.map(el => astToJs(el.value))
  if (node.type === 'object') {
    const obj = Object.create(null)
    for (const prop of node.properties) {
      if (FORBIDDEN_KEYS.has(prop.key)) continue
      obj[prop.key] = astToJs(prop.value)
    }
    return obj
  }
  return undefined
}

function substituteEnv(raw, env) {
  if (typeof raw !== 'string') return undefined
  const replaced = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    const val = env?.[name]
    return typeof val === 'string' ? val : ''
  })
  return replaced.trim() ? replaced : undefined
}

function parsePort(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10)
    if (parsed >= 1 && parsed <= 65535) return parsed
  }
  return undefined
}

async function resolveLocalGatewayConnection({ homeDir, env, gatewayUrl }) {
  if (gatewayUrl !== undefined) {
    if (!isLoopbackWsUrl(gatewayUrl)) return null
  }

  const envUrl = env?.OPENCLAW_GATEWAY_URL?.trim()
  if (envUrl && !isLoopbackWsUrl(envUrl)) return null

  const { configPath, profile } = resolveOpenClawConfigPaths({ homeDir, env })
  let configObj = null
  const read = await readNoSymlinkFile(configPath)
  if (read.exists) {
    if (!read.ok) return null
    const parsed = parseJson5(read.content)
    if (!parsed.ok || parsed.value.type !== 'object') return null
    configObj = astToJs(parsed.value)
  }

  const gateway = configObj?.gateway && typeof configObj.gateway === 'object' ? configObj.gateway : {}
  if (gateway.mode === 'remote') return null

  let url
  if (gatewayUrl !== undefined) {
    url = gatewayUrl
  } else if (envUrl) {
    url = envUrl
  } else {
    const port =
      parsePort(env?.OPENCLAW_GATEWAY_PORT) ??
      parsePort(gateway.port) ??
      (profile === 'dev' ? DEV_PROFILE_PORT : DEFAULT_PORT)
    const scheme = gateway.tls?.enabled === true ? 'wss' : 'ws'
    url = `${scheme}://127.0.0.1:${port}`
  }

  if (!isLoopbackWsUrl(url)) return null

  const authCfg = gateway.auth && typeof gateway.auth === 'object' ? gateway.auth : {}
  const authMode = typeof authCfg.mode === 'string' ? authCfg.mode.toLowerCase() : undefined

  let auth
  let signingToken = ''
  if (authMode !== 'none') {
    const tokenFromCfg = substituteEnv(authCfg.token, env)
    const passwordFromCfg = substituteEnv(authCfg.password, env)
    const envToken = typeof env?.OPENCLAW_GATEWAY_TOKEN === 'string' && env.OPENCLAW_GATEWAY_TOKEN.trim()
      ? env.OPENCLAW_GATEWAY_TOKEN
      : undefined
    const envPassword = typeof env?.OPENCLAW_GATEWAY_PASSWORD === 'string' && env.OPENCLAW_GATEWAY_PASSWORD.trim()
      ? env.OPENCLAW_GATEWAY_PASSWORD
      : undefined

    if (authMode === 'password') {
      const password = passwordFromCfg ?? envPassword
      if (password) {
        auth = { password }
        signingToken = password
      }
    } else {
      const token = tokenFromCfg ?? envToken
      if (token) {
        auth = { token }
        signingToken = token
      } else {
        const password = passwordFromCfg ?? envPassword
        if (password) {
          auth = { password }
          signingToken = password
        }
      }
    }
  }

  return { url, auth, signingToken }
}

function isActiveTuiPresence(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.reason === 'disconnect' || entry.offline === true || entry.connected === false) return false
  const mode = typeof entry.mode === 'string' ? entry.mode.toLowerCase() : ''
  const clientId = typeof entry.clientId === 'string' ? entry.clientId.toLowerCase() : ''
  const host = typeof entry.host === 'string' ? entry.host.toLowerCase() : ''
  return mode === 'tui' || clientId === 'openclaw-tui' || host === 'openclaw-tui'
}

function isExcludedNonTuiSession(sessionKey, row) {
  if (!text(sessionKey)) return true
  if (NON_TUI_KEY_SEGMENT_RE.test(sessionKey)) return true
  if (!row || typeof row !== 'object') return false
  if (row.isBackground === true || row.isHeartbeat === true || row.isDock === true) return true
  const createdVia = typeof row.createdVia === 'string' ? row.createdVia.toLowerCase() : ''
  if (NON_TUI_CREATED_VIA.has(createdVia)) return true
  const channel = typeof row.channel === 'string' ? row.channel.trim().toLowerCase() : ''
  if (channel && channel !== 'tui' && (NON_TUI_CHANNELS.has(channel) || channel !== 'local')) return true
  return false
}

function extractPresenceSessionKeys(entry) {
  const keys = []
  if (Array.isArray(entry.watchedSessions)) {
    for (const k of entry.watchedSessions) {
      if (text(k)) keys.push(k.trim())
    }
  }
  if (Array.isArray(entry.sessionKeys)) {
    for (const k of entry.sessionKeys) {
      if (text(k)) keys.push(k.trim())
    }
  }
  if (text(entry.sessionKey)) keys.push(entry.sessionKey.trim())
  return [...new Set(keys)]
}

function extractRowMetadata(row) {
  if (!row || typeof row !== 'object') return {}
  const title = text(row.label ?? row.autoLabel ?? row.displayName ?? row.derivedTitle)
  const model = formatOpenClawModel(row.modelProvider, row.activeModel ?? row.model)
  const cwd = text(row.execCwd ?? row.cwd ?? row.spawnedCwd ?? row.workspaceDir ?? row.spawnedWorkspaceDir)
  const workspace_root = text(
    row.worktree?.repoRoot ?? row.workspaceDir ?? row.spawnedWorkspaceDir ?? row.execCwd ?? row.cwd,
  )
  return cleanOpenClawMetadata({ title, model, cwd, workspace_root })
}

function mergeRowMetadata(row, incoming) {
  let changed = false
  for (const [k, v] of Object.entries(incoming)) {
    if (v !== undefined && row.metadata[k] !== v) {
      row.metadata[k] = v
      changed = true
    }
  }
  return changed
}

function mapBootstrapRowState(row) {
  if (row?.hasActiveRun === true || row?.status === 'running' || row?.status === 'queued') {
    return { state: 'working', reason: 'running' }
  }
  if (row?.status === 'failed' || row?.status === 'timeout' || row?.lastRunError) {
    return { state: 'error', reason: classifyOpenClawErrorKind(row.lastRunError, row.status) }
  }
  if (row?.status === 'interrupted' || row?.status === 'killed' || row?.abortedLastRun === true) {
    return { state: 'idle', reason: 'user_interrupted' }
  }
  if (row?.status === 'done') {
    return { state: 'finished', reason: 'turn_completed' }
  }
  return { state: 'idle', reason: 'initialized' }
}

function detectPairingRequired(error) {
  if (!error || typeof error !== 'object') return null
  const code = typeof error.code === 'string' ? error.code : ''
  const detailCode = typeof error.details?.code === 'string' ? error.details.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  const isPairing = code === 'NOT_PAIRED' ||
    detailCode === 'PAIRING_REQUIRED' ||
    /pairing required/i.test(message)
  if (!isPairing) return null
  const rawReqId = typeof error.details?.requestId === 'string'
    ? error.details.requestId
    : /\brequestId\s*[:=]\s*([A-Za-z0-9._:-]{1,128})/i.exec(message)?.[1]
  return { requestId: rawReqId }
}

function tokenizeCommandLine(raw) {
  if (typeof raw !== 'string') return []
  const tokens = []
  let current = ''
  let quote = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[++i]
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (ch === '\\' && i + 1 < raw.length) {
      current += raw[++i]
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function parseOpenClawTuiProcess(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.stat === 'string' && entry.stat.startsWith('Z')) return null
  const pid = entry.pid
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return null
  const startedAt = typeof entry.started_at === 'string' && Number.isFinite(Date.parse(entry.started_at))
    ? entry.started_at
    : undefined
  if (!startedAt) return null

  const argv = Array.isArray(entry.argv)
    ? entry.argv.filter(item => typeof item === 'string')
    : tokenizeCommandLine(entry.args ?? entry.command ?? '')
  if (argv.length === 0) return null

  let idx = 0
  if (basename(argv[0]).toLowerCase() === 'env') {
    idx = 1
    while (idx < argv.length && (argv[idx].startsWith('-') || argv[idx].includes('='))) idx++
  }
  if (idx >= argv.length) return null

  const bin = basename(argv[idx]).toLowerCase()
  let startIndex
  if (bin === 'openclaw' || bin === 'openclaw.mjs' || bin === 'openclaw.js') {
    startIndex = idx + 1
  } else if (OPENCLAW_RUNTIME_EXECUTABLES.has(bin)) {
    let cursor = idx + 1
    while (cursor < argv.length && argv[cursor].startsWith('-')) cursor++
    if (cursor >= argv.length) return null
    const script = argv[cursor]
    const scriptBase = basename(script).toLowerCase()
    const isOpenClawScript = scriptBase === 'openclaw' ||
      scriptBase === 'openclaw.mjs' ||
      scriptBase === 'openclaw.js' ||
      /(?:^|\/)openclaw(?:\/|$)/i.test(script)
    if (!isOpenClawScript) return null
    startIndex = cursor + 1
  } else {
    return null
  }

  let subcommand
  let hasLocal = false
  let sessionFlag
  let agentFlag
  let expectFlag

  for (let i = startIndex; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (expectFlag) {
      if (expectFlag === '--session') sessionFlag = text(token)
      else if (expectFlag === '--agent') agentFlag = text(token)
      expectFlag = undefined
      continue
    }
    if (token.startsWith('-')) {
      if (token === '--local' || token === '--local=true' || token === '--local=1') {
        hasLocal = true
      } else if (token === '--no-local' || token === '--local=false' || token === '--local=0') {
        hasLocal = false
      } else if (token.startsWith('--session=')) {
        sessionFlag = text(token.slice('--session='.length))
      } else if (token.startsWith('--agent=')) {
        agentFlag = text(token.slice('--agent='.length))
      } else if (OPENCLAW_VALUE_FLAGS.has(token)) {
        expectFlag = token
      }
      continue
    }
    if (subcommand === undefined) {
      subcommand = token
    }
  }

  if (subcommand !== 'tui' || hasLocal) return null

  return {
    pid,
    started_at: startedAt,
    sessionFlag,
    agentFlag,
  }
}

const PS_LINE_RE = /^\s*(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+([\s\S]+)$/

export async function listLocalProcessesDefault() {
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,stat=,lstart=,args='], {
      env: PS_ENV,
      encoding: 'utf8',
      timeout: 800,
      maxBuffer: 2 * 1024 * 1024,
    })
    const results = []
    for (const line of stdout.split('\n')) {
      const match = PS_LINE_RE.exec(line)
      if (!match) continue
      const pid = Number.parseInt(match[1], 10)
      const stat = match[2]
      if (stat.startsWith('Z')) continue
      const ms = Date.parse(match[3] + ' UTC')
      if (!Number.isFinite(ms)) continue
      results.push({
        pid,
        stat,
        started_at: new Date(ms).toISOString(),
        args: match[4].trim(),
      })
    }
    return results
  } catch {
    return []
  }
}

function sessionAgentId(sessionKey, row) {
  if (text(row?.agentId)) return row.agentId.trim()
  const match = /^agent:([^:]+):/.exec(sessionKey)
  return match?.[1]
}

function sessionFlagMatches(proc, sessionKey, agentId) {
  if (!proc.sessionFlag) return false
  if (proc.sessionFlag === sessionKey) return true
  const match = /^agent:([^:]+):(.+)$/.exec(sessionKey)
  if (!match) return false
  const [, keyAgent, suffix] = match
  if (proc.sessionFlag !== suffix) return false
  if (proc.agentFlag && proc.agentFlag !== keyAgent && proc.agentFlag !== agentId) return false
  return true
}

function resolveDeterministicProcesses(rootSessions, rawProcesses) {
  const tuiProcesses = (Array.isArray(rawProcesses) ? rawProcesses : [])
    .map(parseOpenClawTuiProcess)
    .filter(Boolean)

  const byPid = new Map(tuiProcesses.map(proc => [proc.pid, proc]))
  const assigned = new Map() // sessionKey -> proc
  const claimedPids = new Set()
  const explicitlyAmbiguous = new Set()

  // Rule 1: explicit presence PID binding
  for (const session of rootSessions) {
    const pidSet = new Set()
    for (const entry of session.presenceEntries) {
      const rawPid = entry.pid ?? entry.clientPid ?? entry.process?.pid
      if (Number.isSafeInteger(rawPid) && byPid.has(rawPid)) {
        pidSet.add(rawPid)
      }
    }
    if (pidSet.size === 1) {
      const [pid] = pidSet
      const otherClaimed = rootSessions.some(other =>
        other.key !== session.key &&
        other.presenceEntries.some(e => (e.pid ?? e.clientPid ?? e.process?.pid) === pid),
      )
      if (!otherClaimed && !claimedPids.has(pid)) {
        assigned.set(session.key, byPid.get(pid))
        claimedPids.add(pid)
      } else {
        explicitlyAmbiguous.add(session.key)
      }
    } else if (pidSet.size > 1) {
      explicitlyAmbiguous.add(session.key)
    }
  }

  // Rule 2: unique CLI --session flag match
  const remainingAfterPresence = rootSessions.filter(s => !assigned.has(s.key) && !explicitlyAmbiguous.has(s.key))
  const candidatesBySession = new Map()
  const sessionsByPid = new Map()
  for (const session of remainingAfterPresence) {
    const matches = tuiProcesses.filter(proc =>
      !claimedPids.has(proc.pid) && sessionFlagMatches(proc, session.key, session.agentId),
    )
    if (matches.length > 0) {
      candidatesBySession.set(session.key, matches)
      for (const proc of matches) {
        let list = sessionsByPid.get(proc.pid)
        if (!list) {
          list = []
          sessionsByPid.set(proc.pid, list)
        }
        list.push(session.key)
      }
    }
  }
  for (const [sessionKey, matches] of candidatesBySession) {
    if (matches.length === 1 && sessionsByPid.get(matches[0].pid)?.length === 1) {
      assigned.set(sessionKey, matches[0])
      claimedPids.add(matches[0].pid)
    } else {
      explicitlyAmbiguous.add(sessionKey)
    }
  }

  // Rule 3: unique CLI --agent flag match (without --session)
  const remainingAfterSessionFlag = rootSessions.filter(s => !assigned.has(s.key) && !explicitlyAmbiguous.has(s.key))
  const agentBuckets = new Map()
  for (const session of remainingAfterSessionFlag) {
    if (!session.agentId) continue
    let list = agentBuckets.get(session.agentId)
    if (!list) {
      list = []
      agentBuckets.set(session.agentId, list)
    }
    list.push(session)
  }
  for (const [agentId, sessionsForAgent] of agentBuckets) {
    const procs = tuiProcesses.filter(proc =>
      !claimedPids.has(proc.pid) && !proc.sessionFlag && proc.agentFlag === agentId,
    )
    if (procs.length === 1 && sessionsForAgent.length === 1) {
      assigned.set(sessionsForAgent[0].key, procs[0])
      claimedPids.add(procs[0].pid)
    } else if (procs.length > 0) {
      for (const s of sessionsForAgent) explicitlyAmbiguous.add(s.key)
    }
  }

  // Rule 4: single live default openclaw tui process with single active root TUI session
  if (tuiProcesses.length === 1 && rootSessions.length === 1) {
    const [onlySession] = rootSessions
    const [onlyProc] = tuiProcesses
    if (!assigned.has(onlySession.key) && !explicitlyAmbiguous.has(onlySession.key)) {
      const sessionConflict = Boolean(onlyProc.sessionFlag && !sessionFlagMatches(onlyProc, onlySession.key, onlySession.agentId))
      const agentConflict = Boolean(onlyProc.agentFlag && onlySession.agentId && onlyProc.agentFlag !== onlySession.agentId)
      if (!sessionConflict && !agentConflict) {
        assigned.set(onlySession.key, onlyProc)
      }
    }
  }

  return assigned
}

function mapApprovalResolution(decision) {
  const raw = typeof decision === 'string' ? decision.toLowerCase() : ''
  if (raw === 'allow-once' || raw === 'allow-always' || raw === 'approved' || raw === 'allow') return 'approved'
  if (raw === 'deny' || raw === 'denied' || raw === 'reject' || raw === 'rejected') return 'denied'
  if (raw === 'answered') return 'answered'
  if (raw === 'expired' || raw === 'timeout' || raw === 'cancelled' || raw === 'canceled' || raw === 'aborted' || raw === 'dismissed') {
    return 'dismissed'
  }
  return 'unknown'
}

export async function watchOpenClawGateway({
  path: socketPath,
  signal,
  homeDir,
  env = process.env,
  gatewayUrl,
  listLocalProcesses = listLocalProcessesDefault,
  WebSocket: WebSocketCtor = globalThis.WebSocket,
  now = Date.now,
  pairingRetryMs = DEFAULT_PAIRING_RETRY_MS,
  reconnectMinMs = DEFAULT_RECONNECT_MIN_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  processRefreshMs = DEFAULT_PROCESS_REFRESH_MS,
} = {}) {
  if (signal?.aborted || isMonitorDisabled(env)) return

  const resolvedHome = resolve(homeDir ?? env?.HOME ?? homedir())
  const { dir: observerDir } = resolveGatewayObserverPaths({ homeDir: resolvedHome })
  const agentMonitorDir = dirname(observerDir)
  const nowIso = () => new Date(now()).toISOString()

  let activeRunner = null
  let currentDeviceId = null
  const dirWatchers = new Map() // dirPath -> FSWatcher
  let reconcileTimer = null
  let reconciling = false
  let pendingReconcile = false

  function createClientRunner(identity) {
    let stopped = false
    let ws = null
    let udsChannel = null
    let configDirWatcher = null
    let reconnectTimer = null
    let processTimer = null
    let tickTimer = null
    let reconnectDelay = reconnectMinMs
    let reqCounter = 0
    let connected = false
    let bootstrapped = false
    let hasBootstrappedOnce = false
    let pairingPaused = false
    let processRefreshGen = 0
    let sessionsListInFlight = false
    let sessionsListPending = false
    let deviceToken
    let sessionDefaults
    let tickIntervalMs = 15000

    const pendingRequests = new Map() // id -> { resolve, reject }
    const knownSessions = new Map() // sessionKey -> SessionRow
    const tracked = new Map() // sessionKey -> row
    const runToSession = new Map() // runId -> sessionKey
    const approvalsById = new Map() // approvalId -> { sessionKey, blockerId, runId, timer }
    let latestPresence = []
    let activeRootBindings = new Map() // rootKey -> PresenceEntry[]

    const source = {
      harness: OPENCLAW_HARNESS,
      source_kind: 'daemon',
      adapter_id: scopedId('openclaw-gateway:', identity.device.id.slice(0, 16)),
    }

    function buildSnapshot(row) {
      const blockers = Array.from(row.blockers.values())
      let primary_state = row.state
      let reason = row.reason
      if (blockers.length > 0) {
        primary_state = 'waiting_input'
        reason = blockers[0].kind
      } else if (row.compacting) {
        primary_state = 'working'
        reason = 'compacting'
      }
      const payload = {
        primary_state,
        reason,
        lifecycle: 'alive',
        pending_blockers: blockers,
        blind_spots: [],
        metadata: cleanOpenClawMetadata(row.metadata),
      }
      if (row.process) payload.process = { ...row.process }
      if (row.topology) payload.topology = { ...row.topology }
      return {
        type: 'state.snapshot',
        instance_id: row.instance_id,
        occurred_at: row.occurred_at,
        payload,
      }
    }

    function ensureUdsChannel(initialSyncReason = 'bootstrap') {
      if (stopped || !bootstrapped) return undefined
      if (!udsChannel) {
        udsChannel = createPersistent(source, {
          path: socketPath,
          syncBatch: () => ({
            snapshots: Array.from(tracked.values(), buildSnapshot),
            scope: 'full',
          }),
          defaultBlindSpots: [],
          initialSyncReason,
        })
      }
      return udsChannel
    }

    function closeUdsChannel() {
      const conn = udsChannel
      udsChannel = null
      if (conn) void conn.close()
    }

    function closeConfigDirWatcher() {
      if (configDirWatcher) {
        try { configDirWatcher.close() } catch {}
        configDirWatcher = null
      }
    }

    function attachConfigDirWatcher() {
      if (stopped || configDirWatcher) return
      const { configPath } = resolveOpenClawConfigPaths({ homeDir: resolvedHome, env })
      const configDir = dirname(configPath)
      if (!existsSync(configDir)) return
      try {
        const watcher = fsWatch(configDir, { persistent: false }, () => {
          if (stopped || connected || ws || pairingPaused) return
          reconnectDelay = reconnectMinMs
          scheduleReconnect(20)
        })
        watcher.on('error', () => {
          closeConfigDirWatcher()
        })
        configDirWatcher = watcher
      } catch {
        // Best-effort config watcher; backoff timer still retries cleanly.
      }
    }

    function emit(row, type, payload = {}) {
      if (stopped || !bootstrapped) return
      const conn = ensureUdsChannel()
      if (!conn) return
      row.occurred_at = nowIso()
      conn.send({
        type,
        instance_id: row.instance_id,
        occurred_at: row.occurred_at,
        payload,
      })
    }

    function clearTimer(ref) {
      if (ref) clearTimeout(ref)
      return null
    }

    function clearAllApprovalTimers() {
      for (const entry of approvalsById.values()) {
        if (entry.timer) clearTimeout(entry.timer)
      }
      approvalsById.clear()
    }

    function clearApprovalsForRun(row, runId, resolution = 'dismissed') {
      if (!row || !row.blockers.size) return
      const toClear = []
      for (const [approvalId, info] of approvalsById) {
        if (info.sessionKey !== row.key) continue
        if (runId && info.runId && info.runId !== runId) continue
        toClear.push([approvalId, info])
      }
      for (const [approvalId, info] of toClear) {
        if (info.timer) clearTimeout(info.timer)
        approvalsById.delete(approvalId)
        if (row.blockers.delete(info.blockerId)) {
          emit(row, 'hitl.resolved', {
            blocker_id: info.blockerId,
            kind: 'permission_approval',
            resolution,
          })
        }
      }
    }

    function scheduleProcessRefresh() {
      processTimer = clearTimer(processTimer)
      if (stopped || !connected || activeRootBindings.size === 0) return
      processTimer = setTimeout(async () => {
        processTimer = null
        if (stopped || !connected) return
        await refreshProcessBindings()
        scheduleProcessRefresh()
      }, processRefreshMs).unref()
    }

    function resetTickWatchdog() {
      tickTimer = clearTimer(tickTimer)
      if (stopped || !connected) return
      const deadline = Math.max(30_000, tickIntervalMs * 2.5)
      tickTimer = setTimeout(() => {
        tickTimer = null
        if (!stopped && ws) {
          try { ws.close() } catch {}
        }
      }, deadline).unref()
    }

    function computeActiveRootBindings() {
      const bindings = new Map()
      const tuiEntries = latestPresence.filter(isActiveTuiPresence)
      if (tuiEntries.length === 0) return bindings

      const fallbackEntries = []
      for (const entry of tuiEntries) {
        const keys = extractPresenceSessionKeys(entry)
        if (keys.length === 0) {
          fallbackEntries.push(entry)
          continue
        }
        for (const key of keys) {
          const row = knownSessions.get(key)
          if (isExcludedNonTuiSession(key, row)) continue
          let list = bindings.get(key)
          if (!list) {
            list = []
            bindings.set(key, list)
          }
          list.push(entry)
        }
      }

      if (fallbackEntries.length > 0) {
        let fallbackKey = sessionDefaults?.mainSessionKey
        if (fallbackKey && isExcludedNonTuiSession(fallbackKey, knownSessions.get(fallbackKey))) {
          fallbackKey = undefined
        }
        if (!fallbackKey) {
          for (const [key, row] of knownSessions) {
            if (!isExcludedNonTuiSession(key, row) && row?.isMain && !row.spawnedBy && !row.parentSessionKey) {
              fallbackKey = key
              break
            }
          }
        }
        if (fallbackKey) {
          let list = bindings.get(fallbackKey)
          if (!list) {
            list = []
            bindings.set(fallbackKey, list)
          }
          list.push(...fallbackEntries)
        }
      }

      return bindings
    }

    function findRootAncestor(key) {
      const visited = new Set()
      let current = key
      while (current && !visited.has(current)) {
        visited.add(current)
        if (activeRootBindings.has(current)) return current
        const meta = knownSessions.get(current)
        const trackedRow = tracked.get(current)
        const parent = meta?.spawnedBy ?? meta?.parentSessionKey ?? trackedRow?.parentKey
        if (!parent || parent === current) return null
        current = parent
      }
      return null
    }

    function upsertTrackedSession(key, sessionRow, { parentKey, emitStart = true, occurredAt } = {}) {
      let existing = tracked.get(key)
      const metadata = extractRowMetadata(sessionRow)
      const parentId = parentKey ? openClawInstanceId(parentKey) : undefined
      const instance_id = openClawInstanceId(key)
      if (!instance_id) return null

      if (existing) {
        const metaChanged = mergeRowMetadata(existing, metadata)
        if (parentKey && !existing.parentKey && parentId && parentId !== instance_id) {
          existing.parentKey = parentKey
          existing.topology = {
            parent_instance_id: parentId,
            link_confidence: 'explicit',
            role: 'subagent',
          }
          emit(existing, 'topology.linked', { ...existing.topology })
        }
        if (metaChanged && emitStart && bootstrapped) {
          emit(existing, 'state.snapshot', buildSnapshot(existing).payload)
        }
        return existing
      }

      const initial = mapBootstrapRowState(sessionRow)
      const topology = parentId && parentId !== instance_id
        ? { parent_instance_id: parentId, link_confidence: 'explicit', role: 'subagent' }
        : undefined

      const parentRow = parentKey ? tracked.get(parentKey) : undefined
      const mergedMetadata = cleanOpenClawMetadata({
        cwd: metadata.cwd ?? parentRow?.metadata.cwd,
        workspace_root: metadata.workspace_root ?? parentRow?.metadata.workspace_root,
        title: metadata.title,
        model: metadata.model,
      })

      existing = {
        key,
        instance_id,
        agentId: sessionAgentId(key, sessionRow),
        parentKey,
        topology,
        occurred_at: occurredAt ?? nowIso(),
        state: initial.state,
        reason: initial.reason,
        compacting: false,
        runId: sessionRow?.lastRunId,
        terminalRunId: undefined,
        process: undefined,
        hadBoundProcess: false,
        blockers: new Map(),
        metadata: mergedMetadata,
      }
      tracked.set(key, existing)

      if (emitStart && bootstrapped) {
        if (existing.state === 'idle' && existing.reason === 'initialized' && existing.blockers.size === 0) {
          const payload = {
            initial_reason: 'initialized',
            metadata: cleanOpenClawMetadata(existing.metadata),
            blind_spots: [],
          }
          if (existing.process) payload.process = { ...existing.process }
          if (existing.topology) payload.topology = { ...existing.topology }
          emit(existing, 'instance.started', payload)
        } else {
          emit(existing, 'state.snapshot', buildSnapshot(existing).payload)
        }
      }
      return existing
    }

    async function refreshProcessBindings({ emitChanges = true } = {}) {
      const gen = ++processRefreshGen
      const rootSessions = []
      for (const [key, presenceEntries] of activeRootBindings) {
        const row = tracked.get(key)
        if (!row) continue
        rootSessions.push({
          key,
          agentId: row.agentId ?? sessionAgentId(key, knownSessions.get(key)),
          presenceEntries,
        })
      }

      if (rootSessions.length === 0) return

      let rawProcesses = []
      try {
        rawProcesses = await listLocalProcesses()
      } catch {
        rawProcesses = []
      }
      if (stopped || !connected || gen !== processRefreshGen) return

      const resolved = resolveDeterministicProcesses(rootSessions, rawProcesses)
      for (const session of rootSessions) {
        const row = tracked.get(session.key)
        if (!row) continue
        const matched = resolved.get(session.key)
        let nextProcess
        if (matched) {
          nextProcess = { pid: matched.pid, started_at: matched.started_at, shared: false }
          row.hadBoundProcess = true
        } else if (row.hadBoundProcess && row.process) {
          // Previously bound to a unique PID and now ambiguous: flip shared=true so
          // MonitorCore overrides the stale exclusive fingerprint and AgentDeck degrades to read-only.
          nextProcess = { ...row.process, shared: true }
        } else {
          nextProcess = undefined
        }

        const changed = (row.process?.pid !== nextProcess?.pid) ||
          (row.process?.started_at !== nextProcess?.started_at) ||
          (row.process?.shared !== nextProcess?.shared)

        row.process = nextProcess
        if (changed && emitChanges && bootstrapped) {
          emit(row, 'state.snapshot', buildSnapshot(row).payload)
        }
      }
    }

    async function fetchSessionsList() {
      try {
        return await sendRequest('sessions.list', {
          includeDerivedTitles: true,
          excludeCron: true,
          excludeDock: true,
        })
      } catch {
        if (stopped || !connected) return null
        return await sendRequest('sessions.list', {})
      }
    }

    async function refreshSessionsListForUnknownRoots() {
      if (stopped || !connected || !bootstrapped) return
      if (sessionsListInFlight) {
        sessionsListPending = true
        return
      }
      sessionsListInFlight = true
      try {
        const listRes = await fetchSessionsList()
        if (stopped || !connected || !bootstrapped) return
        const rows = Array.isArray(listRes?.sessions) ? listRes.sessions : []
        for (const row of rows) {
          if (text(row?.key)) knownSessions.set(row.key, row)
        }
        await reconcileTrackedSessions({ isBootstrap: false, allowSessionsRefresh: false })
      } catch {
        // Best-effort metadata backfill when sessions.list is unavailable.
      } finally {
        sessionsListInFlight = false
        if (sessionsListPending && !stopped && connected && bootstrapped) {
          sessionsListPending = false
          void refreshSessionsListForUnknownRoots()
        }
      }
    }

    async function reconcileTrackedSessions({ isBootstrap = false, occurredAt, allowSessionsRefresh = true } = {}) {
      activeRootBindings = computeActiveRootBindings()

      let hasUnknownRoot = false
      // Ensure all active root TUI sessions exist
      for (const rootKey of activeRootBindings.keys()) {
        if (!knownSessions.has(rootKey)) hasUnknownRoot = true
        upsertTrackedSession(rootKey, knownSessions.get(rootKey), { emitStart: !isBootstrap, occurredAt })
      }

      // Ensure subagents whose parent belongs to an active root TUI session are tracked
      for (const [key, sessionRow] of knownSessions) {
        if (activeRootBindings.has(key)) continue
        if (isExcludedNonTuiSession(key, sessionRow)) continue
        const parentKey = sessionRow?.spawnedBy ?? sessionRow?.parentSessionKey
        if (!parentKey) continue
        if (findRootAncestor(parentKey)) {
          upsertTrackedSession(key, sessionRow, { parentKey, emitStart: !isBootstrap, occurredAt })
        }
      }

      // Retire any tracked session no longer attached to an active TUI client
      const toRemove = []
      for (const [key, row] of tracked) {
        if (activeRootBindings.has(key)) continue
        if (row.parentKey && findRootAncestor(row.parentKey)) continue
        toRemove.push(row)
      }

      for (const row of toRemove) {
        clearApprovalsForRun(row, undefined, 'dismissed')
        tracked.delete(row.key)
        if (!isBootstrap && bootstrapped) {
          emit(row, 'instance.ended', { reason: 'exited' })
        }
      }

      await refreshProcessBindings({ emitChanges: !isBootstrap })
      scheduleProcessRefresh()

      if (!isBootstrap && allowSessionsRefresh && hasUnknownRoot && bootstrapped && connected) {
        void refreshSessionsListForUnknownRoots()
      }
    }

    function sendRequest(method, params = {}) {
      if (!ws || ws.readyState !== 1) return Promise.reject(new Error('WebSocket not open'))
      const id = `am-${++reqCounter}`
      const payload = JSON.stringify({ type: 'req', id, method, params })
      return new Promise((resolveReq, rejectReq) => {
        pendingRequests.set(id, { resolve: resolveReq, reject: rejectReq })
        try {
          ws.send(payload)
        } catch (err) {
          pendingRequests.delete(id)
          rejectReq(err)
        }
      })
    }

    function rejectAllPending(reason) {
      for (const entry of pendingRequests.values()) {
        entry.reject(reason)
      }
      pendingRequests.clear()
    }

    function applyApprovalRequested({ approvalId, sessionKey, runId, toolName, expiresAtMs }) {
      const targetKey = sessionKey || (runId ? runToSession.get(runId) : undefined)
      if (!targetKey) return
      const row = tracked.get(targetKey)
      if (!row) return

      const idKey = text(approvalId) ?? `anon-${now()}-${reqCounter++}`
      if (approvalsById.has(idKey)) return

      const blocker_id = scopedId('approval:', idKey, 128)
      const cleanTool = text(toolName)
      const blocker = {
        blocker_id,
        kind: 'permission_approval',
        ...(cleanTool ? { tool_name: cleanTool } : {}),
      }
      row.blockers.set(blocker_id, blocker)

      let timer = null
      if (typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs)) {
        const remainingMs = Math.max(0, expiresAtMs - now())
        timer = setTimeout(() => {
          applyApprovalResolved({ approvalId: idKey, sessionKey: targetKey, decision: 'expired' })
        }, remainingMs).unref()
      }

      approvalsById.set(idKey, { sessionKey: targetKey, blockerId: blocker_id, runId, timer })

      if (bootstrapped) {
        const payload = { ...blocker }
        if (row.process) payload.process = { ...row.process }
        emit(row, 'hitl.requested', payload)
      }
    }

    function applyApprovalResolved({ approvalId, sessionKey, decision }) {
      const idKey = text(approvalId)
      const cached = idKey ? approvalsById.get(idKey) : undefined
      const targetKey = cached?.sessionKey ?? sessionKey
      const blockerId = cached?.blockerId ?? (idKey ? scopedId('approval:', idKey, 128) : undefined)

      if (cached) {
        if (cached.timer) clearTimeout(cached.timer)
        approvalsById.delete(idKey)
      }
      if (!targetKey || !blockerId) return
      const row = tracked.get(targetKey)
      if (!row) return
      if (!row.blockers.delete(blockerId)) return

      if (bootstrapped) {
        emit(row, 'hitl.resolved', {
          blocker_id: blockerId,
          kind: 'permission_approval',
          resolution: mapApprovalResolution(decision),
        })
      }
    }

    function ensureEventSession(sessionKey, payload) {
      if (!text(sessionKey)) return null
      const existing = tracked.get(sessionKey)
      if (existing) return existing
      const parentKey = text(payload?.spawnedBy ?? payload?.parentSessionKey)
      if (!parentKey) return null
      if (isExcludedNonTuiSession(sessionKey, payload)) return null
      if (!findRootAncestor(parentKey)) return null
      return upsertTrackedSession(sessionKey, payload, { parentKey, emitStart: true })
    }

    function finishTurn(row, runId, outcome, errorInfo) {
      if (runId && row.terminalRunId === runId) return
      clearApprovalsForRun(row, runId, 'dismissed')
      row.terminalRunId = runId
      row.compacting = false
      row.runId = undefined

      if (outcome === 'ended') {
        row.state = 'finished'
        row.reason = 'turn_completed'
        const framePayload = { skip_classifier: true, metadata: cleanOpenClawMetadata(row.metadata) }
        if (runId) framePayload.turn_id = runId
        emit(row, 'turn.ended', framePayload)
      } else if (outcome === 'interrupted') {
        row.state = 'idle'
        row.reason = 'user_interrupted'
        const framePayload = {}
        if (runId) framePayload.turn_id = runId
        emit(row, 'turn.interrupted', framePayload)
      } else if (outcome === 'error') {
        const kind = classifyOpenClawErrorKind(errorInfo?.error, errorInfo?.errorKind)
        row.state = 'error'
        row.reason = kind
        emit(row, 'error.occurred', { kind })
      }
    }

    function handleAgentEvent(payload) {
      if (!payload || typeof payload !== 'object') return
      if (payload.isHeartbeat === true) return

      const runId = text(payload.runId, 128)
      const sessionKey = text(payload.sessionKey) ?? (runId ? runToSession.get(runId) : undefined)
      const row = ensureEventSession(sessionKey, payload)
      if (!row) return
      if (runId) runToSession.set(runId, row.key)

      const data = payload.data && typeof payload.data === 'object' ? payload.data : {}
      const stream = typeof payload.stream === 'string' ? payload.stream : ''

      if (stream === 'approval') {
        const phase = typeof data.phase === 'string' ? data.phase.toLowerCase() : ''
        const approvalId = data.approvalId ?? data.id
        if (phase === 'requested') {
          applyApprovalRequested({
            approvalId,
            sessionKey: row.key,
            runId,
            toolName: data.kind === 'exec' ? 'exec' : data.toolName,
            expiresAtMs: data.expiresAtMs,
          })
        } else if (phase === 'resolved') {
          applyApprovalResolved({
            approvalId,
            sessionKey: row.key,
            decision: data.status ?? data.decision,
          })
        }
        return
      }

      if (stream === 'lifecycle') {
        const phase = typeof data.phase === 'string' ? data.phase.toLowerCase() : ''
        if (phase === 'start') {
          row.runId = runId
          row.terminalRunId = undefined
          row.compacting = false
          row.state = 'working'
          row.reason = 'running'
          const framePayload = { metadata: cleanOpenClawMetadata(row.metadata) }
          if (runId) framePayload.turn_id = runId
          if (row.process) framePayload.process = { ...row.process }
          emit(row, 'turn.started', framePayload)
        } else if (phase === 'end') {
          finishTurn(row, runId, 'ended')
        } else if (phase === 'aborted') {
          finishTurn(row, runId, 'interrupted')
        } else if (phase === 'error') {
          finishTurn(row, runId, 'error', { error: data.error ?? data.message, errorKind: data.errorKind })
        }
        return
      }

      if (stream === 'tool') {
        const toolName = text(data.name ?? data.toolName)
        if (row.state !== 'working' && row.blockers.size === 0) {
          row.runId = runId ?? row.runId
          row.terminalRunId = undefined
          row.state = 'working'
          row.reason = 'running'
          const startPayload = { metadata: cleanOpenClawMetadata(row.metadata) }
          if (row.runId) startPayload.turn_id = row.runId
          emit(row, 'turn.started', startPayload)
        }
        const actPayload = {}
        if (toolName) actPayload.tool_name = toolName
        if (runId ?? row.runId) actPayload.turn_id = runId ?? row.runId
        emit(row, 'turn.activity', actPayload)
        return
      }

      if (stream === 'compaction') {
        const phase = typeof data.phase === 'string' ? data.phase.toLowerCase() : ''
        if (phase === 'start' || phase === 'started' || phase === 'compacting') {
          if (!row.compacting) {
            row.compacting = true
            emit(row, 'compact.started', {})
          }
        } else if (phase === 'end' || phase === 'ended' || phase === 'completed' || phase === 'done' || phase === 'error') {
          if (row.compacting) {
            row.compacting = false
            emit(row, 'compact.ended', {})
          }
        }
        return
      }

      if (stream === 'error') {
        finishTurn(row, runId, 'error', { error: data.error ?? data.message, errorKind: data.errorKind })
      }
    }

    function handleChatEvent(payload) {
      if (!payload || typeof payload !== 'object') return
      if (payload.isHeartbeat === true) return

      const runId = text(payload.runId, 128)
      const sessionKey = text(payload.sessionKey) ?? (runId ? runToSession.get(runId) : undefined)
      const row = ensureEventSession(sessionKey, payload)
      if (!row) return
      if (runId) runToSession.set(runId, row.key)

      const chatState = typeof payload.state === 'string' ? payload.state.toLowerCase() : ''
      if (chatState === 'status' || chatState === 'delta') {
        if (row.state !== 'working' && row.blockers.size === 0) {
          row.runId = runId ?? row.runId
          row.terminalRunId = undefined
          row.state = 'working'
          row.reason = 'running'
          const startPayload = { metadata: cleanOpenClawMetadata(row.metadata) }
          if (row.runId) startPayload.turn_id = row.runId
          if (row.process) startPayload.process = { ...row.process }
          emit(row, 'turn.started', startPayload)
        } else if (chatState === 'status' && payload.retry) {
          emit(row, 'retry.started', {})
        }
        return
      }

      if (chatState === 'final') {
        finishTurn(row, runId, 'ended')
        return
      }

      if (chatState === 'aborted') {
        finishTurn(row, runId, 'interrupted')
        return
      }

      if (chatState === 'error') {
        finishTurn(row, runId, 'error', {
          error: payload.errorMessage ?? payload.errorDetail,
          errorKind: payload.errorKind,
        })
      }
    }

    async function handleSessionsChanged(payload) {
      const session = payload?.session
      if (!session || typeof session !== 'object' || !text(session.key)) return
      knownSessions.set(session.key, session)
      if (isExcludedNonTuiSession(session.key, session)) return

      const existing = tracked.get(session.key)
      if (existing) {
        const metaChanged = mergeRowMetadata(existing, extractRowMetadata(session))
        if (session.deleted === true || session.status === 'killed') {
          if (existing.parentKey) {
            clearApprovalsForRun(existing, undefined, 'dismissed')
            tracked.delete(session.key)
            emit(existing, 'instance.ended', { reason: session.deleted ? 'cancelled' : 'exited' })
          }
          return
        }
        if (metaChanged && bootstrapped) {
          emit(existing, 'state.snapshot', buildSnapshot(existing).payload)
        }
        return
      }

      const parentKey = text(session.spawnedBy ?? session.parentSessionKey)
      if (parentKey && findRootAncestor(parentKey)) {
        upsertTrackedSession(session.key, session, { parentKey, emitStart: true })
      } else if (activeRootBindings.has(session.key)) {
        await reconcileTrackedSessions({ isBootstrap: false })
      }
    }

    async function bootstrapAfterHello(helloPayload) {
      await clearGatewayStatus(resolvedHome)

      // Rebuild cleanly on every connect/reconnect so stale rows, approvals, or states never leak across restarts.
      clearAllApprovalTimers()
      tracked.clear()
      runToSession.clear()
      knownSessions.clear()
      sessionsListInFlight = false
      sessionsListPending = false

      connected = true
      pairingPaused = false
      reconnectDelay = reconnectMinMs
      if (typeof helloPayload?.auth?.deviceToken === 'string' && helloPayload.auth.deviceToken.trim()) {
        deviceToken = helloPayload.auth.deviceToken
      }
      sessionDefaults = helloPayload?.snapshot?.sessionDefaults
      if (typeof helloPayload?.policy?.tickIntervalMs === 'number' && helloPayload.policy.tickIntervalMs >= 1000) {
        tickIntervalMs = helloPayload.policy.tickIntervalMs
      }
      latestPresence = Array.isArray(helloPayload?.snapshot?.presence) ? helloPayload.snapshot.presence : []
      resetTickWatchdog()

      const methods = new Set(Array.isArray(helloPayload?.features?.methods) ? helloPayload.features.methods : [])

      // ADR-0006 Cutover Rule 1: capture bootstrap timestamp BEFORE querying sessions.list.
      const bootstrapAt = nowIso()

      // 1. Read-only bootstrap sessions.list
      try {
        const listRes = await fetchSessionsList()
        if (stopped || !connected) return
        const rows = Array.isArray(listRes?.sessions) ? listRes.sessions : []
        for (const row of rows) {
          if (text(row?.key)) knownSessions.set(row.key, row)
        }
      } catch {
        // Proceed with presence-derived sessions if sessions.list is unavailable
      }

      if (stopped || !connected) return
      await reconcileTrackedSessions({ isBootstrap: true, occurredAt: bootstrapAt })

      // 2. Read-only pending approval bootstrap when advertised
      const approvalMethods = []
      if (methods.has('exec.approval.list')) approvalMethods.push('exec.approval.list')
      if (methods.has('plugin.approval.list')) approvalMethods.push('plugin.approval.list')
      for (const method of approvalMethods) {
        try {
          const res = await sendRequest(method, {})
          if (stopped || !connected) return
          const list = Array.isArray(res?.approvals) ? res.approvals : (Array.isArray(res) ? res : [])
          for (const item of list) {
            const req = item?.request ?? item
            applyApprovalRequested({
              approvalId: item?.id ?? req?.id,
              sessionKey: req?.sessionKey ?? item?.sessionKey,
              runId: req?.runId ?? item?.runId,
              toolName: req?.toolName ?? (method === 'exec.approval.list' ? 'exec' : undefined),
              expiresAtMs: item?.expiresAtMs,
            })
          }
        } catch {
          // Optional approval list RPC
        }
      }

      // 3. Optional read-only sessions.subscribe
      if (methods.has('sessions.subscribe')) {
        sendRequest('sessions.subscribe', {}).catch(() => {})
      }

      if (stopped || !connected) return
      const syncReason = hasBootstrappedOnce ? 'reconnect' : 'bootstrap'
      hasBootstrappedOnce = true
      bootstrapped = true
      const alreadyOpen = Boolean(udsChannel)
      const conn = ensureUdsChannel(syncReason)
      if (alreadyOpen) {
        conn?.sync(undefined, 'full', syncReason)
      }
    }

    function scheduleReconnect(delayMs) {
      reconnectTimer = clearTimer(reconnectTimer)
      if (stopped) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!stopped) void openConnection()
      }, delayMs).unref()
    }

    async function openConnection() {
      if (stopped) return
      if (typeof WebSocketCtor !== 'function') return

      attachConfigDirWatcher()

      let connConfig
      try {
        connConfig = await resolveLocalGatewayConnection({ homeDir: resolvedHome, env, gatewayUrl })
      } catch {
        connConfig = null
      }
      if (stopped) return
      if (!connConfig) {
        // Recover automatically via backoff + config watcher if openclaw.json was mid-save or toggled mode.
        const delayMs = reconnectDelay
        reconnectDelay = Math.min(reconnectMaxMs, reconnectDelay * 2)
        scheduleReconnect(delayMs)
        return
      }

      const socket = new WebSocketCtor(connConfig.url)
      ws = socket
      let handshakeSent = false
      pairingPaused = false

      const handleDisconnect = () => {
        if (ws === socket) ws = null
        connected = false
        bootstrapped = false
        ++processRefreshGen
        sessionsListInFlight = false
        sessionsListPending = false
        tickTimer = clearTimer(tickTimer)
        processTimer = clearTimer(processTimer)
        rejectAllPending(new Error('Gateway WebSocket closed'))
        // Immediately stop UDS heartbeating & clear stale Gateway state so disconnected sessions never become zombies.
        closeUdsChannel()
        clearAllApprovalTimers()
        tracked.clear()
        runToSession.clear()
        knownSessions.clear()
        latestPresence = []
        activeRootBindings = new Map()
        if (stopped) return
        if (pairingPaused) {
          scheduleReconnect(pairingRetryMs)
          return
        }
        const delayMs = reconnectDelay
        reconnectDelay = Math.min(reconnectMaxMs, reconnectDelay * 2)
        scheduleReconnect(delayMs)
      }

      socket.addEventListener('error', () => {
        // Error is followed by close; never log connection errors that could reference auth context.
      })

      socket.addEventListener('close', handleDisconnect)

      socket.addEventListener('message', event => {
        if (stopped || ws !== socket) return
        let frame
        try {
          const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
          frame = JSON.parse(raw)
        } catch {
          return
        }

        if (frame.type === 'res' && typeof frame.id === 'string') {
          const waiter = pendingRequests.get(frame.id)
          if (!waiter) return
          pendingRequests.delete(frame.id)
          if (frame.ok) waiter.resolve(frame.payload)
          else waiter.reject(frame.error ?? { code: 'RPC_ERROR', message: 'request failed' })
          return
        }

        if (frame.type !== 'event' || typeof frame.event !== 'string') return

        if (frame.event === 'connect.challenge') {
          if (handshakeSent) return
          const nonce = frame.payload?.nonce
          const ts = frame.payload?.ts
          if (typeof nonce !== 'string' || !nonce || !Number.isSafeInteger(ts) || ts < 0) {
            try { socket.close() } catch {}
            return
          }
          handshakeSent = true

          // Keep auth strictly local to this handshake frame in memory.
          const effectiveAuth = deviceToken ? { deviceToken } : connConfig.auth
          const tokenForSig = deviceToken ?? connConfig.signingToken ?? ''
          const platform = process.platform.toLowerCase()
          const signature = signDeviceChallenge({
            device: identity.device,
            clientId: OPENCLAW_GATEWAY_CLIENT_PROFILE.clientId,
            clientMode: OPENCLAW_GATEWAY_CLIENT_PROFILE.clientMode,
            role: OPENCLAW_GATEWAY_CLIENT_PROFILE.role,
            scopes: OPENCLAW_GATEWAY_CLIENT_PROFILE.scopes,
            signedAt: ts,
            token: tokenForSig,
            nonce,
            platform,
            deviceFamily: '',
          })

          const connectParams = {
            minProtocol: 3,
            maxProtocol: 4,
            client: {
              id: OPENCLAW_GATEWAY_CLIENT_PROFILE.clientId,
              displayName: 'agent-monitor',
              version: '1.0.0',
              platform,
              mode: OPENCLAW_GATEWAY_CLIENT_PROFILE.clientMode,
            },
            role: OPENCLAW_GATEWAY_CLIENT_PROFILE.role,
            scopes: [...OPENCLAW_GATEWAY_CLIENT_PROFILE.scopes],
            caps: ['tool-events'],
            commands: [],
            permissions: {},
            ...(effectiveAuth ? { auth: effectiveAuth } : {}),
            device: {
              id: identity.device.id,
              publicKey: identity.device.publicKey,
              signature,
              signedAt: ts,
              nonce,
            },
          }
          // Release references to in-memory credentials once connect frame is queued.
          connConfig.auth = undefined
          connConfig.signingToken = ''

          sendRequest('connect', connectParams).then(
            helloPayload => {
              if (stopped || ws !== socket) return
              void bootstrapAfterHello(helloPayload)
            },
            async error => {
              if (stopped || ws !== socket) return
              const pairing = detectPairingRequired(error)
              if (pairing) {
                pairingPaused = true
                await writePairingRequiredStatus(resolvedHome, {
                  requestId: pairing.requestId,
                  deviceId: identity.device.id,
                  now,
                })
              } else if (deviceToken) {
                // Fallback to configured gateway token on next reconnect if cached deviceToken expired.
                deviceToken = undefined
              }
              try { socket.close() } catch {}
            },
          )
          return
        }

        if (!connected) return

        if (frame.event === 'tick') {
          resetTickWatchdog()
          return
        }

        if (frame.event === 'presence') {
          latestPresence = Array.isArray(frame.payload?.presence)
            ? frame.payload.presence
            : (Array.isArray(frame.payload) ? frame.payload : [])
          void reconcileTrackedSessions({ isBootstrap: false })
          return
        }

        if (frame.event === 'sessions.changed') {
          void handleSessionsChanged(frame.payload)
          return
        }

        if (frame.event === 'exec.approval.requested' || frame.event === 'plugin.approval.requested') {
          const req = frame.payload?.request ?? frame.payload
          applyApprovalRequested({
            approvalId: frame.payload?.id ?? req?.id,
            sessionKey: req?.sessionKey ?? frame.payload?.sessionKey,
            runId: req?.runId ?? frame.payload?.runId,
            toolName: req?.toolName ?? (frame.event === 'exec.approval.requested' ? 'exec' : undefined),
            expiresAtMs: frame.payload?.expiresAtMs,
          })
          return
        }

        if (frame.event === 'exec.approval.resolved' || frame.event === 'plugin.approval.resolved') {
          applyApprovalResolved({
            approvalId: frame.payload?.id ?? frame.payload?.request?.id,
            sessionKey: frame.payload?.request?.sessionKey ?? frame.payload?.sessionKey,
            decision: frame.payload?.decision,
          })
          return
        }

        if (frame.event === 'agent') {
          handleAgentEvent(frame.payload)
          return
        }

        if (frame.event === 'chat') {
          handleChatEvent(frame.payload)
        }
      })
    }

    void openConnection()

    return {
      async stop({ emitExit = false } = {}) {
        if (stopped) return
        stopped = true
        connected = false
        ++processRefreshGen
        deviceToken = undefined
        closeConfigDirWatcher()
        reconnectTimer = clearTimer(reconnectTimer)
        processTimer = clearTimer(processTimer)
        tickTimer = clearTimer(tickTimer)
        clearAllApprovalTimers()
        rejectAllPending(new Error('OpenClaw Gateway observer stopped'))

        if (ws) {
          const closing = ws
          ws = null
          try { closing.close() } catch {}
        }

        if (udsChannel) {
          const conn = udsChannel
          udsChannel = null
          if (emitExit && bootstrapped) {
            for (const row of tracked.values()) {
              conn.send({
                type: 'instance.ended',
                instance_id: row.instance_id,
                occurred_at: nowIso(),
                payload: { reason: 'exited' },
              })
            }
          }
          tracked.clear()
          await conn.close()
        } else {
          tracked.clear()
        }
      },
    }
  }

  function closeDirWatchers() {
    for (const watcher of dirWatchers.values()) {
      try { watcher.close() } catch {}
    }
    dirWatchers.clear()
  }

  function attachDirWatchers() {
    if (signal?.aborted) return
    const desired = new Set()
    if (existsSync(observerDir)) {
      desired.add(observerDir)
      if (existsSync(agentMonitorDir)) desired.add(agentMonitorDir)
    } else if (existsSync(agentMonitorDir)) {
      desired.add(agentMonitorDir)
    } else if (existsSync(resolvedHome)) {
      desired.add(resolvedHome)
    }

    for (const [watchedPath, watcher] of dirWatchers) {
      if (!desired.has(watchedPath)) {
        try { watcher.close() } catch {}
        dirWatchers.delete(watchedPath)
      }
    }

    for (const target of desired) {
      if (dirWatchers.has(target)) continue
      try {
        const watcher = fsWatch(target, { persistent: false }, (_eventType, filename) => {
          if (signal?.aborted) return
          const name = typeof filename === 'string' ? filename : ''
          if (target === resolvedHome && name && name !== '.agent-monitor') return
          if (target === agentMonitorDir && name && name !== 'openclaw') return
          if (target === observerDir && name === 'gateway-status.json') return
          scheduleReconcile()
        })
        watcher.on('error', () => {
          try { watcher.close() } catch {}
          dirWatchers.delete(target)
          scheduleReconcile()
        })
        dirWatchers.set(target, watcher)
      } catch {
        // Ignore unavailable directory watch and retry on next reconcile.
      }
    }
  }

  function scheduleReconcile() {
    if (signal?.aborted) return
    if (reconcileTimer) clearTimeout(reconcileTimer)
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      void reconcileOptIn()
    }, 15).unref()
  }

  async function reconcileOptIn() {
    if (signal?.aborted) return
    if (reconciling) {
      pendingReconcile = true
      return
    }
    reconciling = true
    try {
      attachDirWatchers()
      const identity = await loadActiveGatewayObserver(resolvedHome)
      if (signal?.aborted) return

      if (!identity) {
        if (activeRunner) {
          const runner = activeRunner
          activeRunner = null
          currentDeviceId = null
          await runner.stop({ emitExit: true })
        }
        return
      }

      if (activeRunner && currentDeviceId === identity.device.id) return

      if (activeRunner) {
        const oldRunner = activeRunner
        activeRunner = null
        await oldRunner.stop({ emitExit: false })
      }
      if (signal?.aborted) return

      currentDeviceId = identity.device.id
      activeRunner = createClientRunner(identity)
    } finally {
      reconciling = false
      if (pendingReconcile && !signal?.aborted) {
        pendingReconcile = false
        void reconcileOptIn()
      }
    }
  }

  await reconcileOptIn()

  await new Promise(resolveWait => {
    if (!signal || signal.aborted) return resolveWait()
    signal.addEventListener('abort', resolveWait, { once: true })
  })

  if (reconcileTimer) {
    clearTimeout(reconcileTimer)
    reconcileTimer = null
  }
  closeDirWatchers()
  if (activeRunner) {
    const runner = activeRunner
    activeRunner = null
    currentDeviceId = null
    await runner.stop({ emitExit: false })
  }
}
