import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { MonitorCore } from '../src/core.js'
import { validFrame, validReadModel } from '../src/schema.js'
import { serve } from '../src/serve.js'
import { applyPlan, executeSetupRpc, planSetup, planUninstall } from '../src/setup/index.js'
import { listen } from '../src/transport.js'
import { watchOpenClawGateway } from '../src/adapters/openclaw-gateway.js'

delete process.env.AGENT_MONITOR_DISABLED

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const FORBIDDEN_WRITE_METHODS = new Set([
  'exec.approval.resolve',
  'plugin.approval.resolve',
  'chat.send',
  'chat.abort',
  'sessions.patch',
  'sessions.delete',
  'sessions.reset',
])

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payloadBuf])
}

function decodeWsFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]
    const b1 = buffer[offset + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let cursor = offset + 2
    if (len === 126) {
      if (cursor + 2 > buffer.length) break
      len = buffer.readUInt16BE(cursor)
      cursor += 2
    } else if (len === 127) {
      if (cursor + 8 > buffer.length) break
      len = Number(buffer.readBigUInt64BE(cursor))
      cursor += 8
    }
    const maskLen = masked ? 4 : 0
    if (cursor + maskLen + len > buffer.length) break
    let payload = buffer.subarray(cursor + maskLen, cursor + maskLen + len)
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4)
      const unmasked = Buffer.alloc(len)
      for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3]
      payload = unmasked
    }
    frames.push({ opcode, payload })
    offset = cursor + maskLen + len
  }
  return { frames, remaining: buffer.subarray(offset) }
}

function verifyConnectDeviceSignature(params, expectedNonce, expectedTs) {
  const { device, client, role, scopes, auth } = params
  assert.ok(device, 'connect params must include device')
  assert.equal(device.nonce, expectedNonce)
  assert.equal(device.signedAt, expectedTs)

  const rawPub = Buffer.from(device.publicKey, 'base64url')
  assert.equal(rawPub.length, 32, 'raw Ed25519 public key must be 32 bytes')
  const expectedId = createHash('sha256').update(rawPub).digest('hex')
  assert.equal(device.id, expectedId, 'device.id must equal sha256(rawPublicKey)')

  const pubKeyObj = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: 'der',
    type: 'spki',
  })
  const token = auth?.token ?? auth?.deviceToken ?? auth?.password ?? ''
  const platform = (client?.platform ?? '').trim().toLowerCase()
  const deviceFamily = (client?.deviceFamily ?? '').trim().toLowerCase()
  const signedPayload = [
    'v3',
    device.id,
    client.id,
    client.mode,
    role,
    (scopes ?? []).join(','),
    String(device.signedAt),
    token,
    device.nonce,
    platform,
    deviceFamily,
  ].join('|')
  const sigBuf = Buffer.from(device.signature, 'base64url')
  assert.equal(sigBuf.length, 64, 'Ed25519 signature must be 64 bytes')
  assert.equal(verify(null, Buffer.from(signedPayload, 'utf8'), pubKeyObj, sigBuf), true, 'Ed25519 v3 signature must verify')
}

async function createFakeGatewayServer(t, config = {}) {
  const state = {
    expectedToken: config.expectedToken ?? null,
    pairingRequired: config.pairingRequired ?? null,
    presence: config.presence ?? [],
    sessions: config.sessions ?? [],
    pendingApprovals: config.pendingApprovals ?? [],
    sessionDefaults: config.sessionDefaults ?? { defaultAgentId: 'main', mainKey: 'main', mainSessionKey: 'agent:main:main' },
    features: config.features ?? {
      methods: ['sessions.list', 'sessions.subscribe', 'system-presence', 'exec.approval.list'],
      events: ['presence', 'agent', 'chat', 'exec.approval.requested', 'exec.approval.resolved', 'sessions.changed', 'tick'],
    },
    connectionCount: 0,
    activeSockets: new Set(),
    connectFrames: [],
    receivedRequests: [],
    closedCount: 0,
    seq: 0,
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(426)
    res.end('Upgrade Required')
  })

  function sendJson(socket, obj) {
    if (socket.destroyed || !socket.writable) return
    socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), 'utf8')))
  }

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) return socket.destroy()
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'))

    state.connectionCount++
    state.activeSockets.add(socket)
    const nonce = `nonce-${state.connectionCount}-${Date.now()}`
    const challengeTs = Date.now()
    let pending = Buffer.alloc(0)

    socket.on('close', () => {
      state.activeSockets.delete(socket)
      state.closedCount++
    })

    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk])
      const { frames, remaining } = decodeWsFrames(pending)
      pending = remaining
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          socket.write(encodeWsFrame(0x08, Buffer.alloc(0)))
          socket.end()
          return
        }
        if (frame.opcode === 0x09) {
          socket.write(encodeWsFrame(0x0a, frame.payload))
          continue
        }
        if (frame.opcode !== 0x01) continue
        const msg = JSON.parse(frame.payload.toString('utf8'))
        if (msg.type !== 'req') continue
        state.receivedRequests.push(msg)
        assert.equal(FORBIDDEN_WRITE_METHODS.has(msg.method), false, `Read-only client must never call ${msg.method}`)

        if (msg.method === 'connect') {
          state.connectFrames.push(msg.params)
          verifyConnectDeviceSignature(msg.params, nonce, challengeTs)
          if (state.expectedToken !== null && msg.params.auth?.token !== state.expectedToken) {
            sendJson(socket, {
              type: 'res',
              id: msg.id,
              ok: false,
              error: { code: 'UNAUTHORIZED', message: 'invalid gateway token' },
            })
            socket.end()
            return
          }
          if (state.pairingRequired) {
            sendJson(socket, {
              type: 'res',
              id: msg.id,
              ok: false,
              error: state.pairingRequired,
            })
            socket.end()
            return
          }
          sendJson(socket, {
            type: 'res',
            id: msg.id,
            ok: true,
            payload: {
              type: 'hello-ok',
              protocol: 4,
              server: { version: '2026.12.0', connId: `conn-${state.connectionCount}` },
              features: state.features,
              snapshot: {
                presence: state.presence,
                stateVersion: { presence: 1, health: 1 },
                uptimeMs: 1000,
                sessionDefaults: state.sessionDefaults,
              },
              auth: {
                role: 'operator',
                scopes: ['operator.read', 'operator.approvals'],
              },
              policy: { maxPayload: 26214400, tickIntervalMs: 15000 },
            },
          })
          continue
        }

        if (msg.method === 'sessions.list') {
          sendJson(socket, {
            type: 'res',
            id: msg.id,
            ok: true,
            payload: {
              ts: Date.now(),
              path: 'sessions.json',
              count: state.sessions.length,
              defaults: { modelProvider: 'anthropic', model: 'claude-sonnet-4-5', contextTokens: 200000 },
              sessions: state.sessions,
            },
          })
          continue
        }

        if (msg.method === 'sessions.subscribe') {
          sendJson(socket, { type: 'res', id: msg.id, ok: true, payload: { subscribed: true } })
          continue
        }

        if (msg.method === 'exec.approval.list') {
          sendJson(socket, { type: 'res', id: msg.id, ok: true, payload: { approvals: state.pendingApprovals } })
          continue
        }

        if (msg.method === 'system-presence') {
          sendJson(socket, { type: 'res', id: msg.id, ok: true, payload: state.presence })
          continue
        }

        sendJson(socket, { type: 'res', id: msg.id, ok: false, error: { code: 'UNKNOWN_METHOD', message: msg.method } })
      }
    })

    sendJson(socket, {
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce, ts: challengeTs },
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  t.after(async () => {
    for (const s of state.activeSockets) s.destroy()
    await new Promise(resolve => server.close(resolve))
  })

  return {
    port,
    url: `ws://127.0.0.1:${port}`,
    state,
    broadcastEvent(event, payload) {
      const frame = { type: 'event', event, payload, seq: ++state.seq }
      for (const s of state.activeSockets) sendJson(s, frame)
    },
  }
}

