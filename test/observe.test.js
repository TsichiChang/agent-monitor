import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MonitorCore } from '../src/core.js'
import { mirror, scan, watch } from '../src/observe.js'
import { validFrame, validReadModel } from '../src/schema.js'
import { listen } from '../src/transport.js'

function setEnv(t, key, value) {
  const saved = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  })
}

test.beforeEach(t => setEnv(t, 'AGENT_MONITOR_DISABLED', ''))

async function startCoreEndpoint(t) {
  const dir = mkdtempSync('/tmp/am-obs-')
  const path = `${dir}/ingest.sock`
  const core = new MonitorCore()
  const frames = []
  const errors = []
  const eofs = []
  const endpoint = await listen({
    ingest(frame, connectionId) {
      assert.ok(validFrame(frame), JSON.stringify(validFrame.errors))
      frames.push(frame)
      core.ingest(frame, connectionId)
      assert.ok(validReadModel(core.snapshot()), JSON.stringify(validReadModel.errors))
    },
    eof(connectionId) {
      eofs.push(connectionId)
      core.eof(connectionId)
    },
    record(counter) {
      errors.push(counter)
      core.record(counter)
    },
  }, { path })
  t.after(async () => {
    await endpoint.close()
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })
  return {
    path,
    core,
    frames,
    eofs,
    instance(id) {
      return core.snapshot().sessions.flatMap(s => s.instances).find(i => i.instance_id === id)
    },
  }
}

function snap(id, primary_state = 'working', extra = {}) {
  const { occurred_at, ...payloadExtra } = extra
  return {
    type: 'state.snapshot',
    instance_id: id,
    ...(occurred_at !== undefined && { occurred_at }),
    payload: {
      primary_state,
      lifecycle: 'alive',
      confidence: 'authoritative',
      ...payloadExtra,
    },
  }
}

test('scan() normalizes canonical { snapshots, scope } results, legacy array scanners, and rejects invalid outputs', async () => {
  const controller = new AbortController()
  const prior = [snap('codex:prev', 'working', { occurred_at: '2026-12-20T00:00:00.000Z' })]
  let receivedArgs

  const fullResult = await scan({
    async scan(args) {
      receivedArgs = args
      return {
        scope: 'full',
        snapshots: [
          snap('codex:explicit', 'working', { occurred_at: '2026-12-20T00:01:00.000Z' }),
          snap('codex:fallback', 'idle'),
        ],
      }
    },
  }, { signal: controller.signal, previousSnapshots: prior })

  assert.equal(receivedArgs.signal, controller.signal)
  assert.equal(receivedArgs.previousSnapshots, prior)
  assert.equal(fullResult.scope, 'full')
  assert.equal(fullResult.snapshots[0].occurred_at, '2026-12-20T00:01:00.000Z')
  assert.ok(Number.isFinite(Date.parse(fullResult.snapshots[1].occurred_at)))

  const defaultScope = await scan({
    async scan() {
      return { snapshots: [snap('codex:a')] }
    },
  })
  assert.equal(defaultScope.scope, 'full')

  const partialCanonical = await scan({
    async scan() {
      return { snapshots: [snap('codex:a')], scope: 'partial' }
    },
  })
  assert.equal(partialCanonical.scope, 'partial')

  // Legacy/custom array scanners (such as host-provided T3 scanners) stay compatible.
  const legacyFull = await scan({
    async scan() {
      return [snap('agy:one')]
    },
  })
  assert.equal(legacyFull.scope, 'full')
  assert.equal(legacyFull.snapshots.length, 1)

  const legacyPartial = await scan({
    async scan({ onIncomplete }) {
      onIncomplete?.()
      return [snap('agy:one')]
    },
  })
  assert.equal(legacyPartial.scope, 'partial')
  assert.equal(legacyPartial.snapshots.length, 1)

  for (const invalid of [null, {}, { snapshots: 'not-array' }, { snapshots: [], scope: 'bogus' }]) {
    await assert.rejects(scan({ async scan() { return invalid } }))
  }
})

