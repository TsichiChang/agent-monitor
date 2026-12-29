import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { atomicWriteFile, isPlainObject, serializeJson } from './fs.js'

export const OPENCLAW_GATEWAY_CLIENT_ID = 'gateway-client'
export const OPENCLAW_GATEWAY_CLIENT_MODE = 'backend'
export const OPENCLAW_GATEWAY_ROLE = 'operator'
export const OPENCLAW_GATEWAY_SCOPES = Object.freeze(['operator.read', 'operator.approvals'])
export const OPENCLAW_OBSERVER_SCHEMA_VERSION = 1

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const DEVICE_ID_RE = /^[a-f0-9]{64}$/
const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{43}$/
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

function expandHome(rawPath, homeDir) {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2))
  return rawPath
}

export function resolveOpenClawConfigPaths({ homeDir, env = {} }) {
  const ocHomeRaw = env.OPENCLAW_HOME?.trim()
  const ocHome = ocHomeRaw ? resolve(expandHome(ocHomeRaw, homeDir)) : resolve(homeDir)

  const stateDirRaw = env.OPENCLAW_STATE_DIR?.trim()
  const profileRaw = env.OPENCLAW_PROFILE?.trim()
  const stateDir = stateDirRaw
    ? resolve(expandHome(stateDirRaw, ocHome))
    : join(ocHome, profileRaw ? `.openclaw-${profileRaw}` : '.openclaw')

  const configPathRaw = env.OPENCLAW_CONFIG_PATH?.trim()
  const configPath = configPathRaw
    ? resolve(expandHome(configPathRaw, ocHome))
    : join(stateDir, 'openclaw.json')

  const configDir = dirname(configPath)
  const configDirs = configDir === stateDir ? [stateDir] : [configDir, stateDir]

  return {
    configDirs,
    stateDir,
    configPath,
    profile: profileRaw || undefined,
  }
}

export function resolveGatewayObserverPaths({ homeDir }) {
  const absHome = resolve(homeDir)
  const dir = join(absHome, '.agent-monitor', 'openclaw')
  return {
    dir,
    observerPath: join(dir, 'gateway-observer.json'),
    statusPath: join(dir, 'gateway-status.json'),
  }
}

function extractRawEd25519PublicKey(publicKeyObject) {
  const spkiDer = publicKeyObject.export({ type: 'spki', format: 'der' })
  if (
    !Buffer.isBuffer(spkiDer) ||
    spkiDer.length !== ED25519_SPKI_PREFIX.length + 32 ||
    !spkiDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    return null
  }
  return spkiDer.subarray(ED25519_SPKI_PREFIX.length)
}

export function generateDeviceIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = extractRawEd25519PublicKey(publicKey)
  if (!rawPublicKey) {
    throw new Error('Failed to extract raw Ed25519 public key')
  }
  const id = createHash('sha256').update(rawPublicKey).digest('hex')
  const publicKeyB64Url = rawPublicKey.toString('base64url')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString('utf8')
  return {
    id,
    publicKey: publicKeyB64Url,
    privateKeyPem,
  }
}

export function validateDeviceIdentity(device) {
  if (!isPlainObject(device)) return null
  const { id, publicKey, privateKeyPem } = device
  if (typeof id !== 'string' || !DEVICE_ID_RE.test(id)) return null
  if (typeof publicKey !== 'string' || !PUBLIC_KEY_RE.test(publicKey)) return null
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes('BEGIN PRIVATE KEY')) return null

  try {
    const privateKeyObject = createPrivateKey(privateKeyPem)
    if (privateKeyObject.asymmetricKeyType !== 'ed25519') return null
    const derivedPublic = createPublicKey(privateKeyObject)
    const rawPublicKey = extractRawEd25519PublicKey(derivedPublic)
    if (!rawPublicKey) return null
    const derivedB64Url = rawPublicKey.toString('base64url')
    const derivedId = createHash('sha256').update(rawPublicKey).digest('hex')
    if (derivedB64Url !== publicKey || derivedId !== id) return null
    return {
      id,
      publicKey,
      privateKeyPem,
      privateKeyObject,
    }
  } catch {
    return null
  }
}