async function startServedHarness(t, { homeDir, env, openclawGateway } = {}) {
  const sockDir = await mkdtemp('/tmp/am-ocgw-')
  const sockPath = join(sockDir, 'in.sock')
  const parentInput = new PassThrough()
  const output = new PassThrough()
  const snapshots = []
  const rawLines = []
  const lines = createInterface({ input: output })
  lines.on('line', line => {
    rawLines.push(line)
    const parsed = JSON.parse(line)
    assert.equal(validReadModel(parsed), true, `Invalid read model: ${line}`)
    snapshots.push(parsed)
  })

  const serving = serve({
    path: sockPath,
    parentInput,
    output,
    homeDir,
    env,
    openclawGateway,
  })

  t.after(async () => {
    parentInput.end()
    await serving
    lines.close()
    output.end()
    await rm(sockDir, { recursive: true, force: true })
  })

  await t.waitFor(() => assert.ok(snapshots.length >= 1))
  return {
    sockPath,
    snapshots,
    rawLines,
    latest: () => snapshots.at(-1),
    stop: async () => {
      parentInput.end()
      await serving
    },
  }
}

test('before explicit OpenClaw setup, serve() never reads gateway token or initiates any local Gateway WS connection', async t => {
  const SECRET = 'OC_TOKEN_MUST_NOT_BE_READ_12345'
  const gw = await createFakeGatewayServer(t, { expectedToken: SECRET })
  const homeDir = await mkdtemp('/tmp/am-ocgw-optout-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))

  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    gateway: {
      mode: 'local',
      port: ${gw.port},
      auth: { mode: 'token', token: '${SECRET}' },
    },
  }\n`, { mode: 0o600 })

  let envTokenReads = 0
  const env = { HOME: homeDir }
  Object.defineProperty(env, 'OPENCLAW_GATEWAY_TOKEN', {
    enumerable: true,
    get() {
      envTokenReads++
      return SECRET
    },
  })

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })

  await delay(150)
  assert.equal(gw.state.connectionCount, 0, 'Must never connect before explicit opt-in setup')
  assert.equal(envTokenReads, 0, 'Must never read OPENCLAW_GATEWAY_TOKEN before explicit opt-in setup')
  assert.deepEqual(served.latest().sessions, [])
})

test('opt-in OpenClaw Gateway WS refuses remote gateway mode and non-loopback URLs', async t => {
  const SECRET = 'OC_REMOTE_SECRET_999'
  const gw = await createFakeGatewayServer(t, { expectedToken: SECRET })
  const homeDir = await mkdtemp('/tmp/am-ocgw-remote-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))

  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    gateway: {
      mode: 'remote',
      port: ${gw.port},
      auth: { mode: 'token', token: '${SECRET}' },
    },
  }\n`, { mode: 0o600 })

  const env = { HOME: homeDir, OPENCLAW_GATEWAY_URL: 'ws://192.168.1.50:18789' }
  const setupCtx = { homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }
  await applyPlan(await planSetup(setupCtx))

  await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })

  await delay(150)
  assert.equal(gw.state.connectionCount, 0, 'Must refuse remote gateway.mode and non-loopback URL')
})

