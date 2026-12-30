import { toIso } from './state.js'

const CHILD_ROLES = new Set(['subagent', 'worker', 'child'])
const ANCHOR_ROLES = new Set(['coordinator', 'leader', 'lead', 'root'])
const LINK_FIELDS = ['group_id', 'role', 'member_name', 'participation', 'forked_from']
const DEFAULT_FIELDS = Object.freeze({
  participation: 'participant',
  parent_instance_id: null,
  group_id: null,
})

export class Topology {
  #children = new Map()
  #nodes = new WeakMap()
  #instances
  #mergeBufferMs
  #retention
  #nextArchive = Infinity

  constructor(instances, { mergeBufferMs, ...retention }) {
    this.#instances = instances
    this.#mergeBufferMs = mergeBufferMs
    this.#retention = retention
  }

  #node(instance) {
    let meta = this.#nodes.get(instance)
    if (!meta) {
      meta = {
        fields: { ...DEFAULT_FIELDS },
        links: {},
        hint: undefined,
        anchored: false,
        bufferUntil: undefined,
      }
      this.#nodes.set(instance, meta)
    }
    return meta
  }

  #fields(instance) {
    return this.#nodes.get(instance)?.fields ?? DEFAULT_FIELDS
  }

  get hasPendingWork() {
    if (this.#nextArchive !== Infinity) return true
    for (const instance of this.#instances.values()) {
      const meta = this.#nodes.get(instance)
      if (meta?.bufferUntil) return true
    }
    return false
  }

  consumeArchiveDue(now) {
    if (this.#nextArchive > now) return false
    this.#nextArchive = Infinity
    return true
  }

  releaseBuffer(instance) {
    const meta = this.#nodes.get(instance)
    if (!meta?.bufferUntil) return false
    meta.bufferUntil = 0
    return true
  }

  flushBuffers(now) {
    let released = 0
    for (const instance of this.#instances.values()) {
      const meta = this.#nodes.get(instance)
      if (!meta?.bufferUntil || meta.bufferUntil > now) continue
      meta.bufferUntil = 0
      released++
    }
    return released
  }

  link(instance, info, eventTime, now, isBackfill) {
    const meta = this.#node(instance)
    const { parent_instance_id: prevParent, group_id: prevGroup } = meta.fields
    const accepted = this.#mergeLinks(instance, meta, info, eventTime, isBackfill)
    const { parent_instance_id, group_id, role } = meta.fields

    const changed = prevParent !== parent_instance_id || prevGroup !== group_id
    const hasDanglingParent = Boolean(
      parent_instance_id && !this.#instances.get(parent_instance_id)?.hasState
    )
    const isUnboundChild = !parent_instance_id && !group_id && CHILD_ROLES.has(role)

    if (hasDanglingParent || isUnboundChild) {
      meta.bufferUntil ??= now + this.#mergeBufferMs
    } else {
      meta.bufferUntil = 0
    }
    return { accepted, changed }
  }

  sessions(now) {
    this.#nextArchive = Infinity
    const fieldsOf = instance => this.#fields(instance)
    return Array.from(this.#buildGroups(), ([groupKey, group]) => {
      const session = aggregateSession(group, groupKey, now, this.#retention, fieldsOf)
      if (session.eviction_scheduled_at && !session.archived) {
        this.#nextArchive = Math.min(this.#nextArchive, Date.parse(session.eviction_scheduled_at))
      }
      return session
    })
  }

  #setParent(instance, meta, parentId) {
    const oldParent = meta.fields.parent_instance_id
    const oldSiblings = this.#children.get(oldParent)
    oldSiblings?.delete(instance)
    if (oldSiblings?.size === 0) this.#children.delete(oldParent)

    meta.fields.parent_instance_id = parentId
    if (!parentId) return

    let children = this.#children.get(parentId)
    if (!children) {
      children = new Set()
      this.#children.set(parentId, children)
    }
    children.add(instance)
  }

  #mergeLinks(instance, meta, info, eventTime, isBackfill) {
    const isExplicit = info.link_confidence === 'explicit'

    const shouldAccept = key => {
      if (!(key in info)) return false
      const previous = meta.links[key]
      if (!previous) return true
      if (previous.explicit !== isExplicit) return isExplicit
      return !isBackfill && previous.time <= eventTime
    }

    if (shouldAccept('session_hint')) {
      meta.hint = info.session_hint
      meta.links.session_hint = { time: eventTime, explicit: isExplicit }
    }

    for (const key of LINK_FIELDS) {
      if (!shouldAccept(key)) continue
      if (key === 'group_id' && !meta.fields.group_id && instance.hasState && !meta.fields.parent_instance_id) {
        meta.anchored = true
      }
      meta.fields[key] = info[key]
      meta.links[key] = { time: eventTime, explicit: isExplicit }
    }

    if (!shouldAccept('parent_instance_id')) return true
    return this.#mergeParent(instance, meta, info.parent_instance_id, { time: eventTime, explicit: isExplicit })
  }

  #mergeParent(instance, meta, parentId, evidence) {
    // An explicit link may displace a weaker heuristic edge in a cycle.
    let weakerEdge
    let cursor = parentId
    while (cursor && cursor !== instance.id) {
      const ancestor = this.#instances.get(cursor)
      const ancestorMeta = ancestor && this.#nodes.get(ancestor)
      if (evidence.explicit && ancestorMeta?.links.parent_instance_id?.explicit === false) {
        weakerEdge = ancestor
      }
      cursor = ancestorMeta?.fields.parent_instance_id
    }

    const formsCycle = cursor === instance.id
    if (formsCycle) {
      if (!weakerEdge) return false
      const weakerMeta = this.#nodes.get(weakerEdge)
      this.#setParent(weakerEdge, weakerMeta, null)
      delete weakerMeta.links.parent_instance_id
    }

    if (parentId !== meta.fields.parent_instance_id) this.#setParent(instance, meta, parentId)
    meta.links.parent_instance_id = evidence
    return !formsCycle
  }

  #appendSubtree(members, root) {
    // Append descendants breadth-first, starting at this group's new root.
    const start = members.length
    members.push({ instance: root, parentLost: false })
    for (let i = start; i < members.length; i++) {
      const parent = members[i].instance.view
      const parentIsLost = parent.lifecycle === 'ended' || parent.primary_state === 'stale'
      for (const child of this.#children.get(parent.instance_id) ?? []) {
        if (!child.hasState) continue
        const parentLost = child.view.lifecycle === 'alive' && parentIsLost
        members.push({ instance: child, parentLost })
      }
    }
  }

  #buildGroups() {
    const instances = this.#instances
    const groups = new Map()

    for (const instance of instances.values()) {
      if (!instance.hasState) continue
      const meta = this.#nodes.get(instance)
      const parentId = meta?.fields.parent_instance_id
      const hasLiveParent = Boolean(parentId && instances.get(parentId)?.hasState)
      if (hasLiveParent) continue

      const hintInstance = meta?.hint ? instances.get(meta.hint) : undefined
      const hintMeta = hintInstance && this.#nodes.get(hintInstance)
      const owner = hintInstance?.hasState && !hintMeta?.fields.parent_instance_id ? hintInstance : instance
      const ownerMeta = this.#nodes.get(owner)
      if (ownerMeta?.bufferUntil) continue

      const group_id = ownerMeta?.fields.group_id ?? null
      const role = ownerMeta?.fields.role
      const { harness } = owner.view
      const groupKey = group_id ? `group:${harness}:${group_id}` : owner
      let group = groups.get(groupKey)
      if (!group) {
        group = { members: [] }
        groups.set(groupKey, group)
      }

      if (!group_id || ANCHOR_ROLES.has(role)) group.anchor = owner
      else if (ownerMeta?.anchored) group.anchor ??= owner

      this.#appendSubtree(group.members, instance)
    }

    return groups
  }
}

