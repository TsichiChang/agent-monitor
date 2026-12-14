import { readFrame } from './schema.js'
import { createInstance, iso, permits, reduce, transition } from './core/state.js'
import { Topology } from './core/sessions.js'
import { inOrder, Sources } from './core/sources.js'

function active({ view }) {
  return view.lifecycle === 'alive' && view.primary_state !== 'stale'
}

function sameProcess(a, b) {
  return a?.pid === b.pid && a.started_at === b.started_at
}

function seen(node, now) {
  node.lastSeen = now
  node.view.last_seen_at = iso(now)
}

// Expired sources keep their adapter IDs for the next full sync.
function expireLeases(node, now) {
  let lastExpiry
  for (const [id, connection] of node.sources) {
    if (!connection || connection.expires > now) continue
    node.sources.set(id, undefined)
    lastExpiry = Math.max(lastExpiry ?? -Infinity, connection.expires)
  }
  return lastExpiry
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
    now = Date.now, onChange, classify, probe = () => undefined,
    classifierTimeoutMs = 5000, mergeBufferMs = 500, probeIntervalMs = 10_000,
    unprotectedTimeoutMs = 30 * 60_000, reconnectGraceMs = 5000, leaseMs,
    endedRetentionMs = 15 * 60_000, staleRetentionMs = 30 * 60_000,
  } = {}) {
    this.#now = now
    this.#onChange = onChange
    this.#classify = classify
    this.#probe = probe
    this.#timeouts = { classifierTimeoutMs, probeIntervalMs, unprotectedTimeoutMs, reconnectGraceMs }
    this.#sources = new Sources(this.#instances, { leaseMs })
    this.#topology = new Topology(this.#instances, { mergeBufferMs, endedRetentionMs, staleRetentionMs })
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
    if (!instance_id) return this.#control(frame, connectionId, source.connection, now)

    const node = this.#instances.get(instance_id) ?? createInstance(frame)
    const link = type === 'topology.linked'
    const updatesState = !link && permits(node.view, frame) && inOrder(node, frame, source)
    this.#sources.observe(node, frame, source, updatesState)
    // Late snapshots and startup events may still fill gaps in the instance record.
    const backfill = !link && !updatesState
    if (backfill && type !== 'state.snapshot' && type !== 'instance.started') return

    this.#instances.set(instance_id, node)
    this.revision++
    const time = Date.parse(occurred_at)
    const topology = link ? payload : payload.topology
    if (topology && !this.#topology.link(node, topology, time, now, backfill)) this.record('cycle_rejected')
    this.#metadata(node, frame, backfill, now)
    if (backfill) return

    if (!node.sources.has(adapter_id)) node.sources.set(adapter_id, undefined)
    node.graceUntil = undefined
    seen(node, now)
    if (link) return
    const excerpt = payload.last_assistant_excerpt
    const classify = this.#classify && excerpt?.trim() && !payload.skip_classifier
    const target = reduce(node, frame, classify)
    if (!classify) return this.#apply(node, target, now, time)

    // onChange can start another turn before the classifier is called.
    const token = { generation: node.view.turn_generation, deadline: now + this.#timeouts.classifierTimeoutMs }
    node.classification = token
    this.#apply(node, target, now, time)
    if (node.classification === token) this.#startClassification(node, excerpt, token)
  }

  #control(frame, id, connection, now) {
    switch (frame.type) {
      case 'adapter.bye':
        return this.eof(id)
      case 'adapter.heartbeat':
        if (!connection) return
        for (const node of this.#instances.values()) {
          if (node.sources.get(frame.adapter_id) === connection && active(node)) seen(node, now)
        }
        return
      case 'adapter.sync_start':
        return this.#sources.begin(frame, id)
      case 'adapter.sync_end':
        return this.#endSync(frame, id, now)
    }
  }

  #endSync(frame, id, now) {
    const batch = this.#sources.end(frame, id)
    if (!batch) return
    for (const node of batch.snapshots) this.#releaseBuffer(node)
    for (const node of batch.missing) {
      node.sources.delete(frame.adapter_id)
      this.#lost(node, now, 'process_lost')
    }
  }

  #releaseBuffer(node) {
    if (!node.bufferUntil) return
    node.bufferUntil = 0
    this.revision++
  }

  #metadata(node, { type, adapter_id, payload }, backfill, now) {
    if (type === 'instance.started' && node.order?.adapter_id === adapter_id) {
      const spots = payload.blind_spots ?? []
      node.declaration = { adapter_id, spots }
      if (backfill) node.view.blind_spots = [...new Set([...node.view.blind_spots, ...spots])]
    }
    const inferred = payload.confidence === 'inferred'
    function assign(target, key, value) {
      const upgrade = !inferred && node.inferred.has(key)
      if (backfill && target[key] != null && !upgrade) return false
      target[key] = value
      if (inferred) node.inferred.add(key)
      else node.inferred.delete(key)
      return true
    }
    for (const [key, value] of Object.entries(payload.metadata ?? {})) {
      assign(node.view.metadata, key, value)
    }
    const { process } = payload
    if (!process || sameProcess(node.deadProcess, process)) return
    const old = node.view.process
    if (!assign(node.view, 'process', process)) return
    if (sameProcess(old, process) && old.shared === process.shared) return
    node.exclusiveAlive = false
    node.nextProbe = now + this.#timeouts.probeIntervalMs
  }

  #startClassification(node, excerpt, token) {
    const finish = outcome => {
      if (node.classification !== token || node.view.turn_generation !== token.generation) return
      this.#finish(node, this.#now(), outcome)
    }
    let result
    try {
      result = this.#classify(excerpt, { instance_id: node.view.instance_id, turn_generation: token.generation })
    } catch {
      return finish()
    }
    if (typeof result?.then === 'function') result.then(finish, () => finish())
    else finish(result)
  }

  #finish(node, now, outcome) {
    const waiting = outcome === 'waiting_input' && now < node.classification.deadline
    node.classification = undefined
    this.revision++
    this.#apply(node, waiting ? ['waiting_input', 'awaiting_reply'] : ['finished', 'turn_completed'], now)
  }

  #apply(node, target, now, time = now) {
    if (!target || !transition(node, time, ...target)) return
    node.changedAt = now
    if (!active(node)) node.sources.clear()
    else if (node.deadProcess && sameProcess(node.view.process, node.deadProcess)) node.view.process = null
    this.#onChange?.()
  }

  eof(connectionId = 'default') {
    const now = this.#now()
    for (const node of this.#sources.disconnect(connectionId)) this.#lost(node, now, 'adapter_disconnected')
  }

  #lost(node, now, reason, deadline = now) {
    if (!active(node) || node.sources.values().some(Boolean)) return
    if (this.#checkProcess(node, now) === false || node.exclusiveAlive) return
    if (reason === 'adapter_disconnected' && this.#timeouts.reconnectGraceMs > 0) {
      node.graceUntil = now + this.#timeouts.reconnectGraceMs
    } else this.#stale(node, deadline, reason)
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
      if (active(other)) this.#stale(other, now, 'process_lost')
    }
    return false
  }

  #stale(node, now, reason) {
    node.classification = undefined
    this.revision++
    this.#apply(node, ['stale', reason], now)
  }

  tick() {
    const now = this.#now()
    if (this.#topology.nextArchive <= now) {
      this.#topology.nextArchive = Infinity
      this.revision++
    }
    for (const node of this.#instances.values()) {
      if (node.bufferUntil <= now) this.#releaseBuffer(node)
      if (active(node)) this.#tickInstance(node, now)
    }
  }

  #tickInstance(node, now) {
    const expired = expireLeases(node, now)
    const leased = node.sources.values().some(Boolean)
    // When a tick crosses both deadlines, finish classification only if it was due first.
    const lossAt = leased ? Infinity : node.graceUntil ?? expired ?? Infinity
    const deadline = node.classification?.deadline
    if (deadline <= now && deadline <= lossAt) this.#finish(node, deadline)

    if (leased) return
    if (expired !== undefined) return this.#lost(node, now, 'heartbeat_timeout', expired)
    if (node.graceUntil !== undefined) {
      if (node.graceUntil <= now) this.#stale(node, node.graceUntil, 'adapter_disconnected')
      return
    }

    const timeout = node.lastSeen + this.#timeouts.unprotectedTimeoutMs
    const silent = node.view.primary_state === 'working' && now >= timeout
    const verifyBeforeTimeout = silent && node.view.process && !node.exclusiveAlive
    if (node.nextProbe <= now || verifyBeforeTimeout) {
      if (this.#checkProcess(node, now) === false) return
    }
    if (silent && !node.exclusiveAlive) this.#stale(node, timeout, 'heartbeat_timeout')
  }

  snapshot() {
    const now = this.#now()
    return structuredClone({
      schema_version: '1.0', captured_at: iso(now), sessions: this.#topology.sessions(now),
    })
  }
}
