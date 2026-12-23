import { readFrame } from './schema.js'
import { canApplyFrame, createInstance, reduce, toIso, transition } from './core/state.js'
import { Topology } from './core/sessions.js'
import { inOrder, Sources } from './core/sources.js'

function isActive({ view }) {
  return view.lifecycle === 'alive' && view.primary_state !== 'stale'
}

function hasActiveLease(node) {
  return node.sources.values().some(Boolean)
}

function sameProcess(a, b) {
  return a?.pid === b.pid && a.started_at === b.started_at
}

function markSeen(node, now) {
  node.lastSeen = now
  node.view.last_seen_at = toIso(now)
}

// Expired sources keep their adapter IDs for the next full sync.
function expireLeases(node, now) {
  let latestExpiry
  for (const [adapterId, connection] of node.sources) {
    if (!connection || connection.expires > now) continue
    const expires = Math.max(connection.expires, connection.rowExpiries?.get(node) ?? connection.expires)
    if (expires > now) continue
    node.sources.set(adapterId, undefined)
    if (latestExpiry === undefined || expires > latestExpiry) latestExpiry = expires
  }
  return latestExpiry
}

// All deadlines use receipt time. Only state and ordering use the Adapter's occurred_at.
export class MonitorCore {
  diagnostics = {}
  revision = 0
  #instances = new Map()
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
    const source = this.#sources.receive(frame, connectionId, now)
    if (!source) return

    const { instance_id, adapter_id, occurred_at, type, payload } = frame
    if (!instance_id) return this.#handleControlFrame(frame, connectionId, source.connection, now)

    const node = this.#instances.get(instance_id) ?? createInstance(frame)
    const isTopologyLink = type === 'topology.linked'
    const canUpdateState = !isTopologyLink &&
      canApplyFrame(node.view, frame) &&
      inOrder(node, frame, source)

    this.#sources.observe(node, frame, source, canUpdateState)

    // Late snapshots and startup events may still fill metadata or topology gaps.
    const isBackfill = !isTopologyLink && !canUpdateState
    if (isBackfill && type !== 'state.snapshot' && type !== 'instance.started') return

    this.#instances.set(instance_id, node)
    this.revision++

    const eventTime = Date.parse(occurred_at)
    const topology = isTopologyLink ? payload : payload.topology
    if (topology && !this.#topology.link(node, topology, eventTime, now, isBackfill)) {
      this.record('cycle_rejected')
    }
    this.#mergeMetadata(node, frame, isBackfill, now)
    if (isBackfill) return

    if (!node.sources.has(adapter_id)) node.sources.set(adapter_id, undefined)
    node.graceUntil = undefined
    markSeen(node, now)
    if (isTopologyLink) return

    const excerpt = payload.last_assistant_excerpt
    const shouldClassify = Boolean(this.#classify && excerpt?.trim() && !payload.skip_classifier)
    const target = reduce(node, frame, shouldClassify)
    if (!shouldClassify) return this.#applyTransition(node, target, now, eventTime)

    // onChange can start another turn before the classifier is called.
    const token = {
      generation: node.view.turn_generation,
      deadline: now + this.#timeouts.classifierTimeoutMs,
    }
    node.classification = token
    this.#applyTransition(node, target, now, eventTime)
    if (node.classification === token) this.#startClassification(node, excerpt, token)
  }

  eof(connectionId = 'default') {
    const now = this.#now()
    for (const node of this.#sources.disconnect(connectionId)) {
      this.#handleSourceLoss(node, now, 'adapter_disconnected')
    }
  }

  tick() {
    const now = this.#now()
    if (this.#topology.consumeArchiveDue(now)) this.revision++

    for (const node of this.#instances.values()) {
      if (node.bufferUntil && node.bufferUntil <= now) this.#releaseBuffer(node)
      if (isActive(node)) this.#tickInstance(node, now)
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

  #handleControlFrame(frame, connectionId, connection, now) {
    switch (frame.type) {
      case 'adapter.bye':
        return this.eof(connectionId)
      case 'adapter.heartbeat':
        if (!connection) return
        for (const node of this.#instances.values()) {
          if (node.sources.get(frame.adapter_id) === connection && isActive(node)) {
            markSeen(node, now)
          }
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

    for (const node of batch.snapshots) this.#releaseBuffer(node)
    for (const node of batch.missing) {
      node.sources.delete(frame.adapter_id)
      this.#handleSourceLoss(node, now, 'process_lost')
    }
  }

  #releaseBuffer(node) {
    if (!node.bufferUntil) return
    node.bufferUntil = 0
    this.revision++
  }

  #mergeMetadata(node, { type, adapter_id, payload }, isBackfill, now) {
    if (type === 'instance.started' && node.order?.adapter_id === adapter_id) {
      const spots = payload.blind_spots ?? []
      node.declaration = { adapter_id, spots }
      if (isBackfill) {
        node.view.blind_spots = [...new Set([...node.view.blind_spots, ...spots])]
      }
    }

    const isInferred = payload.confidence === 'inferred'
    function assign(target, key, value) {
      const upgradesInferred = !isInferred && node.inferred.has(key)
      if (isBackfill && target[key] != null && !upgradesInferred) return false
      target[key] = value
      if (isInferred) node.inferred.add(key)
      else node.inferred.delete(key)
      return true
    }

    for (const [key, value] of Object.entries(payload.metadata ?? {})) {
      assign(node.view.metadata, key, value)
    }

    const { process } = payload
    if (!process || sameProcess(node.deadProcess, process)) return
    const previous = node.view.process
    if (!assign(node.view, 'process', process)) return
    if (sameProcess(previous, process) && previous.shared === process.shared) return

    node.exclusiveAlive = false
    node.nextProbe = now + this.#timeouts.probeIntervalMs
  }

  #startClassification(node, excerpt, token) {
    const complete = outcome => {
      if (node.classification !== token || node.view.turn_generation !== token.generation) return
      this.#finishClassification(node, this.#now(), outcome)
    }

    let result
    try {
      result = this.#classify(excerpt, {
        instance_id: node.view.instance_id,
        turn_generation: token.generation,
      })
    } catch {
      return complete()
    }