function deriveSessionState(counts, hasError, root, instances) {
  if (counts.waiting_input) return 'waiting_input'
  if (counts.working) return 'working'
  if (hasError) return 'error'
  if (counts.stale) return 'stale'
  if (root) return root.primary_state

  const peers = instances.filter(instance => instance.participation === 'participant')
  if (peers.some(peer => peer.lifecycle === 'alive' && peer.primary_state === 'finished')) return 'finished'
  if (peers.length && peers.every(peer => peer.lifecycle === 'ended' && peer.primary_state === 'finished')) {
    return 'finished'
  }
  return 'idle'
}

// Completion of a later turn retires errors from previously ended children.
function errorDigestTime(anchor, members, fieldsOf) {
  if (anchor) return anchor.digestedAt ?? -Infinity
  let latest = -Infinity
  for (const { instance } of members) {
    if (instance.view.lifecycle === 'alive' &&
        fieldsOf(instance).participation === 'participant' &&
        instance.completedAt !== undefined &&
        instance.completedAt > latest) {
      latest = instance.completedAt
    }
  }
  return latest
}

function aggregateSession({ anchor, members }, groupKey, now, { staleRetentionMs, endedRetentionMs }, fieldsOf) {
  const root = anchor?.view
  const session_id = root?.instance_id ?? groupKey
  const { harness } = root ?? members[0].instance.view
  const { group_id } = fieldsOf(anchor ?? members[0].instance)
  const counts = { idle: 0, working: 0, waiting_input: 0, finished: 0, error: 0, stale: 0 }
  const attention = []
  const instances = []
  const digestedAt = errorDigestTime(anchor, members, fieldsOf)

  let hasError = false
  let hasActiveMember = false
  let hasStaleMember = false
  let hasLostParent = false
  let lastChange = -Infinity
  let lastSeen = -Infinity

  for (const { instance, parentLost } of members) {
    const { view } = instance
    const fields = fieldsOf(instance)
    instances.push({ ...view, ...fields, session_id, parent_lost: parentLost })

    if (instance.changedAt > lastChange) lastChange = instance.changedAt
    if (instance.lastSeen > lastSeen) lastSeen = instance.lastSeen
    if (instance.isActive) hasActiveMember = true
    if (instance.isStale) hasStaleMember = true
    if (parentLost) hasLostParent = true

    if (fields.participation === 'auxiliary' && view.primary_state !== 'waiting_input') continue

    counts[view.primary_state]++
    if (view.primary_state === 'waiting_input' || view.primary_state === 'stale') {
      attention.push(view.instance_id)
    } else if (view.primary_state === 'error' &&
        (instance === anchor || view.lifecycle === 'alive' || instance.since > digestedAt)) {
      hasError = true
      attention.push(view.instance_id)
    }
  }

  const retentionMs = hasStaleMember ? staleRetentionMs : endedRetentionMs
  const updatedAt = Math.max(lastChange, lastSeen)
  const evictionAt = hasActiveMember ? null : lastChange + retentionMs

  return {
    session_id,
    harness,
    root_instance_id: root?.instance_id ?? null,
    group_id,
    aggregated_state: deriveSessionState(counts, hasError, root, instances),
    root_state: root?.primary_state ?? null,
    root_reason: root?.reason ?? null,
    has_degraded_nodes: hasError || counts.stale > 0 || hasLostParent,
    counts_by_state: counts,
    attention_instances: attention,
    archived: evictionAt !== null && evictionAt <= now,
    updated_at: toIso(updatedAt),
    eviction_scheduled_at: evictionAt === null ? null : toIso(evictionAt),
    instances,
  }
}
