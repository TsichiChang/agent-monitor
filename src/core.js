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
    const accepted = link || (permits(node.view, frame) && inOrder(node, frame, source))
    this.#sources.observe(node, frame, source, accepted && !link)
    if (!accepted && type !== 'state.snapshot' && type !== 'instance.started') return

    this.#instances.set(instance_id, node)
    this.revision++
    const time = Date.parse(occurred_at)
    const topology = link ? payload : payload.topology
    if (topology && !this.#topology.link(node, topology, time, now, !accepted)) this.record('cycle_rejected')
    this.#metadata(node, payload, !accepted, now)
    if (type === 'instance.started' && node.order?.adapter_id === adapter_id) {
      const spots = payload.blind_spots ?? []
      node.declaration = { adapter_id, spots }
      if (!accepted) node.view.blind_spots = [...new Set([...node.view.blind_spots, ...spots])]
    }
    if (!accepted) return

    if (!node.sources.has(adapter_id)) node.sources.set(adapter_id, undefined)
    node.graceUntil = undefined
    seen(node, now)
    if (link) return
    const excerpt = payload.last_assistant_excerpt
    const classify = this.#classify && excerpt?.trim() && !payload.skip_classifier
    const target = reduce(node, frame, classify)
    if (classify) {
      const token = { generation: node.view.turn_generation, deadline: now + this.#timeouts.classifierTimeoutMs }
      node.classification = token
      this.#apply(node, target, now, time)
      if (node.classification === token) this.#startClassification(node, excerpt, token)
    } else {
      this.#apply(node, target, now, time)
    }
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
      case 'adapter.sync_end': {
        const batch = this.#sources.end(frame, id)
        if (!batch) return
        for (const node of batch.snapshots) {
          if (node.bufferUntil) {
            node.bufferUntil = 0
            this.revision++
          }
        }
        for (const node of batch.missing) {
          node.sources.delete(frame.adapter_id)
          this.#lost(node, now, 'process_lost')
        }
      }
    }
  }

  #metadata(node, payload, backfill, now) {
    const inferred = payload.confidence === 'inferred'
    const assign = (key, current) => {
      if (backfill && current != null && (inferred || !node.inferred.has(key))) return false
      if (inferred) node.inferred.add(key)
      else node.inferred.delete(key)
      return true
    }
    if (payload.process && !sameProcess(node.deadProcess, payload.process) && assign('process', node.view.process)) {
      const old = node.view.process
      if (!sameProcess(old, payload.process) || old.shared !== payload.process.shared) {
        node.exclusiveAlive = false
        node.nextProbe = now + this.#timeouts.probeIntervalMs
      }
      node.view.process = payload.process
    }
    for (const [key, value] of Object.entries(payload.metadata ?? {})) {
      if (assign(key, node.view.metadata[key])) node.view.metadata[key] = value
    }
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
    if (alive === false) {
      for (const other of this.#instances.values()) {
        const { process } = other.view
        if (!sameProcess(process, fingerprint)) continue
        other.deadProcess = process
        other.exclusiveAlive = false
        other.nextProbe = undefined
        if (active(other)) this.#stale(other, now, 'process_lost')
      }
    }
    return alive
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
      if (node.bufferUntil && node.bufferUntil <= now) {
        node.bufferUntil = 0
        this.revision++
      }
      if (!active(node)) continue
      let expired
      for (const [id, connection] of node.sources) {
        if (connection?.expires <= now) {
          node.sources.set(id, undefined)
          expired = Math.max(expired ?? -Infinity, connection.expires)
        }
      }
      const leased = node.sources.values().some(Boolean)
      const lossAt = leased ? Infinity : node.graceUntil ?? expired ?? Infinity
      if (node.classification?.deadline <= Math.min(now, lossAt)) this.#finish(node, node.classification.deadline)
      if (leased) continue
      if (expired !== undefined) {
        this.#lost(node, now, 'heartbeat_timeout', expired)
        continue
      }
      if (node.graceUntil !== undefined) {
        if (node.graceUntil <= now) this.#stale(node, node.graceUntil, 'adapter_disconnected')
        continue
      }
      const deadline = node.lastSeen + this.#timeouts.unprotectedTimeoutMs
      const unprotected = node.view.primary_state === 'working' && now >= deadline
      if (node.nextProbe <= now || (unprotected && node.view.process && !node.exclusiveAlive)) {
        if (this.#checkProcess(node, now) === false) continue
      }
      if (unprotected && !node.exclusiveAlive) this.#stale(node, deadline, 'heartbeat_timeout')
    }
  }

  snapshot() {
    const now = this.#now()
    return structuredClone({
      schema_version: '1.0', captured_at: iso(now), sessions: this.#topology.sessions(now),
    })
  }
}