export function signDeviceChallenge({
  device,
  clientId = OPENCLAW_GATEWAY_CLIENT_ID,
  clientMode = OPENCLAW_GATEWAY_CLIENT_MODE,
  role = OPENCLAW_GATEWAY_ROLE,
  scopes = OPENCLAW_GATEWAY_SCOPES,
  signedAt,
  token = '',
  nonce,
  platform = process.platform,
  deviceFamily = '',
}) {
  const keyObj = device.privateKeyObject ?? createPrivateKey(device.privateKeyPem)
  const normPlatform = typeof platform === 'string' ? platform.trim().toLowerCase() : ''
  const normFamily = typeof deviceFamily === 'string' ? deviceFamily.trim().toLowerCase() : ''
  const scopesCsv = Array.isArray(scopes) ? scopes.join(',') : ''
  const payload = [
    'v3',
    device.id,
    clientId,
    clientMode,
    role,
    scopesCsv,
    String(signedAt),
    token ?? '',
    nonce,
    normPlatform,
    normFamily,
  ].join('|')
  return sign(null, Buffer.from(payload, 'utf8'), keyObj).toString('base64url')
}

export function buildGatewayObserverDocument(device) {
  return serializeJson({
    managedBy: 'agent-monitor',
    schemaVersion: OPENCLAW_OBSERVER_SCHEMA_VERSION,
    enabled: true,
    clientId: OPENCLAW_GATEWAY_CLIENT_ID,
    clientMode: OPENCLAW_GATEWAY_CLIENT_MODE,
    role: OPENCLAW_GATEWAY_ROLE,
    scopes: [...OPENCLAW_GATEWAY_SCOPES],
    device: {
      id: device.id,
      publicKey: device.publicKey,
      privateKeyPem: device.privateKeyPem,
    },
  })
}

// Deterministic non-secret plan representation used for preview hashing before applyPlan
// materializes a fresh CSPRNG Ed25519 identity on disk.
export function buildGatewayObserverPlanPlaceholder() {
  return serializeJson({
    managedBy: 'agent-monitor',
    schemaVersion: OPENCLAW_OBSERVER_SCHEMA_VERSION,
    enabled: true,
    clientId: OPENCLAW_GATEWAY_CLIENT_ID,
    clientMode: OPENCLAW_GATEWAY_CLIENT_MODE,
    role: OPENCLAW_GATEWAY_ROLE,
    scopes: [...OPENCLAW_GATEWAY_SCOPES],
  })
}

export function sanitizeRequestId(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return SAFE_REQUEST_ID_RE.test(trimmed) ? trimmed : undefined
}

export function sanitizeDeviceId(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().toLowerCase()
  return DEVICE_ID_RE.test(trimmed) ? trimmed : undefined
}

export async function checkNoSymlinkDir(dirPath) {
  try {
    const info = await lstat(dirPath)
    if (info.isSymbolicLink()) return { exists: true, ok: false, kind: 'symlink' }
    if (!info.isDirectory()) return { exists: true, ok: false, kind: 'not_dir' }
    return { exists: true, ok: true }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, ok: true }
    return { exists: true, ok: false, kind: 'error' }
  }
}

export async function readNoSymlinkFile(filePath) {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    return { exists: true, ok: false, kind: 'error' }
  }
  if (info.isSymbolicLink()) return { exists: true, ok: false, kind: 'symlink' }
  if (!info.isFile()) return { exists: true, ok: false, kind: 'non_file' }
  try {
    const content = await readFile(filePath, 'utf8')
    return { exists: true, ok: true, content, mode: info.mode & 0o777 }
  } catch {
    return { exists: true, ok: false, kind: 'error' }
  }
}

export function parseGatewayObserverContent(rawContent) {
  let parsed
  try {
    parsed = JSON.parse(rawContent)
  } catch {
    return { kind: 'invalid' }
  }
  if (!isPlainObject(parsed)) return { kind: 'invalid' }
  if (parsed.managedBy !== 'agent-monitor') return { kind: 'conflict' }

  const verifiedDevice = validateDeviceIdentity(parsed.device)
  if (!verifiedDevice) return { kind: 'invalid' }

  const scopesMatch = Array.isArray(parsed.scopes) &&
    parsed.scopes.length === OPENCLAW_GATEWAY_SCOPES.length &&
    OPENCLAW_GATEWAY_SCOPES.every((scope, index) => parsed.scopes[index] === scope)

  const isUpToDate = parsed.schemaVersion === OPENCLAW_OBSERVER_SCHEMA_VERSION &&
    parsed.enabled === true &&
    parsed.clientId === OPENCLAW_GATEWAY_CLIENT_ID &&
    parsed.clientMode === OPENCLAW_GATEWAY_CLIENT_MODE &&
    parsed.role === OPENCLAW_GATEWAY_ROLE &&
    scopesMatch

  const desiredContent = buildGatewayObserverDocument(verifiedDevice)

  return {
    kind: isUpToDate ? 'installed' : 'outdated',
    config: {
      enabled: parsed.enabled === true,
      clientId: OPENCLAW_GATEWAY_CLIENT_ID,
      clientMode: OPENCLAW_GATEWAY_CLIENT_MODE,
      role: OPENCLAW_GATEWAY_ROLE,
      scopes: [...OPENCLAW_GATEWAY_SCOPES],
      device: verifiedDevice,
    },
    desiredContent,
  }
}

