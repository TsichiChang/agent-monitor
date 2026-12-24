const MAX_DEDUP_EVENTS = 10_000
const TIE_BREAK_WINDOW_MS = 50

const SOURCE_AUTHORITY = {
  daemon: 3,
  extension: 3,
  acp: 3,
  hook: 2,
  file_watcher: 1,
  poller: 1,
}

const EVENT_PHASES = {
  'state.snapshot': 0,
  'instance.started': 1,
  'turn.started': 2,
  // Activity, retries, compaction and non-human waits share phase 3.
  'hitl.requested': 4,
  'hitl.resolved': 4,
  'turn.ended': 5,
  'turn.interrupted': 5,
  'idle.entered': 5,
  'instance.ended': 6,
  'error.occurred': 6,
}

// Within 50 ms, source authority breaks ties before the phase of a turn.
function takesPrecedenceOver(previous, next, isRestoringFromStale) {
  const deltaMs = next.time - previous.time
  if (deltaMs < -TIE_BREAK_WINDOW_MS) return false
  if (deltaMs > TIE_BREAK_WINDOW_MS) return true
  if (next.tier !== previous.tier) return next.tier > previous.tier
  if (isRestoringFromStale) return true
  if (next.turn && previous.turn && next.turn !== previous.turn) return deltaMs >= 0
  return next.phase >= previous.phase
}

export class Sources {
  #adapters = new Map()
  #connections = new Map()
  #batches = new Map()
  #records = new WeakMap()
  #receipts = new WeakMap()
  #instances
  #leaseMs

  constructor(instances, { leaseMs = 30_000 } = {}) {
    this.#instances = instances
    this.#leaseMs = leaseMs
  }