test('after explicit OpenClaw setup, serve() completes Protocol v4 Ed25519 handshake with in-memory token and zero secret leakage', async t => {
  const SECRET = 'OC_IN_MEMORY_SECRET_TOKEN_777'
  const gw = await createFakeGatewayServer(t, {
    expectedToken: SECRET,
    presence: [
      {
        connectionId: 'tui-1',
        clientId: 'openclaw-tui',
        host: 'openclaw-tui',
        mode: 'ui',
        watchedSessions: ['agent:main:main'],
        ts: Date.now(),
      },
    ],
    sessions: [
      {
        key: 'agent:main:main',
        agentId: 'main',
        label: 'Default TUI',
        modelProvider: 'anthropic',
        model: 'claude-sonnet-4-5',
        workspaceDir: '/tmp/oc-repo',
        status: 'done',
      },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-v4-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))

  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    // Local gateway config with env token substitution
    gateway: {
      mode: 'local',
      port: ${gw.port},
      auth: { mode: 'token', token: '\${OPENCLAW_GATEWAY_TOKEN}' },
    },
  }\n`, { mode: 0o600 })

  const env = { HOME: homeDir, OPENCLAW_GATEWAY_TOKEN: SECRET }
  const setupCtx = { homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }
  await applyPlan(await planSetup(setupCtx))

  const observerJson = await readFile(join(homeDir, '.agent-monitor', 'openclaw', 'gateway-observer.json'), 'utf8')
  assert.doesNotMatch(observerJson, new RegExp(SECRET), 'gateway-observer.json must never persist gateway token')

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })

  await t.waitFor(() => {
    assert.equal(gw.state.connectFrames.length, 1)
    assert.equal(served.latest().sessions.length, 1)
  })

  const connect = gw.state.connectFrames[0]
  assert.equal(connect.minProtocol, 3)
  assert.equal(connect.maxProtocol, 4)
  assert.equal(connect.client.id, 'gateway-client')
  assert.equal(connect.client.displayName, 'agent-monitor')
  assert.equal(connect.client.mode, 'backend')
  assert.equal(connect.role, 'operator')
  assert.deepEqual(connect.scopes, ['operator.read', 'operator.approvals'])
  assert.ok(connect.caps.includes('tool-events'))

  const session = served.latest().sessions[0]
  assert.equal(session.harness, 'openclaw')
  assert.equal(session.root_instance_id, 'openclaw:agent:main:main')
  assert.equal(session.aggregated_state, 'finished')
  assert.equal(served.rawLines.join('\n').includes(SECRET), false, 'Secret token must never appear in NDJSON output')
})

test('strict TUI filter excludes IM/WebChat/Cron/Heartbeat, converges on TUI disconnect, handles authoritative approvals, canonical states, and sessions_spawn subagents with schema-valid frames', async t => {
  const SECRET = 'SECRET_PROMPT_AND_TOKEN_98765'
  const gw = await createFakeGatewayServer(t, {
    expectedToken: SECRET,
    presence: [
      { connectionId: 'tui-a', mode: 'tui', watchedSessions: ['agent:main:tui-main'], ts: Date.now() },
      { connectionId: 'webchat-1', clientId: 'webchat-ui', mode: 'webchat', watchedSessions: ['agent:main:webchat:1'], ts: Date.now() },
      { connectionId: 'tg-1', clientId: 'telegram-bot', mode: 'backend', watchedSessions: ['agent:main:telegram:42'], ts: Date.now() },
    ],
    sessions: [
      {
        key: 'agent:main:tui-main',
        agentId: 'main',
        label: 'Main Interactive TUI',
        workspaceDir: '/tmp/workspace-tui',
        modelProvider: 'anthropic',
        model: 'claude-sonnet-4-5',
        status: 'idle',
      },
      {
        key: 'agent:main:telegram:42',
        channel: 'telegram',
        createdVia: 'channel',
        label: 'Telegram DM',
        status: 'running',
        hasActiveRun: true,
      },
      {
        key: 'agent:main:discord:99',
        channel: 'discord',
        createdVia: 'channel',
        label: 'Discord Thread',
        status: 'running',
      },
      {
        key: 'agent:main:slack:77',
        channel: 'slack',
        createdVia: 'channel',
        label: 'Slack Ops',
        status: 'running',
      },
      {
        key: 'agent:main:webchat:1',
        channel: 'webchat',
        label: 'WebChat',
        status: 'running',
      },
      {
        key: 'cron:daily-digest',
        createdVia: 'cron',
        isBackground: true,
        label: 'Daily Cron',
        status: 'running',
      },
      {
        key: 'agent:main:heartbeat',
        isHeartbeat: true,
        isBackground: true,
        label: 'Heartbeat',
        status: 'running',
      },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-filter-')
  const sockDir = await mkdtemp('/tmp/am-ocgw-s-')
  t.after(async () => {
    await rm(homeDir, { recursive: true, force: true })
    await rm(sockDir, { recursive: true, force: true })
  })

  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    gateway: { mode: 'local', port: ${gw.port}, auth: { mode: 'token', token: '${SECRET}' } },
  }\n`, { mode: 0o600 })

  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  // Direct UDS listen + MonitorCore seam so we validate EVERY individual wire frame with validFrame AND every snapshot with validReadModel!
  const sockPath = join(sockDir, 'ingest.sock')
  const core = new MonitorCore()
  const frames = []
  const endpoint = await listen({
    ingest(frame, id) {
      frames.push(frame)
      assert.equal(validFrame(frame), true, `Invalid v1 frame: ${JSON.stringify(frame)}`)
      core.ingest(frame, id)
      assert.equal(validReadModel(core.snapshot()), true)
    },
    eof(id) { core.eof(id) },
    record(counter) { core.record(counter) },
  }, { path: sockPath })

  const controller = new AbortController()
  const running = watchOpenClawGateway({
    path: sockPath,
    signal: controller.signal,
    homeDir,
    env,
    listLocalProcesses: async () => [],
  })

  t.after(async () => {
    controller.abort()
    await running
    await endpoint.close()
  })

  // 1. Only the TUI-bound session enters MonitorCore; IM/WebChat/Cron/Heartbeat are completely filtered out
  await t.waitFor(() => {
    const sessions = core.snapshot().sessions
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].root_instance_id, 'openclaw:agent:main:tui-main')
  })

  // Noise events from excluded channels & heartbeats must never create sessions
  gw.broadcastEvent('agent', {
    runId: 'run-tg',
    seq: 1,
    stream: 'lifecycle',
    ts: Date.now(),
    sessionKey: 'agent:main:telegram:42',
    data: { phase: 'start' },
  })
  gw.broadcastEvent('exec.approval.requested', {
    id: 'appr-tg',
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    request: { sessionKey: 'agent:main:telegram:42', command: `echo ${SECRET}` },
  })
  gw.broadcastEvent('agent', {
    runId: 'run-hb',
    seq: 2,
    stream: 'lifecycle',
    ts: Date.now(),
    sessionKey: 'agent:main:tui-main',
    isHeartbeat: true,
    data: { phase: 'start' },
  })

  // 2. Working -> tool -> compaction -> authoritative exec.approval.requested/resolved -> finished
  gw.broadcastEvent('agent', {
    runId: 'run-1',
    seq: 3,
    stream: 'lifecycle',
    ts: Date.now(),
    sessionKey: 'agent:main:tui-main',
    data: { phase: 'start' },
  })
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.equal(s.aggregated_state, 'working')
    assert.equal(s.root_reason, 'running')
  })

  gw.broadcastEvent('agent', {
    runId: 'run-1',
    seq: 4,
    stream: 'compaction',
    ts: Date.now(),
    sessionKey: 'agent:main:tui-main',
    data: { phase: 'start' },
  })
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.equal(s.aggregated_state, 'working')
    assert.equal(s.root_reason, 'compacting')
  })
  gw.broadcastEvent('agent', {
    runId: 'run-1',
    seq: 5,
    stream: 'compaction',
    ts: Date.now(),
    sessionKey: 'agent:main:tui-main',
    data: { phase: 'end' },
  })

  // Authoritative exec.approval.requested -> waiting_input (permission_approval)
  gw.broadcastEvent('exec.approval.requested', {
    id: 'appr-exec-1',
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    request: {
      sessionKey: 'agent:main:tui-main',
      runId: 'run-1',
      command: `curl -H "Authorization: Bearer ${SECRET}" https://internal.example`,
    },
  })
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.equal(s.aggregated_state, 'waiting_input')
    assert.equal(s.root_reason, 'permission_approval')
    assert.equal(s.instances[0].pending_blockers.length, 1)
    assert.equal(s.instances[0].pending_blockers[0].kind, 'permission_approval')
  })

  // Authoritative exec.approval.resolved (without repeating request.sessionKey!) -> resumes working
  gw.broadcastEvent('exec.approval.resolved', {
    id: 'appr-exec-1',
    decision: 'allow-once',
    ts: Date.now(),
  })
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.equal(s.aggregated_state, 'working')
    assert.equal(s.instances[0].pending_blockers.length, 0)
  })

  // 3. sessions_spawn subagent linked via spawnedBy -> explicit parent_instance_id aggregation
  gw.broadcastEvent('sessions.changed', {
    session: {
      key: 'agent:main:subagent:research-1',
      spawnedBy: 'agent:main:tui-main',
      createdVia: 'spawn',
      label: 'Research Subagent',
      status: 'running',
      hasActiveRun: true,
    },
  })
  await t.waitFor(() => {
    const sessions = core.snapshot().sessions
    assert.equal(sessions.length, 1, 'Subagent must aggregate into parent TUI session')
    assert.equal(sessions[0].instances.length, 2)
    const child = sessions[0].instances.find(i => i.instance_id === 'openclaw:agent:main:subagent:research-1')
    assert.equal(child?.parent_instance_id, 'openclaw:agent:main:tui-main')
    assert.equal(child?.primary_state, 'working')
  })

  // 4. chat delta (secret must not leak) -> chat aborted (user_interrupted), immune to trailing lifecycle:end
  gw.broadcastEvent('chat', {
    runId: 'run-1',
    sessionKey: 'agent:main:tui-main',
    seq: 6,
    state: 'delta',
    deltaText: `sensitive assistant output ${SECRET}`,
  })
  gw.broadcastEvent('chat', {
    runId: 'run-1',
    sessionKey: 'agent:main:tui-main',
    seq: 7,
    state: 'aborted',
    stopReason: 'user_abort',
  })
  gw.broadcastEvent('agent', {
    runId: 'run-1',
    seq: 8,
    stream: 'lifecycle',
    ts: Date.now(),
    sessionKey: 'agent:main:tui-main',
    data: { phase: 'end' },
  })
  await t.waitFor(() => {
    const root = core.snapshot().sessions[0].instances.find(i => i.instance_id === 'openclaw:agent:main:tui-main')
    assert.equal(root?.primary_state, 'idle')
    assert.equal(root?.reason, 'user_interrupted')
  })

  // 5. chat error -> error state, and new turn -> chat final -> finished
  gw.broadcastEvent('chat', {
    runId: 'run-2',
    sessionKey: 'agent:main:tui-main',
    seq: 9,
    state: 'error',
    errorKind: 'rate_limit',
    errorMessage: `Rate limited with token ${SECRET}`,
  })
  await t.waitFor(() => {
    const root = core.snapshot().sessions[0].instances.find(i => i.instance_id === 'openclaw:agent:main:tui-main')
    assert.equal(root?.primary_state, 'error')
    assert.equal(root?.reason, 'quota_exhausted')
  })

  gw.broadcastEvent('chat', {
    runId: 'run-3',
    sessionKey: 'agent:main:tui-main',
    seq: 10,
    state: 'status',
    phase: 'starting_model',
  })
  gw.broadcastEvent('chat', {
    runId: 'run-3',
    sessionKey: 'agent:main:tui-main',
    seq: 11,
    state: 'final',
  })
  await t.waitFor(() => {
    const root = core.snapshot().sessions[0].instances.find(i => i.instance_id === 'openclaw:agent:main:tui-main')
    assert.equal(root?.primary_state, 'finished')
    assert.equal(root?.reason, 'turn_completed')
  })

  // 6. Last TUI client disconnects -> parent and subagent converge out cleanly as ended/exited
  gw.broadcastEvent('presence', {
    presence: [
      { connectionId: 'tui-a', mode: 'tui', reason: 'disconnect', watchedSessions: ['agent:main:tui-main'], ts: Date.now() },
      { connectionId: 'webchat-1', clientId: 'webchat-ui', mode: 'webchat', watchedSessions: ['agent:main:webchat:1'], ts: Date.now() },
    ],
  })
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.ok(s.instances.every(i => i.lifecycle === 'ended' && i.primary_state === 'finished' && i.reason === 'exited'))
  })

  // Zero secret/content leakage across ALL emitted frames and read models
  assert.equal(JSON.stringify(frames).includes(SECRET), false, 'Secret must never appear in any frame')
  assert.equal(JSON.stringify(core.snapshot()).includes(SECRET), false, 'Secret must never appear in read model')
})