export async function loadActiveGatewayObserver(homeDir) {
  const { dir, observerPath } = resolveGatewayObserverPaths({ homeDir })
  const dirCheck = await checkNoSymlinkDir(dir)
  if (!dirCheck.exists || !dirCheck.ok) return null

  const read = await readNoSymlinkFile(observerPath)
  if (!read.exists || !read.ok) return null

  const parsed = parseGatewayObserverContent(read.content)
  if ((parsed.kind !== 'installed' && parsed.kind !== 'outdated') || !parsed.config.enabled) {
    return null
  }
  return parsed.config
}

export async function readGatewayStatus(homeDir) {
  const { dir, statusPath } = resolveGatewayObserverPaths({ homeDir })
  const dirCheck = await checkNoSymlinkDir(dir)
  if (!dirCheck.exists || !dirCheck.ok) return null

  const read = await readNoSymlinkFile(statusPath)
  if (!read.exists || !read.ok) return null

  let parsed
  try {
    parsed = JSON.parse(read.content)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.status !== 'pairing_required') return null

  const requestId = sanitizeRequestId(parsed.requestId)
  const deviceId = sanitizeDeviceId(parsed.deviceId)
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined
  return {
    status: 'pairing_required',
    ...(requestId ? { requestId } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

export async function writePairingRequiredStatus(homeDir, { requestId, deviceId, now = Date.now } = {}) {
  const { dir, observerPath, statusPath } = resolveGatewayObserverPaths({ homeDir })
  const dirCheck = await checkNoSymlinkDir(dir)
  if (!dirCheck.exists || !dirCheck.ok) return false

  const observerCheck = await readNoSymlinkFile(observerPath)
  if (!observerCheck.exists || !observerCheck.ok) return false

  const existing = await readNoSymlinkFile(statusPath)
  if (existing.exists && existing.kind === 'symlink') return false

  const safeRequestId = sanitizeRequestId(requestId)
  const safeDeviceId = sanitizeDeviceId(deviceId)
  const payload = {
    schemaVersion: 1,
    status: 'pairing_required',
    ...(safeRequestId ? { requestId: safeRequestId } : {}),
    ...(safeDeviceId ? { deviceId: safeDeviceId } : {}),
    updatedAt: new Date(typeof now === 'function' ? now() : now).toISOString(),
  }
  await atomicWriteFile(statusPath, serializeJson(payload), { mode: 0o600, dirMode: 0o700 })
  return true
}

export async function clearGatewayStatus(homeDir) {
  const { dir, statusPath } = resolveGatewayObserverPaths({ homeDir })
  const dirCheck = await checkNoSymlinkDir(dir)
  if (!dirCheck.exists || !dirCheck.ok) return false

  try {
    const info = await lstat(statusPath)
    if (info.isSymbolicLink() || !info.isFile()) return false
    await unlink(statusPath)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    return false
  }
}

export function formatPairingRequiredGuidance(status) {
  if (!status || status.status !== 'pairing_required') return undefined
  const reqId = sanitizeRequestId(status.requestId)
  if (reqId) {
    return `检测到本机 OpenClaw Gateway 需要一次性设备配对放行（pairing required），请运行 \`openclaw devices approve ${reqId}\` 完成授权（或先运行 \`openclaw devices list\` 查看待批设备）。`
  }
  return '检测到本机 OpenClaw Gateway 需要一次性设备配对放行（pairing required），请先运行 `openclaw devices list` 查看待批请求 ID，再执行 `openclaw devices approve <requestId>` 完成授权。'
}
