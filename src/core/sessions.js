import { toIso } from './state.js'

const CHILD_ROLES = new Set(['subagent', 'worker', 'child'])
const ANCHOR_ROLES = new Set(['coordinator', 'leader', 'lead', 'root'])
const LINK_FIELDS = ['group_id', 'role', 'member_name', 'participation', 'forked_from']

export class Topology {
  #children = new Map()
  #instances
  #mergeBufferMs
  #retention
  #nextArchive = Infinity

  constructor(instances, { mergeBufferMs, ...retention }) {
    this.#instances = instances
    this.#mergeBufferMs = mergeBufferMs
    this.#retention = retention
  }

  consumeArchiveDue(now) {
    if (this.#nextArchive > now) return false
    this.#nextArchive = Infinity
    return true
  }

  link(node, info, eventTime, now, isBackfill) {
    const { parent_instance_id: prevParent, group_id: prevGroup } = node.view
    const accepted = this.#mergeLinks(node, info, eventTime, isBackfill)
    const { parent_instance_id, group_id, role } = node.view

    if (prevParent !== parent_instance_id || prevGroup !== group_id) {
      node.changedAt = now
    }

    const hasDanglingParent = Boolean(
      parent_instance_id && !this.#instances.get(parent_instance_id)?.view.primary_state
    )
    const isUnboundChild = !parent_instance_id && !group_id && CHILD_ROLES.has(role)

    if (hasDanglingParent || isUnboundChild) {
      node.bufferUntil ??= now + this.#mergeBufferMs
    } else {
      node.bufferUntil = 0
    }
    return accepted
  }

  sessions(now) {
    this.#nextArchive = Infinity
    return Array.from(this.#buildGroups(), ([groupKey, group]) => {
      const session = aggregateSession(group, groupKey, now, this.#retention)
      if (session.eviction_scheduled_at && !session.archived) {
        this.#nextArchive = Math.min(this.#nextArchive, Date.parse(session.eviction_scheduled_at))
      }
      return session
    })
  }

  #setParent(node, parentId) {
    const { view } = node
    const oldSiblings = this.#children.get(view.parent_instance_id)
    oldSiblings?.delete(node)
    if (oldSiblings?.size === 0) this.#children.delete(view.parent_instance_id)

    view.parent_instance_id = parentId
    view.parent_lost = false
    if (!parentId) return

    let children = this.#children.get(parentId)
    if (!children) {
      children = new Set()
      this.#children.set(parentId, children)
    }
    children.add(node)
  }

  #mergeLinks(node, info, eventTime, isBackfill) {
    const { view } = node
    const isExplicit = info.link_confidence === 'explicit'
    node.links ??= {}

    const shouldAccept = key => {
      if (!(key in info)) return false
      const previous = node.links[key]
      if (!previous) return true
      if (previous.explicit !== isExplicit) return isExplicit
      return !isBackfill && previous.time <= eventTime
    }

    if (shouldAccept('session_hint')) {
      node.hint = info.session_hint
      node.links.session_hint = { time: eventTime, explicit: isExplicit }
    }

    for (const key of LINK_FIELDS) {
      if (!shouldAccept(key)) continue
      if (key === 'group_id' && !view.group_id && view.primary_state && !view.parent_instance_id) {
        node.anchored = true
      }
      view[key] = info[key]
      node.links[key] = { time: eventTime, explicit: isExplicit }
    }

    if (!shouldAccept('parent_instance_id')) return true
    return this.#mergeParent(node, info.parent_instance_id, { time: eventTime, explicit: isExplicit })
  }

  #mergeParent(node, parentId, evidence) {
    // An explicit link may displace a weaker heuristic edge in a cycle.
    let weakerEdge
    let cursor = parentId
    while (cursor && cursor !== node.view.instance_id) {
      const ancestor = this.#instances.get(cursor)
      if (evidence.explicit && ancestor?.links?.parent_instance_id?.explicit === false) {
        weakerEdge = ancestor
      }
      cursor = ancestor?.view.parent_instance_id
    }

    const formsCycle = cursor === node.view.instance_id
    if (formsCycle) {
      if (!weakerEdge) return false
      this.#setParent(weakerEdge, null)
      delete weakerEdge.links.parent_instance_id
    }

    if (parentId !== node.view.parent_instance_id) this.#setParent(node, parentId)
    node.links.parent_instance_id = evidence
    return !formsCycle
  }

  #appendSubtree(members, root) {
    // Append descendants breadth-first, starting at this group's new root.
    const start = members.length
    members.push(root)
    for (let i = start; i < members.length; i++) {
      const parent = members[i].view
      const parentIsLost = parent.lifecycle === 'ended' || parent.primary_state === 'stale'
      for (const child of this.#children.get(parent.instance_id) ?? []) {
        if (!child.view.primary_state) continue
        child.view.parent_lost = child.view.lifecycle === 'alive' && parentIsLost
        members.push(child)
      }
    }
  }

  #buildGroups() {
    const instances = this.#instances
    const groups = new Map()

    for (const node of instances.values()) {
      if (!node.view.primary_state) continue
      const hasLiveParent = Boolean(instances.get(node.view.parent_instance_id)?.view.primary_state)
      if (hasLiveParent) continue

      const hintNode = instances.get(node.hint)
      const owner = hintNode?.view.primary_state && !hintNode.view.parent_instance_id ? hintNode : node
      if (owner.bufferUntil) continue

      const { group_id, harness, role } = owner.view
      const groupKey = group_id ? `group:${harness}:${group_id}` : owner
      let group = groups.get(groupKey)
      if (!group) {
        group = { members: [] }
        groups.set(groupKey, group)
      }

      if (!group_id || ANCHOR_ROLES.has(role)) group.anchor = owner
      else if (owner.anchored) group.anchor ??= owner

      this.#appendSubtree(group.members, node)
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
function errorDigestTime(anchor, members) {
  if (anchor) return anchor.digestedAt ?? -Infinity
  let latest = -Infinity
  for (const { view, completedAt } of members) {
    if (view.lifecycle === 'alive' &&
        view.participation === 'participant' &&
        completedAt !== undefined &&
        completedAt > latest) {
      latest = completedAt
    }
  }
  return latest
}

function aggregateSession({ anchor, members }, groupKey, now, { staleRetentionMs, endedRetentionMs }) {
  const root = anchor?.view
  const session_id = root?.instance_id ?? groupKey
  const { harness, group_id } = root ?? members[0].view
  const counts = { idle: 0, working: 0, waiting_input: 0, finished: 0, error: 0, stale: 0 }
  const attention = []
  const instances = []
  const digestedAt = errorDigestTime(anchor, members)

  let hasError = false
  let hasActiveMember = false
  let hasStaleMember = false
  let hasLostParent = false
  let lastChange = -Infinity
  let lastSeen = -Infinity

  for (const node of members) {
    const { view } = node
    instances.push({ ...view, session_id })

    if (node.changedAt > lastChange) lastChange = node.changedAt
    if (node.lastSeen > lastSeen) lastSeen = node.lastSeen
    if (view.lifecycle === 'alive' && view.primary_state !== 'stale') hasActiveMember = true
    if (view.primary_state === 'stale') hasStaleMember = true
    if (view.parent_lost) hasLostParent = true

    if (view.participation === 'auxiliary' && view.primary_state !== 'waiting_input') continue

    counts[view.primary_state]++
    if (view.primary_state === 'waiting_input' || view.primary_state === 'stale') {
      attention.push(view.instance_id)
    } else if (view.primary_state === 'error' &&
        (node === anchor || view.lifecycle === 'alive' || node.since > digestedAt)) {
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
