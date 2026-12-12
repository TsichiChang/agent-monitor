const authority = { daemon: 3, extension: 3, acp: 3, hook: 2, file_watcher: 1, poller: 1 }
const phases = {
  'state.snapshot': 0, 'instance.started': 1, 'turn.started': 2,
  // Activity, retries, compaction and non-human waits share phase 3.
  'hitl.requested': 4, 'hitl.resolved': 4,
  'turn.ended': 5, 'turn.interrupted': 5, 'idle.entered': 5,
  'instance.ended': 6, 'error.occurred': 6,
}

export function inOrder(node, frame, { stream, replay }) {
  const { adapter_id, type, seq } = frame
  const time = Date.parse(frame.occurred_at)
  const last = node.order
  const same = last?.adapter_id === adapter_id && last.stream === stream
  const tier = authority[frame.source_kind]
  const phase = phases[type] ?? 3
  const turn = frame.payload.turn_id
  const restoring = type === 'state.snapshot' && node.view.primary_state === 'stale'
  if ((replay || restoring) && time < last?.time) return false
  if (same) {
    // A sequence orders live events. Replayed snapshots retain their native time.
    if (time < last.time && (type === 'state.snapshot' || !seq)) return false
  } else if (last) {
    const delta = time - last.time
    if (delta < -50) return false
    if (delta <= 50 && tier < last.tier) return false
    if (delta <= 50 && tier === last.tier && !restoring) {
      const differentTurn = turn && last.turn && turn !== last.turn
      if (differentTurn ? delta < 0 : phase < last.phase) return false
    }
  }
  node.order = { adapter_id, stream, tier, phase, turn, time: Math.max(last?.time ?? time, time) }
  return true
}

export class Sources {
  #adapters = new Map()
  #connections = new Map()
  #batches = new Map()
  #instances
  #leaseMs

  constructor(instances, { leaseMs = 30_000 }) {
    this.#instances = instances
    this.#leaseMs = leaseMs
  }

  receive(frame, id, now) {
    const { adapter_id, event_id, seq, type, payload } = frame
    let adapter = this.#adapters.get(adapter_id)
    if (!adapter) {
      adapter = { events: new Set(), seq: 0 }
      this.#adapters.set(adapter_id, adapter)
    }
    if (adapter.events.has(event_id)) return
    adapter.events.add(event_id)
    if (adapter.events.size > 10_000) adapter.events.delete(adapter.events.values().next().value)

    let connection = this.#connections.get(id)
    if (connection?.adapter_id !== adapter_id) connection = undefined
    if (type === 'adapter.hello') {
      if (adapter.epoch !== payload.adapter_epoch) {
        adapter.epoch = payload.adapter_epoch
        adapter.seq = 0
      }
      connection = { adapter_id, epoch: adapter.epoch, defaults: [...(payload.default_blind_spots ?? [])] }
    }
    if (connection && adapter.epoch !== connection.epoch) return
    if (seq !== undefined) {
      if (seq <= adapter.seq) return
      adapter.seq = seq
    }
    if (type === 'adapter.hello') this.#connections.set(id, connection)
    if (connection) connection.expires = now + this.#leaseMs
    const batch = this.#batches.get(id)
    const replay = type === 'state.snapshot' && (payload.sync_id || batch?.adapter_id === adapter_id)
    // A persistent stream spans reconnects. A Hook's ordered batch ends with its socket.
    return { connection, batch, replay, stream: connection?.epoch ?? id }
  }

  observe(node, { adapter_id, payload }, { connection, batch, replay }, accepted) {
    // A coarse replay can restore the lease while the reducer keeps a more precise state.
    if (connection) {
      node.sources.set(adapter_id, connection)
      node.graceUntil = undefined
    }
    if (accepted && !replay) {
      for (const open of this.#batches.values()) open.candidates.delete(node)
    }
    if (replay && batch?.adapter_id === adapter_id && (!payload.sync_id || payload.sync_id === batch.sync_id)) {
      batch.candidates.delete(node)
      batch.snapshots.push(node)
    }
  }

  begin({ adapter_id, payload }, id) {
    // Capture membership at receipt. Live arrivals during a scan are never missing.
    const candidates = new Set()
    for (const node of this.#instances.values()) {
      if (node.sources.has(adapter_id)) candidates.add(node)
    }
    this.#batches.set(id, { ...payload, adapter_id, candidates, snapshots: [] })
  }

  end({ adapter_id, payload }, id) {
    const batch = this.#batches.get(id)
    if (!batch || batch.adapter_id !== adapter_id || batch.sync_id !== payload.sync_id) return
    this.#batches.delete(id)
    const complete = batch.scope === 'full' && payload.scope === 'full' && batch.reason === payload.reason &&
      (payload.snapshot_count === undefined || batch.snapshots.length === payload.snapshot_count)
    return { snapshots: batch.snapshots, missing: complete ? batch.candidates : [] }
  }

  *disconnect(id) {
    this.#batches.delete(id)
    const connection = this.#connections.get(id)
    if (!connection) return
    this.#connections.delete(id)
    for (const node of this.#instances.values()) {
      if (node.sources.get(connection.adapter_id) !== connection) continue
      // Preserve the Adapter binding for full reconciliation after reconnect.
      node.sources.set(connection.adapter_id, undefined)
      yield node
    }
  }
}