test('watch() reconciles full scans against MonitorCore and shuts down cleanly on AbortSignal', async t => {
  const endpoint = await startCoreEndpoint(t)
  const controller = new AbortController()
  let present = ['codex:a', 'codex:b']
  const scanner = {
    profile: '/tmp/watch-full-profile',
    async scan() {
      return { snapshots: present.map(id => snap(id, 'working')), scope: 'full' }
    },
  }

  const running = watch('codex', {
    signal: controller.signal,
    path: endpoint.path,
    intervalMs: 30,
    scanner,
  })

  await t.waitFor(() => {
    assert.equal(endpoint.instance('codex:a')?.primary_state, 'working')
    assert.equal(endpoint.instance('codex:b')?.primary_state, 'working')
  })

  const bootstrapStart = endpoint.frames.find(f => f.type === 'adapter.sync_start')
  assert.equal(bootstrapStart.payload.reason, 'bootstrap')
  assert.equal(bootstrapStart.payload.scope, 'full')

  // Full scan omitting codex:b reconciles it as stale (process_lost).
  present = ['codex:a']
  await t.waitFor(() => {
    assert.equal(endpoint.instance('codex:a')?.primary_state, 'working')
    assert.equal(endpoint.instance('codex:b')?.primary_state, 'stale')
    assert.equal(endpoint.instance('codex:b')?.reason, 'process_lost')
  })

  controller.abort()
  await running
  await t.waitFor(() => {
    assert.ok(endpoint.frames.some(f => f.type === 'adapter.bye'))
    assert.equal(endpoint.eofs.length, 1)
  })
})

test('watch() preserves leases and gates heartbeats across partial/degraded and failed scans until recovery', async t => {
  const endpoint = await startCoreEndpoint(t)
  const controller = new AbortController()
  const originalTime = '2026-12-20T01:00:00.000Z'
  const seenPrevious = []
  let mode = 'full'
  let tickCount = 0

  const scanner = {
    profile: '/tmp/watch-partial-profile',
    async scan({ previousSnapshots }) {
      tickCount++
      seenPrevious.push(previousSnapshots?.map(s => s.instance_id))
      if (mode === 'full') {
        return {
          scope: 'full',
          snapshots: [
            snap('codex:a', 'working', { occurred_at: originalTime }),
            snap('codex:b', 'working', { occurred_at: originalTime }),
          ],
        }
      }
      if (mode === 'partial') {
        const prevA = previousSnapshots?.find(s => s.instance_id === 'codex:a')
        return {
          scope: 'partial',
          snapshots: [
            snap('codex:a', 'working', {
              occurred_at: prevA?.occurred_at ?? originalTime,
              confidence: 'inferred',
              blind_spots: ['turn_boundary'],
            }),
          ],
        }
      }
      if (mode === 'throw') {
        throw new Error('unreadable rollout')
      }
      return {
        scope: 'full',
        snapshots: [
          snap('codex:a', 'finished', { reason: 'turn_completed', occurred_at: '2026-12-20T01:00:05.000Z' }),
          snap('codex:b', 'working', { occurred_at: '2026-12-20T01:00:05.000Z' }),
        ],
      }
    },
  }

  const running = watch('codex', {
    signal: controller.signal,
    path: endpoint.path,
    intervalMs: 40,
    heartbeatMs: 1000,
    scanner,
  })
  t.after(async () => {
    controller.abort()
    await running
  })

  // Phase 1: full scan establishes both sessions and sends heartbeats.
  await t.waitFor(() => {
    assert.equal(endpoint.instance('codex:a')?.primary_state, 'working')
    assert.equal(endpoint.instance('codex:b')?.primary_state, 'working')
    assert.ok(endpoint.frames.some(f => f.type === 'adapter.heartbeat'))
  }, { timeout: 2500 })

  // Phase 2: partial/degraded scan keeps codex:b alive (no false eviction) and suppresses heartbeats.
  mode = 'partial'
  await t.waitFor(() => {
    assert.ok(endpoint.frames.some(f => f.type === 'adapter.sync_end' && f.payload.scope === 'partial'))
  })
  const heartbeatsAfterPartialStart = endpoint.frames.filter(f => f.type === 'adapter.heartbeat').length
  await delay(1150)
  assert.equal(
    endpoint.frames.filter(f => f.type === 'adapter.heartbeat').length,
    heartbeatsAfterPartialStart,
    'partial scan must gate heartbeats',
  )
  assert.equal(endpoint.instance('codex:b')?.primary_state, 'working')
  assert.ok(endpoint.instance('codex:a')?.blind_spots.includes('turn_boundary'))

  // Phase 3: thrown scan clears cache without emitting an empty full sync or heartbeats.
  const fullSyncEndsBeforeThrow = endpoint.frames.filter(f => f.type === 'adapter.sync_end' && f.payload.scope === 'full').length
  const ticksBeforeThrow = tickCount
  mode = 'throw'
  await t.waitFor(() => assert.ok(tickCount >= ticksBeforeThrow + 2))
  assert.equal(
    endpoint.frames.filter(f => f.type === 'adapter.sync_end' && f.payload.scope === 'full').length,
    fullSyncEndsBeforeThrow,
  )
  assert.equal(
    endpoint.frames.filter(f => f.type === 'adapter.heartbeat').length,
    heartbeatsAfterPartialStart,
  )
  assert.equal(endpoint.instance('codex:b')?.primary_state, 'working')

  // Phase 4: subsequent full scan recovers state and resumes heartbeats.
  mode = 'recovered'
  await t.waitFor(() => {
    assert.equal(endpoint.instance('codex:a')?.primary_state, 'finished')
    assert.equal(endpoint.instance('codex:a')?.reason, 'turn_completed')
    assert.ok(endpoint.frames.filter(f => f.type === 'adapter.heartbeat').length > heartbeatsAfterPartialStart)
  }, { timeout: 2500 })

  // First tick had no previous snapshots; after the thrown scan cleared current, recovery also saw undefined.
  assert.equal(seenPrevious[0], undefined)
  assert.ok(seenPrevious.slice(1).some(entry => entry === undefined))
})

