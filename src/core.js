import { readFrame } from './schema.js'
import { InstanceRecord, sameProcess, toIso } from './core/state.js'
import { Topology } from './core/sessions.js'
import { Sources } from './core/sources.js'

const ASYNC_PROBE_PENDING = Symbol('async_probe_pending')

// All deadlines use receipt time. Only state and ordering use the Adapter's occurred_at.
export class MonitorCore {
  diagnostics = {}
  revision = 0
  #instances = new Map()
  #runtime = new WeakMap()
  #pendingProbes = new Map()
  #sources
  #topology
  #now
  #onChange
  #classify
  #probe
  #timeouts

  constructor({
    now = Date.now,
    onChange,
    classify,
    probe = () => undefined,
    classifierTimeoutMs = 5000,
    mergeBufferMs = 500,
    probeIntervalMs = 10_000,
    unprotectedTimeoutMs = 30 * 60_000,
    reconnectGraceMs = 5000,
    leaseMs,
    endedRetentionMs = 15 * 60_000,
    staleRetentionMs = 30 * 60_000,
  } = {}) {
    this.#now = now
    this.#onChange = onChange
    this.#classify = classify
    this.#probe = probe
    this.#timeouts = {
      classifierTimeoutMs,
      probeIntervalMs,
      unprotectedTimeoutMs,
      reconnectGraceMs,
    }
    this.#sources = new Sources(this.#instances, { leaseMs })
    this.#topology = new Topology(this.#instances, {
      mergeBufferMs,
      endedRetentionMs,
      staleRetentionMs,
    })
  }

  record(counter) {
    this.diagnostics[counter] = (this.diagnostics[counter] ?? 0) + 1
  }

  ingest(input, connectionId = 'default') {
    const { frame, error } = readFrame(input)
    if (error) return this.record(error)

    const now = this.#now()
    const receipt = this.#sources.receive(frame, connectionId, now)
    if (!receipt) return

    const { instance_id, adapter_id, occurred_at, type, payload } = frame
    if (!instance_id) return this.#handleControlFrame(frame, connectionId, now)

    const instance = this.#instances.get(instance_id) ?? new InstanceRecord(frame)
    const isTopologyLink = type === 'topology.linked'
    const canUpdateState = !isTopologyLink &&
      instance.canApply(frame) &&
      this.#sources.acceptOrder(instance, frame, receipt, { isStale: instance.isStale })

    const runtime = this.#runtimeOf(instance)
    if (this.#sources.observe(instance, frame, receipt, canUpdateState)) {
      runtime.graceUntil = undefined
    }

    // Late snapshots and startup events may still fill metadata or topology gaps.
    const isBackfill = !isTopologyLink && !canUpdateState
    if (isBackfill && type !== 'state.snapshot' && type !== 'instance.started') return

    this.#instances.set(instance_id, instance)
    this.revision++

    const eventTime = Date.parse(occurred_at)
    const topology = isTopologyLink ? payload : payload.topology
    if (topology) {
      const { accepted, changed } = this.#topology.link(instance, topology, eventTime, now, isBackfill)
      if (!accepted) this.record('cycle_rejected')
      if (changed) instance.recordChange(now)
    }
    this.#mergeMetadata(instance, runtime, frame, isBackfill, now)
    if (isBackfill) return

    this.#sources.bindAdapter(instance, adapter_id)
    runtime.graceUntil = undefined
    instance.markSeen(now)
    if (isTopologyLink) return

    const excerpt = payload.last_assistant_excerpt
    const shouldClassify = Boolean(this.#classify && excerpt?.trim() && !payload.skip_classifier)
    const { target, cancelClassification } = instance.reduce(frame, {
      orderTime: this.#sources.orderTime(instance),
      sourceBlindSpots: this.#sources.blindSpotsFor(instance, adapter_id),
      shouldClassify,
      isClassifying: Boolean(runtime.classification),
    })
    if (cancelClassification) runtime.classification = undefined
    if (!shouldClassify) return this.#applyTransition(instance, target, now, eventTime)

    // onChange can start another turn before the classifier is called.
    const token = {
      generation: instance.view.turn_generation,
      deadline: now + this.#timeouts.classifierTimeoutMs,
    }
    runtime.classification = token
    this.#applyTransition(instance, target, now, eventTime)
    if (runtime.classification === token) this.#startClassification(instance, excerpt, token)
  }

  eof(connectionId = 'default') {
    const now = this.#now()
    for (const instance of this.#sources.disconnect(connectionId)) {
      this.#handleSourceLoss(instance, now, 'adapter_disconnected')
    }
  }

  get hasPendingTickWork() {
    if (this.#instances.size === 0) return false
    if (this.#pendingProbes.size > 0 || this.#topology.hasPendingWork) return true
    for (const instance of this.#instances.values()) {
      if (instance.isActive) return true
    }
    return false
  }

  tick() {
    const now = this.#now()
    if (this.#topology.consumeArchiveDue(now)) this.revision++
    this.revision += this.#topology.flushBuffers(now)

    for (const instance of this.#instances.values()) {
      if (instance.isActive) this.#tickInstance(instance, now)
    }
  }

  snapshot() {
    const now = this.#now()
    return structuredClone({
      schema_version: '1.0',
      captured_at: toIso(now),
      sessions: this.#topology.sessions(now),
    })
  }

  #runtimeOf(instance) {
    let runtime = this.#runtime.get(instance)
    if (!runtime) {
      runtime = {
        classification: undefined,
        graceUntil: undefined,
        deadProcess: undefined,
        exclusiveAlive: false,
        nextProbe: undefined,
      }
      this.#runtime.set(instance, runtime)
    }
    return runtime
  }

  #handleControlFrame(frame, connectionId, now) {
    switch (frame.type) {
      case 'adapter.bye':
        return this.eof(connectionId)
      case 'adapter.heartbeat':
        for (const instance of this.#sources.heartbeatTargets(connectionId, frame.adapter_id)) {
          if (instance.isActive) instance.markSeen(now)
        }
        return
      case 'adapter.sync_start':
        return this.#sources.beginSync(frame, connectionId)
      case 'adapter.sync_end':
        return this.#endSync(frame, connectionId, now)
    }
  }

  #endSync(frame, connectionId, now) {
    const batch = this.#sources.endSync(frame, connectionId)
    if (!batch) return

    for (const instance of batch.snapshots) {
      if (this.#topology.releaseBuffer(instance)) this.revision++
    }
    for (const instance of batch.missing) {
      this.#handleSourceLoss(instance, now, 'process_lost')
    }
  }

  #mergeMetadata(instance, runtime, { type, adapter_id, payload }, isBackfill, now) {
    if (type === 'instance.started') {
      const spots = payload.blind_spots ?? []
      if (this.#sources.declareBlindSpots(instance, adapter_id, spots) && isBackfill) {
        instance.appendBlindSpots(spots)
      }
    }

    const ignoreProcess = Boolean(payload.process && sameProcess(runtime.deadProcess, payload.process))
    if (instance.mergeMetadata(payload, { isBackfill, ignoreProcess })) {
      runtime.exclusiveAlive = false
      runtime.nextProbe = now + this.#timeouts.probeIntervalMs
    }
  }

  #startClassification(instance, excerpt, token) {
    const runtime = this.#runtimeOf(instance)
    const complete = outcome => {
      if (runtime.classification !== token || instance.view.turn_generation !== token.generation) return
      this.#finishClassification(instance, this.#now(), outcome)
    }

    let result
    try {
      result = this.#classify(excerpt, {
        instance_id: instance.id,
        turn_generation: token.generation,
      })
    } catch {
      return complete()
    }

    if (typeof result?.then === 'function') result.then(complete, () => complete())
    else complete(result)
  }

  #finishClassification(instance, now, outcome) {
    const runtime = this.#runtimeOf(instance)
    const isWaitingInput = outcome === 'waiting_input' && now < runtime.classification.deadline
    runtime.classification = undefined
    this.revision++
    const target = isWaitingInput
      ? ['waiting_input', 'awaiting_reply']
      : ['finished', 'turn_completed']
    this.#applyTransition(instance, target, now)
  }

  #applyTransition(instance, target, now, eventTime = now) {
    if (!target || !instance.transition(eventTime, ...target)) return
    instance.recordChange(now)
    const runtime = this.#runtimeOf(instance)
    if (!instance.isActive) {
      this.#sources.clearLeases(instance)
      runtime.graceUntil = undefined
    } else if (runtime.deadProcess && sameProcess(instance.view.process, runtime.deadProcess)) {
      instance.clearProcess()
    }
    this.#onChange?.()
  }

  #handleSourceLoss(instance, now, reason, lostAt = now) {
    const runtime = this.#runtimeOf(instance)
    if (!instance.isActive || this.#sources.hasActiveLease(instance)) return
    const probeOutcome = this.#checkProcess(instance, now, (alive, settledNow) => {
      this.#applySourceLossOutcome(instance, settledNow, reason, lostAt, alive)
    })
    if (probeOutcome === ASYNC_PROBE_PENDING) return
    this.#applySourceLossOutcome(instance, now, reason, lostAt, probeOutcome)
  }

  #applySourceLossOutcome(instance, now, reason, lostAt, alive) {
    const runtime = this.#runtimeOf(instance)
    if (!instance.isActive || this.#sources.hasActiveLease(instance)) return
    if (alive === false || runtime.exclusiveAlive) return

    if (reason === 'adapter_disconnected' && this.#timeouts.reconnectGraceMs > 0) {
      runtime.graceUntil = now + this.#timeouts.reconnectGraceMs
    } else {
      this.#markStale(instance, lostAt, reason)
    }
  }

  #applyProcessProbeResult(instance, fingerprint, now, alive) {
    const runtime = this.#runtimeOf(instance)
    runtime.exclusiveAlive = Boolean(alive && !fingerprint.shared)
    if (alive !== false) return alive

    // One process can host several sessions.
    for (const other of this.#instances.values()) {
      const { process } = other.view
      if (!sameProcess(process, fingerprint)) continue
      const otherRuntime = this.#runtimeOf(other)
      otherRuntime.deadProcess = process
      otherRuntime.exclusiveAlive = false
      otherRuntime.nextProbe = undefined
      if (other.isActive) this.#markStale(other, now, 'process_lost')
    }
    return false
  }

  #checkProcess(instance, now, onAsyncResult) {
    const fingerprint = instance.view.process
    if (!fingerprint) return

    const runtime = this.#runtimeOf(instance)
    runtime.nextProbe = now + this.#timeouts.probeIntervalMs

    const key = `${fingerprint.pid}:${fingerprint.started_at}`
    const existing = this.#pendingProbes.get(key)
    if (existing) {
      existing.waiters.push({ instance, fingerprint, onAsyncResult })
      return ASYNC_PROBE_PENDING
    }

    const result = this.#probe(fingerprint)
    if (typeof result?.then !== 'function') {
      return this.#applyProcessProbeResult(instance, fingerprint, now, result)
    }

    const entry = { waiters: [{ instance, fingerprint, onAsyncResult }] }
    this.#pendingProbes.set(key, entry)
    Promise.resolve(result).then(
      alive => {
        this.#pendingProbes.delete(key)
        const settledNow = this.#now()
        for (const waiter of entry.waiters) {
          if (!sameProcess(waiter.instance.view.process, waiter.fingerprint)) continue
          this.#applyProcessProbeResult(waiter.instance, waiter.fingerprint, settledNow, alive)
          waiter.onAsyncResult?.(alive, settledNow)
        }
      },
      () => {
        this.#pendingProbes.delete(key)
        const settledNow = this.#now()
        for (const waiter of entry.waiters) {
          if (!sameProcess(waiter.instance.view.process, waiter.fingerprint)) continue
          waiter.onAsyncResult?.(undefined, settledNow)
        }
      },
    )
    return ASYNC_PROBE_PENDING
  }

  #markStale(instance, now, reason) {
    this.#runtimeOf(instance).classification = undefined
    this.revision++
    this.#applyTransition(instance, ['stale', reason], now)
  }

  #tickInstance(instance, now) {
    const runtime = this.#runtimeOf(instance)
    const expiredAt = this.#sources.expireLeases(instance, now)
    const leased = this.#sources.hasActiveLease(instance)

    // When a tick crosses both deadlines, finish classification only if it was due first.
    const lossAt = leased ? Infinity : runtime.graceUntil ?? expiredAt ?? Infinity
    const classifyDeadline = runtime.classification?.deadline
    if (classifyDeadline !== undefined && classifyDeadline <= now && classifyDeadline <= lossAt) {
      this.#finishClassification(instance, classifyDeadline)
    }

    if (leased) return
    if (expiredAt !== undefined) return this.#handleSourceLoss(instance, now, 'heartbeat_timeout', expiredAt)

    if (runtime.graceUntil !== undefined) {
      if (runtime.graceUntil <= now) this.#markStale(instance, runtime.graceUntil, 'adapter_disconnected')
      return
    }

    const unprotectedDeadline = instance.lastSeen + this.#timeouts.unprotectedTimeoutMs
    const isSilentWorking = instance.view.primary_state === 'working' && now >= unprotectedDeadline
    const shouldVerifyBeforeTimeout = isSilentWorking && instance.view.process && !runtime.exclusiveAlive
    const isProbeDue = runtime.nextProbe !== undefined && runtime.nextProbe <= now

    if (isProbeDue || shouldVerifyBeforeTimeout) {
      const outcome = this.#checkProcess(instance, now, shouldVerifyBeforeTimeout
        ? (alive) => {
          if (alive === false || runtime.exclusiveAlive) return
          if (instance.isActive && instance.view.primary_state === 'working' &&
              !this.#sources.hasActiveLease(instance) &&
              this.#now() >= instance.lastSeen + this.#timeouts.unprotectedTimeoutMs) {
            this.#markStale(instance, unprotectedDeadline, 'heartbeat_timeout')
          }
        }
        : undefined)
      if (outcome === false || outcome === ASYNC_PROBE_PENDING) return
    }
    if (isSilentWorking && !runtime.exclusiveAlive) {
      this.#markStale(instance, unprotectedDeadline, 'heartbeat_timeout')
    }
  }
}