  #record(instance) {
    let record = this.#records.get(instance)
    if (!record) {
      record = {
        bindings: new Map(),
        order: undefined,
        declaration: undefined,
      }
      this.#records.set(instance, record)
    }
    return record
  }

  receive(frame, connectionId, now) {
    const { adapter_id, event_id, seq, type, payload } = frame

    let adapter = this.#adapters.get(adapter_id)
    if (!adapter) {
      adapter = { events: new Set(), seq: 0 }
      this.#adapters.set(adapter_id, adapter)
    }

    if (adapter.events.has(event_id)) return
    adapter.events.add(event_id)
    if (adapter.events.size > MAX_DEDUP_EVENTS) {
      adapter.events.delete(adapter.events.values().next().value)
    }

    let connection = this.#connections.get(connectionId)
    if (connection?.adapter_id !== adapter_id) connection = undefined

    if (type === 'adapter.hello') {
      if (adapter.epoch !== payload.adapter_epoch) {
        adapter.epoch = payload.adapter_epoch
        adapter.seq = 0
      }
      connection = {
        adapter_id,
        epoch: adapter.epoch,
        defaults: [...(payload.default_blind_spots ?? [])],
        expires: -Infinity,
      }
    }

    if (connection && adapter.epoch !== connection.epoch) return
    if (seq !== undefined) {
      if (seq <= adapter.seq) return
      adapter.seq = seq
    }

    // Commit the connection only after epoch and sequence checks accept the handshake.
    if (type === 'adapter.hello') this.#connections.set(connectionId, connection)
    const batch = this.#batches.get(connectionId)
    // A partial poll says nothing about writers outside this batch. Keep their
    // existing deadlines, even when another writer is readable on every poll.
    const scope = type === 'adapter.sync_start' ? payload.scope : batch?.scope
    const partialPoll = frame.source_kind === 'poller' && scope === 'partial'
    const expires = now + this.#leaseMs
    if (connection && !partialPoll) connection.expires = expires
    const replay = Boolean(type === 'state.snapshot' && (payload.sync_id || batch?.adapter_id === adapter_id))
    // A persistent stream spans reconnects. A Hook's ordered batch ends with its socket.
    const receipt = Object.freeze({})
    this.#receipts.set(receipt, {
      connection,
      batch,
      replay,
      stream: connection?.epoch ?? connectionId,
      rowExpiry: partialPoll ? expires : undefined,
    })
    return receipt
  }

  acceptOrder(instance, frame, receipt, { isStale = false } = {}) {
    const { stream, replay } = this.#receipts.get(receipt)
    const { adapter_id, type, seq, source_kind, occurred_at, payload } = frame
    const next = {
      adapter_id,
      stream,
      time: Date.parse(occurred_at),
      tier: SOURCE_AUTHORITY[source_kind],
      phase: EVENT_PHASES[type] ?? 3,
      turn: payload.turn_id,
    }

    const record = this.#record(instance)
    const previous = record.order
    if (previous) {
      const isSameStream = previous.adapter_id === adapter_id && previous.stream === stream
      const isRestoringFromStale = type === 'state.snapshot' && isStale

      // A sequence orders live events. Replayed snapshots retain their native time.
      if ((replay || isRestoringFromStale) && next.time < previous.time) return false
      if (isSameStream && next.time < previous.time && (type === 'state.snapshot' || !seq)) return false
      if (!isSameStream && !takesPrecedenceOver(previous, next, isRestoringFromStale)) return false
      next.time = Math.max(previous.time, next.time)
    }

    record.order = next
    return true
  }

  orderTime(instance) {
    return this.#records.get(instance)?.order?.time
  }

  observe(instance, { adapter_id, payload }, receipt, accepted) {
    const { connection, batch, replay, rowExpiry } = this.#receipts.get(receipt)
    const record = this.#record(instance)

    // A coarse replay can restore the lease while the reducer keeps a more precise state.
    if (connection) {
      if (rowExpiry !== undefined) {
        connection.rowExpiries ??= new WeakMap()
        connection.rowExpiries.set(instance, rowExpiry)
      }
      record.bindings.set(adapter_id, connection)
    }

    if (accepted && !replay) {
      for (const openBatch of this.#batches.values()) openBatch.candidates.delete(instance)
    }

    const belongsToBatch = replay &&
      batch?.adapter_id === adapter_id &&
      (!payload.sync_id || payload.sync_id === batch.sync_id)
    if (belongsToBatch) {
      batch.candidates.delete(instance)
      batch.snapshots.push(instance)
    }

    return Boolean(connection)
  }

  bindAdapter(instance, adapterId) {
    const { bindings } = this.#record(instance)
    if (!bindings.has(adapterId)) bindings.set(adapterId, undefined)
  }

  declareBlindSpots(instance, adapterId, spots) {
    const record = this.#records.get(instance)
    if (record?.order?.adapter_id !== adapterId) return false
    record.declaration = { adapter_id: adapterId, spots: [...spots] }
    return true
  }

  blindSpotsFor(instance, adapterId) {
    const record = this.#records.get(instance)
    if (!record) return []
    const defaults = record.bindings.get(adapterId)?.defaults ?? []
    const declared = record.declaration?.adapter_id === adapterId ? record.declaration.spots : []
    return [...defaults, ...declared]
  }

  hasActiveLease(instance) {
    const record = this.#records.get(instance)
    return Boolean(record && record.bindings.values().some(Boolean))
  }

  // Expired sources keep their adapter IDs for the next full sync.
  expireLeases(instance, now) {
    const record = this.#records.get(instance)
    if (!record) return

    let latestExpiry
    for (const [adapterId, connection] of record.bindings) {
      if (!connection || connection.expires > now) continue
      const rowExpiry = connection.rowExpiries?.get(instance) ?? -Infinity
      const expires = Math.max(connection.expires, rowExpiry)
      if (expires > now) continue
      connection.rowExpiries?.delete(instance)
      record.bindings.set(adapterId, undefined)
      if (latestExpiry === undefined || expires > latestExpiry) latestExpiry = expires
    }
    return latestExpiry
  }

  clearLeases(instance) {
    const record = this.#records.get(instance)
    if (!record) return
    for (const connection of record.bindings.values()) {
      connection?.rowExpiries?.delete(instance)
    }
    record.bindings.clear()
  }

  heartbeatTargets(connectionId, adapterId) {
    const connection = this.#connections.get(connectionId)
    if (!connection || connection.adapter_id !== adapterId) return []

    const targets = []
    for (const instance of this.#instances.values()) {
      if (this.#records.get(instance)?.bindings.get(adapterId) === connection) {
        targets.push(instance)
      }
    }
    return targets
  }

  beginSync({ adapter_id, payload }, connectionId) {
    // Capture membership at receipt. Live arrivals during a scan are never missing.
    const candidates = new Set()
    for (const instance of this.#instances.values()) {
      if (this.#records.get(instance)?.bindings.has(adapter_id)) candidates.add(instance)
    }
    this.#batches.set(connectionId, { ...payload, adapter_id, candidates, snapshots: [] })
  }

  endSync({ adapter_id, payload }, connectionId) {
    const batch = this.#batches.get(connectionId)
    if (!batch || batch.adapter_id !== adapter_id || batch.sync_id !== payload.sync_id) return
    this.#batches.delete(connectionId)

    const isCompleteFullSync = batch.scope === 'full' &&
      payload.scope === 'full' &&
      batch.reason === payload.reason &&
      (payload.snapshot_count === undefined || batch.snapshots.length === payload.snapshot_count)
    if (!isCompleteFullSync) return { snapshots: batch.snapshots, missing: [] }

    const missing = [...batch.candidates]
    for (const instance of missing) {
      const bindings = this.#records.get(instance)?.bindings
      bindings?.get(adapter_id)?.rowExpiries?.delete(instance)
      bindings?.delete(adapter_id)
    }
    return { snapshots: batch.snapshots, missing }
  }

  disconnect(connectionId) {
    this.#batches.delete(connectionId)
    const connection = this.#connections.get(connectionId)
    if (!connection) return []
    this.#connections.delete(connectionId)

    const affected = []
    for (const instance of this.#instances.values()) {
      const bindings = this.#records.get(instance)?.bindings
      if (bindings?.get(connection.adapter_id) !== connection) continue
      // Preserve the Adapter binding for full reconciliation after reconnect.
      connection.rowExpiries?.delete(instance)
      bindings.set(connection.adapter_id, undefined)
      affected.push(instance)
    }
    return affected
  }
}