test('deterministic openclaw tui process matching binds single/--session/presence PIDs (shared: false) and degrades ambiguous multi-TUI safely', async t => {
  const startedA = '2026-12-29T11:50:00.000Z'
  const startedB = '2026-12-29T11:51:00.000Z'
  const startedC = '2026-12-29T11:52:00.000Z'
  const startedD = '2026-12-29T11:53:00.000Z'

  // Scenario A: Single default openclaw tui (ignoring --local, chat, terminal, gateway, agent, zombie) -> shared: false
  let processList = [
    { pid: 3001, started_at: startedA, args: 'openclaw tui' },
    { pid: 3002, started_at: startedA, args: 'openclaw tui --local' },
    { pid: 3003, started_at: startedA, args: 'openclaw chat' },
    { pid: 3004, started_at: startedA, args: 'openclaw terminal' },
    { pid: 3005, started_at: startedA, args: 'openclaw gateway run' },
    { pid: 3006, started_at: startedA, args: 'openclaw agent --message hi' },
    { pid: 3007, started_at: startedA, stat: 'Z+', args: 'openclaw tui' },
  ]

  const gw = await createFakeGatewayServer(t, {
    presence: [
      { connectionId: 'c1', mode: 'tui', watchedSessions: ['agent:main:main'], ts: Date.now() },
    ],
    sessions: [
      { key: 'agent:main:main', agentId: 'main', label: 'Single TUI', workspaceDir: '/tmp/ws1', status: 'running', hasActiveRun: true },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-proc-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: {
      listLocalProcesses: async () => processList,
      processRefreshMs: 40,
    },
  })

  await t.waitFor(() => {
    const inst = served.latest().sessions.find(s => s.root_instance_id === 'openclaw:agent:main:main')?.instances[0]
    assert.deepEqual(inst?.process, { pid: 3001, started_at: startedA, shared: false })
  })

  // Scenario B: A second bare openclaw tui opens -> becomes ambiguous -> immediately flips shared: true (degrades to read-only!)
  processList = [
    { pid: 3001, started_at: startedA, args: 'openclaw tui' },
    { pid: 3010, started_at: startedB, args: 'openclaw tui' },
  ]
  await t.waitFor(() => {
    const inst = served.latest().sessions.find(s => s.root_instance_id === 'openclaw:agent:main:main')?.instances[0]
    assert.equal(inst?.process?.shared, true, 'Dynamic ambiguity must flip shared=true to prevent misjump')
  })

  // Scenario C: Multi-session deterministic bindings via --session, --agent, presence.pid, alongside ambiguous bare session!
  processList = [
    { pid: 4001, started_at: startedA, args: 'node /usr/local/bin/openclaw tui --session agent:main:work' },
    { pid: 4002, started_at: startedB, args: 'openclaw tui --agent coder' },
    { pid: 4003, started_at: startedC, args: 'openclaw tui' },
    { pid: 4004, started_at: startedD, args: 'openclaw tui' },
    { pid: 4005, started_at: startedD, args: 'openclaw tui' },
  ]
  gw.state.sessions = [
    { key: 'agent:main:work', agentId: 'main', label: 'Flag Session', workspaceDir: '/tmp/work', status: 'running' },
    { key: 'agent:coder:main', agentId: 'coder', label: 'Agent Session', workspaceDir: '/tmp/coder', status: 'running' },
    { key: 'agent:main:presence-bound', agentId: 'main', label: 'Presence Bound', workspaceDir: '/tmp/pres', status: 'running' },
    { key: 'agent:main:ambiguous', agentId: 'main', label: 'Ambiguous Session', workspaceDir: '/tmp/amb', status: 'running' },
  ]
  gw.broadcastEvent('presence', {
    presence: [
      { connectionId: 'c-work', mode: 'tui', watchedSessions: ['agent:main:work'], ts: Date.now() },
      { connectionId: 'c-coder', clientId: 'openclaw-tui', mode: 'ui', watchedSessions: ['agent:coder:main'], ts: Date.now() },
      { connectionId: 'c-pres', mode: 'tui', pid: 4003, watchedSessions: ['agent:main:presence-bound'], ts: Date.now() },
      { connectionId: 'c-amb', mode: 'tui', watchedSessions: ['agent:main:ambiguous'], ts: Date.now() },
    ],
  })

  await t.waitFor(() => {
    const byRoot = new Map(served.latest().sessions.map(s => [s.root_instance_id, s.instances[0]]))
    assert.deepEqual(byRoot.get('openclaw:agent:main:work')?.process, { pid: 4001, started_at: startedA, shared: false })
    assert.deepEqual(byRoot.get('openclaw:agent:coder:main')?.process, { pid: 4002, started_at: startedB, shared: false })
    assert.deepEqual(byRoot.get('openclaw:agent:main:presence-bound')?.process, { pid: 4003, started_at: startedC, shared: false })
    assert.equal(byRoot.get('openclaw:agent:main:ambiguous')?.process, null, 'Ambiguous bare session must omit process')
  })
})

test('pairing required halts reconnect spam, records non-secret guidance for setup-rpc inspect, and auto-clears upon approval', async t => {
  const SECRET = 'SECRET_PAIRING_TOKEN_55555'
  const gw = await createFakeGatewayServer(t, {
    expectedToken: SECRET,
    pairingRequired: {
      code: 'NOT_PAIRED',
      message: `pairing required: device not approved (token ${SECRET})`,
      details: {
        code: 'PAIRING_REQUIRED',
        requestId: 'req-approve-99',
      },
    },
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:main'], ts: Date.now() }],
    sessions: [{ key: 'agent:main:main', label: 'Paired TUI', status: 'idle' }],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-pair-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    gateway: { mode: 'local', port: ${gw.port}, auth: { mode: 'token', token: '${SECRET}' } },
  }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: {
      listLocalProcesses: async () => [],
      pairingRetryMs: 350,
      reconnectMinMs: 25,
    },
  })

  // Wait for first pairing rejection and confirm zero high-frequency spam retries during backoff window
  const statusPath = join(homeDir, '.agent-monitor', 'openclaw', 'gateway-status.json')
  await t.waitFor(async () => {
    const raw = await readFile(statusPath, 'utf8')
    assert.match(raw, /pairing_required/)
    assert.match(raw, /req-approve-99/)
    assert.doesNotMatch(raw, new RegExp(SECRET))
  })
  await delay(180)
  assert.equal(gw.state.connectionCount, 1, 'pairing required must pause reconnects instead of spamming')

  // setup-rpc inspect surfaces openclaw devices approve <requestId> with zero token leakage
  const inspected = await executeSetupRpc({
    action: 'inspect',
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw'],
  })
  assert.ok(inspected.harnesses[0].manualGuidance.some(g => g.includes('openclaw devices approve req-approve-99')))
  assert.doesNotMatch(JSON.stringify(inspected), new RegExp(SECRET))

  // Approve device on server -> next backoff retry succeeds and clears pairing status & guidance
  gw.state.pairingRequired = null
  await t.waitFor(() => {
    assert.equal(served.latest().sessions.length, 1)
    assert.equal(served.latest().sessions[0].root_instance_id, 'openclaw:agent:main:main')
  })

  const afterRecovery = await executeSetupRpc({
    action: 'inspect',
    homeDir,
    repoDir: REPO_ROOT,
    nodePath: process.execPath,
    pathEnv: '',
    isolateEnv: true,
    harnesses: ['openclaw'],
  })
  assert.deepEqual(afterRecovery.harnesses[0].manualGuidance, [])
})