    if (typeof result?.then === 'function') result.then(complete, () => complete())
    else complete(result)
  }

  #finishClassification(node, now, outcome) {
    const isWaitingInput = outcome === 'waiting_input' && now < node.classification.deadline
    node.classification = undefined
    this.revision++
    const target = isWaitingInput
      ? ['waiting_input', 'awaiting_reply']
      : ['finished', 'turn_completed']
    this.#applyTransition(node, target, now)
  }

  #applyTransition(node, target, now, eventTime = now) {
    if (!target || !transition(node, eventTime, ...target)) return
    node.changedAt = now
    if (!isActive(node)) {
      node.sources.clear()
    } else if (node.deadProcess && sameProcess(node.view.process, node.deadProcess)) {
      node.view.process = null
    }
    this.#onChange?.()
  }

  #handleSourceLoss(node, now, reason, lostAt = now) {
    if (!isActive(node) || hasActiveLease(node)) return
    if (this.#checkProcess(node, now) === false || node.exclusiveAlive) return

    if (reason === 'adapter_disconnected' && this.#timeouts.reconnectGraceMs > 0) {
      node.graceUntil = now + this.#timeouts.reconnectGraceMs
    } else {
      this.#markStale(node, lostAt, reason)
    }
  }

  #checkProcess(node, now) {
    const fingerprint = node.view.process
    if (!fingerprint) return

    node.nextProbe = now + this.#timeouts.probeIntervalMs
    const alive = this.#probe(fingerprint)
    node.exclusiveAlive = alive && !fingerprint.shared
    if (alive !== false) return alive

    // One process can host several sessions.
    for (const other of this.#instances.values()) {
      const { process } = other.view
      if (!sameProcess(process, fingerprint)) continue
      other.deadProcess = process
      other.exclusiveAlive = false
      other.nextProbe = undefined
      if (isActive(other)) this.#markStale(other, now, 'process_lost')
    }
    return false
  }

  #markStale(node, now, reason) {
    node.classification = undefined
    this.revision++
    this.#applyTransition(node, ['stale', reason], now)
  }

  #tickInstance(node, now) {
    const expiredAt = expireLeases(node, now)
    const leased = hasActiveLease(node)

    // When a tick crosses both deadlines, finish classification only if it was due first.
    const lossAt = leased ? Infinity : node.graceUntil ?? expiredAt ?? Infinity
    const classifyDeadline = node.classification?.deadline
    if (classifyDeadline !== undefined && classifyDeadline <= now && classifyDeadline <= lossAt) {
      this.#finishClassification(node, classifyDeadline)
    }

    if (leased) return
    if (expiredAt !== undefined) return this.#handleSourceLoss(node, now, 'heartbeat_timeout', expiredAt)

    if (node.graceUntil !== undefined) {
      if (node.graceUntil <= now) this.#markStale(node, node.graceUntil, 'adapter_disconnected')
      return
    }

    const unprotectedDeadline = node.lastSeen + this.#timeouts.unprotectedTimeoutMs
    const isSilentWorking = node.view.primary_state === 'working' && now >= unprotectedDeadline
    const shouldVerifyBeforeTimeout = isSilentWorking && node.view.process && !node.exclusiveAlive
    const isProbeDue = node.nextProbe !== undefined && node.nextProbe <= now

    if (isProbeDue || shouldVerifyBeforeTimeout) {
      if (this.#checkProcess(node, now) === false) return
    }
    if (isSilentWorking && !node.exclusiveAlive) {
      this.#markStale(node, unprotectedDeadline, 'heartbeat_timeout')
    }
  }
}
