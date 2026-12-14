import { iso } from './state.js'

export class Topology {
  #children = new Map()
  #instances
  #mergeBufferMs
  #retention
  nextArchive = Infinity

  constructor(instances, { mergeBufferMs, ...retention }) {
    this.#instances = instances
    this.#mergeBufferMs = mergeBufferMs
    this.#retention = retention
  }

  #setParent(node, id) {
    const { view } = node
    const siblings = this.#children.get(view.parent_instance_id)
    siblings?.delete(node)
    if (siblings?.size === 0) this.#children.delete(view.parent_instance_id)
    view.parent_instance_id = id
    view.parent_lost = false
    if (!id) return
    if (!this.#children.has(id)) this.#children.set(id, new Set())
    this.#children.get(id).add(node)
  }

  link(node, info, time, now, backfill) {
    const { parent_instance_id: parent, group_id: group } = node.view
    const ok = this.#merge(node, info, time, backfill)
    const { parent_instance_id, group_id, role } = node.view
    if (parent !== parent_instance_id || group !== group_id) node.changedAt = now
    const dangling = parent_instance_id && !this.#instances.get(parent_instance_id)?.view.primary_state
    const unbound = !parent_instance_id && !group_id && ['subagent', 'worker', 'child'].includes(role)
    if (dangling || unbound) node.bufferUntil ??= now + this.#mergeBufferMs
    else node.bufferUntil = 0
    return ok
  }

  #merge(node, info, time, backfill) {
    const { view } = node
    const explicit = info.link_confidence === 'explicit'
    node.links ??= {}
    const accept = key => {
      if (!(key in info)) return false
      const last = node.links[key]
      if (!last) return true
      if (last.explicit !== explicit) return explicit
      return !backfill && last.time <= time
    }
    if (accept('session_hint')) {
      node.hint = info.session_hint
      node.links.session_hint = { time, explicit }
    }
    for (const key of ['group_id', 'role', 'member_name', 'participation', 'forked_from']) {
      if (!accept(key)) continue
      if (key === 'group_id' && !view.group_id && view.primary_state && !view.parent_instance_id) {
        node.anchored = true
      }
      view[key] = info[key]
      node.links[key] = { time, explicit }
    }
    if (!accept('parent_instance_id')) return true
    return this.#mergeParent(node, info.parent_instance_id, { time, explicit })
  }

  #mergeParent(node, parentId, evidence) {
    // An explicit link may displace a weaker edge in a cycle.
    let weaker
    let id = parentId
    while (id && id !== node.view.instance_id) {
      const ancestor = this.#instances.get(id)
      if (evidence.explicit && ancestor?.links?.parent_instance_id?.explicit === false) weaker = ancestor
      id = ancestor?.view.parent_instance_id
    }
    const cycle = id === node.view.instance_id
    if (cycle) {
      if (!weaker) return false
      this.#setParent(weaker, null)
      delete weaker.links.parent_instance_id
    }
    if (parentId !== node.view.parent_instance_id) this.#setParent(node, parentId)
    node.links.parent_instance_id = evidence
    return !cycle
  }

  #appendTree(members, root) {
    // Append descendants breadth-first, starting at this group's new root.
    const start = members.length
    members.push(root)
    for (let i = start; i < members.length; i++) {
      const parent = members[i].view
      const lost = parent.lifecycle === 'ended' || parent.primary_state === 'stale'
      for (const child of this.#children.get(parent.instance_id) ?? []) {
        if (!child.view.primary_state) continue
        child.view.parent_lost = child.view.lifecycle === 'alive' && lost
        members.push(child)
      }
    }
  }

  #groups() {
    const instances = this.#instances
    const groups = new Map()
    for (const root of instances.values()) {
      if (!root.view.primary_state || instances.get(root.view.parent_instance_id)?.view.primary_state) continue
      const hint = instances.get(root.hint)
      const owner = hint?.view.primary_state && !hint.view.parent_instance_id ? hint : root
      if (owner.bufferUntil) continue
      const { group_id, harness, role } = owner.view
      const key = group_id ? 'group:' + harness + ':' + group_id : owner
      if (!groups.has(key)) groups.set(key, { members: [] })
      const group = groups.get(key)
      if (!group_id || ['coordinator', 'leader', 'lead', 'root'].includes(role)) group.anchor = owner
      else if (owner.anchored) group.anchor ??= owner
      this.#appendTree(group.members, root)
    }
    return groups
  }

  sessions(now) {
    this.nextArchive = Infinity
    return Array.from(this.#groups(), ([key, group]) => {
      const session = aggregate(group, key, now, this.#retention)
      if (session.eviction_scheduled_at && !session.archived) {
        this.nextArchive = Math.min(this.nextArchive, Date.parse(session.eviction_scheduled_at))
      }
      return session
    })
  }
}

function sessionState(counts, hasError, root, instances) {
  if (counts.waiting_input) return 'waiting_input'
  if (counts.working) return 'working'
  if (hasError) return 'error'
  if (counts.stale) return 'stale'
  if (root) return root.primary_state

  const peers = instances.filter(i => i.participation === 'participant')
  if (peers.some(i => i.lifecycle === 'alive' && i.primary_state === 'finished')) return 'finished'
  if (peers.length && peers.every(i => i.lifecycle === 'ended' && i.primary_state === 'finished')) return 'finished'
  return 'idle'
}

// Completion of a later turn retires errors from previously ended children.
function digestedAt(anchor, members) {
  if (anchor) return anchor.digestedAt ?? -Infinity
  let latest = -Infinity
  for (const { view, completedAt } of members) {
    if (view.lifecycle === 'alive' && view.participation === 'participant' && completedAt > latest) {
      latest = completedAt
    }
  }
  return latest
}

function aggregate({ anchor, members }, key, now, { staleRetentionMs, endedRetentionMs }) {
  const root = anchor?.view
  const session_id = root?.instance_id ?? key
  const { harness, group_id } = root ?? members[0].view
  const counts = { idle: 0, working: 0, waiting_input: 0, finished: 0, error: 0, stale: 0 }
  const attention = []
  const instances = members.map(({ view }) => ({ ...view, session_id }))
  const digested = digestedAt(anchor, members)
  let hasError = false
  for (const node of members) {
    const { view } = node
    if (view.participation === 'auxiliary' && view.primary_state !== 'waiting_input') continue
    counts[view.primary_state]++
    if (view.primary_state === 'waiting_input' || view.primary_state === 'stale') attention.push(view.instance_id)
    if (view.primary_state === 'error' &&
        (node === anchor || view.lifecycle === 'alive' || node.since > digested)) {
      hasError = true
      attention.push(view.instance_id)
    }
  }
  const active = instances.some(i => i.lifecycle === 'alive' && i.primary_state !== 'stale')
  const retention = instances.some(i => i.primary_state === 'stale') ? staleRetentionMs : endedRetentionMs
  const lastChange = Math.max(...members.map(node => node.changedAt))
  const updated = Math.max(lastChange, ...members.map(node => node.lastSeen))
  const eviction = active ? null : lastChange + retention
  return {
    session_id, harness, root_instance_id: root?.instance_id ?? null,
    group_id, aggregated_state: sessionState(counts, hasError, root, instances),
    root_state: root?.primary_state ?? null, root_reason: root?.reason ?? null,
    has_degraded_nodes: hasError || counts.stale > 0 || instances.some(i => i.parent_lost),
    counts_by_state: counts, attention_instances: attention,
    archived: eviction !== null && eviction <= now, updated_at: iso(updated),
    eviction_scheduled_at: eviction === null ? null : iso(eviction),
    instances,
  }
}