test('live serve() connects on setup opt-in and immediately disconnects WS & stops retries on uninstall', async t => {
  const SECRET = 'SECRET_LIVE_TOGGLE_444'
  const gw = await createFakeGatewayServer(t, {
    expectedToken: SECRET,
    presence: [{ connectionId: 'tui-live', mode: 'tui', watchedSessions: ['agent:main:live'], ts: Date.now() }],
    sessions: [{ key: 'agent:main:live', label: 'Live TUI', status: 'running', hasActiveRun: true }],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-live-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{
    gateway: { mode: 'local', port: ${gw.port}, auth: { mode: 'token', token: '${SECRET}' } },
  }\n`, { mode: 0o600 })

  const env = { HOME: homeDir }
  const setupCtx = { homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }

  // 1. Start serve() BEFORE setup -> 0 connections
  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })
  await delay(100)
  assert.equal(gw.state.connectionCount, 0)

  // 2. Opt-in via setup -> live serve() automatically connects and reports session
  await applyPlan(await planSetup(setupCtx))
  await t.waitFor(() => {
    assert.equal(gw.state.connectionCount, 1)
    assert.equal(gw.state.activeSockets.size, 1)
    assert.equal(served.latest().sessions.length, 1)
    assert.equal(served.latest().sessions[0].root_instance_id, 'openclaw:agent:main:live')
  })

  // 3. Uninstall -> live serve() immediately disconnects WS and makes 0 further connections
  await applyPlan(await planUninstall(setupCtx))
  await t.waitFor(() => {
    assert.equal(gw.state.activeSockets.size, 0, 'Uninstall must immediately close Gateway WS')
    assert.ok(gw.state.closedCount >= 1)
    const liveSession = served.latest().sessions.find(s => s.root_instance_id === 'openclaw:agent:main:live')
    assert.ok(!liveSession || liveSession.instances.every(i => i.lifecycle === 'ended'))
  })
  await delay(150)
  assert.equal(gw.state.connectionCount, 1, 'Must never reconnect after uninstall')
})

test('bootstrap pending approvals, approval expiry, watchedSessions-less openclaw-tui fallback, and OPENCLAW_GATEWAY_PORT override work cleanly', async t => {
  const gw = await createFakeGatewayServer(t, {
    presence: [
      // Upstream openclaw tui without watchedSessions -> binds to sessionDefaults.mainSessionKey only
      { connectionId: 'tui-default', clientId: 'openclaw-tui', host: 'openclaw-tui', mode: 'ui', ts: Date.now() },
    ],
    sessions: [
      { key: 'agent:main:main', agentId: 'main', label: 'Main TUI', status: 'running', hasActiveRun: true },
      { key: 'agent:main:whatsapp:55', channel: 'whatsapp', createdVia: 'channel', label: 'WhatsApp', status: 'running' },
    ],
    pendingApprovals: [
      {
        id: 'appr-boot-1',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 180,
        request: { sessionKey: 'agent:main:main', runId: 'run-boot', command: 'rm -rf /tmp/test' },
      },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-boot-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  // Config has wrong port 19999; OPENCLAW_GATEWAY_PORT must take precedence!
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), '{ gateway: { mode: "local", port: 19999 } }\n', { mode: 0o600 })

  const env = { HOME: homeDir, OPENCLAW_GATEWAY_PORT: String(gw.port) }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })

  // Bootstraps main TUI session with pending approval (and excludes WhatsApp!)
  await t.waitFor(() => {
    const sessions = served.latest().sessions
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].root_instance_id, 'openclaw:agent:main:main')
    assert.equal(sessions[0].aggregated_state, 'waiting_input')
    assert.equal(sessions[0].root_reason, 'permission_approval')
  })

  // After expiresAtMs elapses, pending approval automatically resolves and session resumes working
  await t.waitFor(() => {
    const sessions = served.latest().sessions
    assert.equal(sessions[0].aggregated_state, 'working')
    assert.equal(sessions[0].instances[0].pending_blockers.length, 0)
  })
})

test('Gateway WS emits single bootstrap sync, closes UDS on disconnect to avoid zombies, and resets stale state/blockers cleanly on reconnect (F3)', async t => {
  const gw = await createFakeGatewayServer(t, {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:main'], ts: Date.now() }],
    sessions: [{ key: 'agent:main:main', agentId: 'main', label: 'Before Restart', status: 'running', hasActiveRun: true }],
    pendingApprovals: [
      {
        id: 'appr-pre-crash',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        request: { sessionKey: 'agent:main:main', runId: 'run-pre', command: 'echo hi' },
      },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-f3-')
  const sockDir = await mkdtemp('/tmp/am-ocgw-f3s-')
  t.after(async () => {
    await rm(homeDir, { recursive: true, force: true })
    await rm(sockDir, { recursive: true, force: true })
  })
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const sockPath = join(sockDir, 'in.sock')
  const core = new MonitorCore({ reconnectGraceMs: 80 })
  const frames = []
  let eofCount = 0
  const endpoint = await listen({
    ingest(frame, id) {
      frames.push(frame)
      assert.equal(validFrame(frame), true)
      core.ingest(frame, id)
    },
    eof(id) {
      eofCount++
      core.eof(id)
    },
    record(c) { core.record(c) },
  }, { path: sockPath })

  const controller = new AbortController()
  const running = watchOpenClawGateway({
    path: sockPath,
    signal: controller.signal,
    homeDir,
    env,
    listLocalProcesses: async () => [],
    reconnectMinMs: 250,
    reconnectMaxMs: 500,
  })
  t.after(async () => {
    controller.abort()
    await running
    await endpoint.close()
  })

  // 1. Initial connect: waiting_input with pending approval, and EXACTLY ONE bootstrap sync_start
  await t.waitFor(() => {
    const s = core.snapshot().sessions[0]
    assert.equal(s?.aggregated_state, 'waiting_input')
    assert.equal(s?.instances[0]?.pending_blockers.length, 1)
  })
  await delay(40)
  const initialBootSyncs = frames.filter(f => f.type === 'adapter.sync_start' && f.payload.reason === 'bootstrap')
  assert.equal(initialBootSyncs.length, 1, `Expected exactly 1 bootstrap sync_start, got ${initialBootSyncs.length}`)

  // 2. Simulate Gateway WS crash/restart: server clears old pending approval & session is now idle/done
  gw.state.pendingApprovals = []
  gw.state.sessions = [{ key: 'agent:main:main', agentId: 'main', label: 'After Restart', status: 'done' }]
  const framesBeforeDrop = frames.length
  for (const s of [...gw.state.activeSockets]) s.destroy()

  // UDS channel must close immediately (adapter.bye / EOF) so dead sessions are NOT heartbeated forever!
  await t.waitFor(() => {
    assert.ok(eofCount >= 1 || frames.slice(framesBeforeDrop).some(f => f.type === 'adapter.bye'), 'WS disconnect must close UDS channel')
  })
  await delay(100)
  core.tick()
  assert.equal(core.snapshot().sessions[0].aggregated_state, 'stale', 'Disconnected Gateway session must transition to stale, not zombie')

  // 3. After reconnect to restarted Gateway, old waiting_input & blockers must be gone and sync reason must be 'reconnect'
  await t.waitFor(() => {
    const after = frames.slice(framesBeforeDrop)
    assert.ok(after.some(f => f.type === 'adapter.sync_start' && f.payload.reason === 'reconnect'))
    const s = core.snapshot().sessions[0]
    assert.equal(s?.aggregated_state, 'finished')
    assert.equal(s?.root_reason, 'turn_completed')
    assert.equal(s?.instances[0]?.pending_blockers.length, 0)
    assert.equal(s?.instances[0]?.metadata.title, 'After Restart')
  })
})

test('Gateway WS UTF-8 truncates oversized metadata/tool_name with truncated=true (H3) and deduplicates stream=error by terminalRunId (#17)', async t => {
  const longTitle = '网关标题'.repeat(100) // 1200 bytes > 512
  const longModel = 'model-' + 'x'.repeat(200) // > 128 bytes
  const longTool = '工具_' + 't'.repeat(200) // > 128 bytes

  const gw = await createFakeGatewayServer(t, {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:trunc'], ts: Date.now() }],
    sessions: [{
      key: 'agent:main:trunc',
      agentId: 'main',
      label: longTitle,
      modelProvider: 'anthropic',
      model: longModel,
      status: 'idle',
    }],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-h3-')
  const sockDir = await mkdtemp('/tmp/am-ocgw-h3s-')
  t.after(async () => {
    await rm(homeDir, { recursive: true, force: true })
    await rm(sockDir, { recursive: true, force: true })
  })
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const sockPath = join(sockDir, 'in.sock')
  const core = new MonitorCore()
  const frames = []
  const endpoint = await listen({
    ingest(frame, id) {
      frames.push(frame)
      assert.equal(validFrame(frame), true)
      core.ingest(frame, id)
    },
    eof(id) { core.eof(id) },
    record(c) { core.record(c) },
  }, { path: sockPath })

  const controller = new AbortController()
  const running = watchOpenClawGateway({
    path: sockPath,
    signal: controller.signal,
    homeDir,
    env,
    listLocalProcesses: async () => [],
  })
  t.after(async () => {
    controller.abort()
    await running
    await endpoint.close()
  })

  await t.waitFor(() => {
    assert.ok(frames.some(f => f.type === 'state.snapshot' && f.instance_id === 'openclaw:agent:main:trunc'))
  })

  const snap = frames.find(f => f.type === 'state.snapshot' && f.instance_id === 'openclaw:agent:main:trunc')
  assert.equal(snap.truncated, true, 'Oversized title/model must set truncated=true')
  assert.ok(snap.payload.metadata.title?.endsWith('…'))
  assert.ok(Buffer.byteLength(snap.payload.metadata.title) <= 512)
  assert.ok(snap.payload.metadata.model?.endsWith('…'))
  assert.ok(Buffer.byteLength(snap.payload.metadata.model) <= 128)

  gw.broadcastEvent('agent', {
    runId: 'run-dedup',
    seq: 1,
    stream: 'tool',
    ts: Date.now(),
    sessionKey: 'agent:main:trunc',
    data: { toolName: longTool },
  })
  await t.waitFor(() => {
    assert.ok(frames.some(f => f.type === 'turn.activity' && f.instance_id === 'openclaw:agent:main:trunc'))
  })
  const toolFrame = frames.find(f => f.type === 'turn.activity' && f.instance_id === 'openclaw:agent:main:trunc')
  assert.equal(toolFrame.truncated, true, 'Oversized tool_name must set truncated=true')
  assert.ok(toolFrame.payload.tool_name?.endsWith('…'))
  assert.ok(Buffer.byteLength(toolFrame.payload.tool_name) <= 128)

  // Abort run-dedup, then send trailing stream='error' with the SAME runId -> must be deduplicated (stays idle/user_interrupted!)
  gw.broadcastEvent('chat', {
    runId: 'run-dedup',
    sessionKey: 'agent:main:trunc',
    seq: 2,
    state: 'aborted',
  })
  gw.broadcastEvent('agent', {
    runId: 'run-dedup',
    seq: 3,
    stream: 'error',
    ts: Date.now(),
    sessionKey: 'agent:main:trunc',
    data: { error: 'trailing abort error' },
  })
  await delay(60)
  const inst = core.snapshot().sessions[0].instances[0]
  assert.equal(inst.primary_state, 'idle')
  assert.equal(inst.reason, 'user_interrupted')
  assert.equal(frames.some(f => f.type === 'error.occurred'), false)
})

test('Gateway WS refreshes sessions.list for newly introduced presence TUI sessions and emits state.snapshot on sessions.changed metadata updates (F6)', async t => {
  const gw = await createFakeGatewayServer(t, {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:initial'], ts: Date.now() }],
    sessions: [
      { key: 'agent:main:initial', agentId: 'main', label: 'Initial Title', workspaceDir: '/tmp/ws-initial', status: 'idle' },
    ],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-f6-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: { listLocalProcesses: async () => [] },
  })

  await t.waitFor(() => {
    const s = served.latest().sessions.find(x => x.root_instance_id === 'openclaw:agent:main:initial')
    assert.equal(s?.instances[0]?.metadata.title, 'Initial Title')
  })

  // 1. sessions.changed updates metadata while session stays idle -> must emit snapshot immediately!
  gw.broadcastEvent('sessions.changed', {
    session: {
      key: 'agent:main:initial',
      agentId: 'main',
      label: 'Renamed Title',
      workspaceDir: '/tmp/ws-renamed',
      modelProvider: 'openai',
      model: 'gpt-5',
      status: 'idle',
    },
  })
  await t.waitFor(() => {
    const s = served.latest().sessions.find(x => x.root_instance_id === 'openclaw:agent:main:initial')
    assert.equal(s?.instances[0]?.metadata.title, 'Renamed Title')
    assert.equal(s?.instances[0]?.metadata.workspace_root, '/tmp/ws-renamed')
    assert.equal(s?.instances[0]?.metadata.model, 'openai/gpt-5')
  })

  // 2. Post-bootstrap presence announces a brand-new TUI sessionKey absent from knownSessions -> refreshes sessions.list to fetch metadata!
  gw.state.sessions = [
    ...gw.state.sessions,
    {
      key: 'agent:main:late-tui',
      agentId: 'main',
      label: 'Late TUI Session',
      workspaceDir: '/tmp/ws-late',
      modelProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      status: 'idle',
    },
  ]
  gw.broadcastEvent('presence', {
    presence: [
      { connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:initial'], ts: Date.now() },
      { connectionId: 'tui-2', mode: 'tui', watchedSessions: ['agent:main:late-tui'], ts: Date.now() },
    ],
  })
  await t.waitFor(() => {
    const late = served.latest().sessions.find(x => x.root_instance_id === 'openclaw:agent:main:late-tui')
    assert.equal(late?.instances[0]?.metadata.title, 'Late TUI Session')
    assert.equal(late?.instances[0]?.metadata.workspace_root, '/tmp/ws-late')
    assert.equal(late?.instances[0]?.metadata.model, 'anthropic/claude-sonnet-4-5')
  })
})

test('Gateway WS discards out-of-order stale refreshProcessBindings completions so ambiguity degradation is never overwritten (F8)', async t => {
  const startedA = '2026-12-29T11:50:00.000Z'
  const startedB = '2026-12-29T11:51:00.000Z'
  const singleProcs = [{ pid: 7001, started_at: startedA, args: 'openclaw tui' }]
  const ambiguousProcs = [
    { pid: 7001, started_at: startedA, args: 'openclaw tui' },
    { pid: 7002, started_at: startedB, args: 'openclaw tui' },
  ]

  let callCount = 0
  let resolveStaleCall
  let staleCallStarted

  const gw = await createFakeGatewayServer(t, {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:race'], ts: Date.now() }],
    sessions: [{ key: 'agent:main:race', agentId: 'main', label: 'Race Session', status: 'running', hasActiveRun: true }],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-f8-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  await writeFile(join(homeDir, '.openclaw', 'openclaw.json'), `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: {
      processRefreshMs: 60_000,
      listLocalProcesses() {
        callCount++
        if (callCount === 1) return Promise.resolve(singleProcs)
        if (callCount === 2) {
          staleCallStarted?.()
          return new Promise(resolve => { resolveStaleCall = () => resolve(singleProcs) })
        }
        return Promise.resolve(ambiguousProcs)
      },
    },
  })

  // Initial bootstrap binds unique PID 7001 (shared: false)
  await t.waitFor(() => {
    const inst = served.latest().sessions[0]?.instances[0]
    assert.deepEqual(inst?.process, { pid: 7001, started_at: startedA, shared: false })
  })

  // Trigger call #2 (slow stale single-PID ps), wait for it to start, then trigger call #3 (fast ambiguous ps)
  const call2Started = new Promise(resolve => { staleCallStarted = resolve })
  gw.broadcastEvent('presence', {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:race'], ts: Date.now() }],
  })
  await call2Started

  gw.broadcastEvent('presence', {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:race'], ts: Date.now() }],
  })
  await t.waitFor(() => {
    const inst = served.latest().sessions[0]?.instances[0]
    assert.equal(inst?.process?.shared, true, 'Newer ambiguous scan must degrade to shared=true')
  })

  // Now resolve the older stale call #2 with singleProcs -> MUST be discarded!
  resolveStaleCall()
  await delay(80)
  const instAfter = served.latest().sessions[0]?.instances[0]
  assert.equal(instAfter?.process?.shared, true, 'Stale ps completion must NEVER overwrite newer ambiguity degradation')
})