test('watch() reports initial scan failure unless retryInitialScan is enabled', async t => {
  const endpoint = await startCoreEndpoint(t)
  const controller = new AbortController()
  await assert.rejects(
    watch('claude', {
      signal: controller.signal,
      path: endpoint.path,
      intervalMs: 20,
      scanner: {
        profile: '/tmp/watch-fail',
        async scan() { throw new Error('harness missing') },
      },
    }),
    /harness missing/,
  )

  let attempts = 0
  const retryController = new AbortController()
  const running = watch('claude', {
    signal: retryController.signal,
    path: endpoint.path,
    intervalMs: 20,
    retryInitialScan: true,
    scanner: {
      profile: '/tmp/watch-retry',
      async scan() {
        attempts++
        if (attempts < 3) throw new Error('not ready yet')
        return { snapshots: [snap('claude:ready', 'idle')], scope: 'full' }
      },
    },
  })
  t.after(async () => {
    retryController.abort()
    await running
  })
  await t.waitFor(() => assert.equal(endpoint.instance('claude:ready')?.primary_state, 'idle'))
  assert.ok(attempts >= 3)
})

test('mirror() forwards events, triggers coverageLost resync after line events, runs periodic refresh, and shuts down cleanly', async t => {
  const endpoint = await startCoreEndpoint(t)
  const input = new PassThrough()
  const state = new Map()
  let refreshCount = 0

  const adapter = {
    mirrorSourceKind: 'acp',
    async createMirror({ onCoverageLost }) {
      return {
        observe(event) {
          if (event.op === 'start') {
            state.set(event.id, snap(event.id, 'working'))
            return [{ type: 'turn.started', instance_id: event.id, payload: {} }]
          }
          if (event.op === 'lose') {
            state.delete(event.lost)
            onCoverageLost()
            return [{ type: 'turn.activity', instance_id: event.keep, payload: { tool_name: 'Read' } }]
          }
          return []
        },
        snapshots() {
          return [...state.values()]
        },
        refresh() {
          refreshCount++
          if (refreshCount === 1) {
            const child = snap('agy:child', 'working', {
              topology: { parent_instance_id: 'agy:root', link_confidence: 'explicit' },
            })
            state.set('agy:child', child)
            return [child]
          }
          return []
        },
      }
    },
  }

  const running = mirror('agy', {
    path: endpoint.path,
    adapter,
    input,
    refreshMs: 30,
  })

  input.write('{invalid json}\n')
  input.write(JSON.stringify({ op: 'start', id: 'agy:root' }) + '\n')
  input.write(JSON.stringify({ op: 'start', id: 'agy:lost' }) + '\n')

  await t.waitFor(() => {
    assert.equal(endpoint.instance('agy:root')?.primary_state, 'working')
    assert.equal(endpoint.instance('agy:lost')?.primary_state, 'working')
    assert.equal(endpoint.instance('agy:child')?.primary_state, 'working')
    assert.equal(endpoint.instance('agy:child')?.parent_instance_id, 'agy:root')
  })

  // Trigger coverage loss alongside an activity event on the same line.
  input.write(JSON.stringify({ op: 'lose', lost: 'agy:lost', keep: 'agy:root' }) + '\n')
  await t.waitFor(() => {
    assert.equal(endpoint.instance('agy:lost')?.primary_state, 'stale')
    assert.equal(endpoint.instance('agy:lost')?.reason, 'process_lost')
    assert.equal(endpoint.instance('agy:root')?.primary_state, 'working')
    assert.equal(endpoint.instance('agy:child')?.primary_state, 'working')
  })

  // Verify the activity event from that line was sent before the coverage-loss resync.
  const activityIndex = endpoint.frames.findIndex(f => f.type === 'turn.activity' && f.payload.tool_name === 'Read')
  const resyncIndex = endpoint.frames.findIndex(f => f.type === 'adapter.sync_start' && f.payload.reason === 'resync')
  assert.ok(activityIndex > 0 && resyncIndex > activityIndex)
  assert.equal(endpoint.frames[0].source_kind, 'acp')

  input.end()
  await running
  await t.waitFor(() => {
    assert.ok(endpoint.frames.some(f => f.type === 'adapter.bye'))
    assert.equal(endpoint.eofs.length, 1)
  })

  // Refresh interval must stop after shutdown.
  const countAtClose = refreshCount
  await delay(80)
  assert.equal(refreshCount, countAtClose)
})

test('mirror() stops cleanly on AbortSignal and rejects adapters without mirror capability', async t => {
  const endpoint = await startCoreEndpoint(t)
  await assert.rejects(
    mirror('claude', { path: endpoint.path, adapter: {} }),
    /Mirror is not supported/,
  )

  const input = new PassThrough()
  const controller = new AbortController()
  let refreshes = 0
  const running = mirror('codex', {
    signal: controller.signal,
    path: endpoint.path,
    input,
    refreshMs: 25,
    adapter: {
      mirrorSourceKind: 'daemon',
      async createMirror() {
        return {
          observe: () => [],
          snapshots: () => [],
          refresh: () => { refreshes++; return [] },
        }
      },
    },
  })

  await t.waitFor(() => assert.ok(endpoint.frames.some(f => f.type === 'adapter.hello')))
  assert.equal(endpoint.frames[0].source_kind, 'daemon')
  controller.abort()
  await running
  await t.waitFor(() => {
    assert.ok(endpoint.frames.some(f => f.type === 'adapter.bye'))
    assert.equal(endpoint.eofs.length, 1)
  })
  const countAfterAbort = refreshes
  await delay(75)
  assert.equal(refreshes, countAfterAbort)
})