test('Gateway WS recovers automatically via backoff/config watch after resolveLocalGatewayConnection transiently returns null (F9)', async t => {
  const gw = await createFakeGatewayServer(t, {
    presence: [{ connectionId: 'tui-1', mode: 'tui', watchedSessions: ['agent:main:recover'], ts: Date.now() }],
    sessions: [{ key: 'agent:main:recover', agentId: 'main', label: 'Recovered TUI', status: 'idle' }],
  })

  const homeDir = await mkdtemp('/tmp/am-ocgw-f9-')
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const configPath = join(homeDir, '.openclaw', 'openclaw.json')
  await mkdir(join(homeDir, '.openclaw'), { recursive: true })
  // First write valid config so setup succeeds, then simulate transient half-written/remote config
  await writeFile(configPath, `{ gateway: { mode: 'remote', port: ${gw.port} } }\n`, { mode: 0o600 })
  const env = { HOME: homeDir }
  await applyPlan(await planSetup({ homeDir, env, pathEnv: '', repoDir: REPO_ROOT, harnesses: ['openclaw'] }))

  const served = await startServedHarness(t, {
    homeDir,
    env,
    openclawGateway: {
      listLocalProcesses: async () => [],
      reconnectMinMs: 40,
      reconnectMaxMs: 120,
    },
  })

  // Initially mode='remote' -> resolveLocalGatewayConnection returns null -> 0 connections
  await delay(100)
  assert.equal(gw.state.connectionCount, 0)

  // Now user fixes openclaw.json to mode='local' -> watcher/backoff recovers without restarting serve()!
  await writeFile(configPath, `{ gateway: { mode: 'local', port: ${gw.port} } }\n`, { mode: 0o600 })

  await t.waitFor(() => {
    assert.ok(gw.state.connectionCount >= 1, 'Gateway WS must recover once config becomes valid local')
    const s = served.latest().sessions.find(x => x.root_instance_id === 'openclaw:agent:main:recover')
    assert.equal(s?.instances[0]?.metadata.title, 'Recovered TUI')
  })
})
