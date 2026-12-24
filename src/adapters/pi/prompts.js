import { randomUUID } from 'node:crypto'
import { scopedId, text } from '../shared.js'

const HUMAN_KINDS = new Set(['user_question', 'auth_or_trust', 'permission_approval'])
const KNOWN_RESOLUTIONS = new Set(['approved', 'denied', 'answered', 'dismissed'])

function dialogKind(method) {
  if (method === 'confirm') return 'permission_approval'
  if (method === 'select' || method === 'input' || method === 'editor') return 'user_question'
}

function rpcRequest(event) {
  const kind = dialogKind(event?.method)
  if (!kind || !text(event.id)) return
  return {
    blocker_id: scopedId('rpc:', event.id),
    kind: HUMAN_KINDS.has(event.purpose) ? event.purpose : kind,
  }
}

function rpcResolution(event) {
  if (event.type === 'extension_ui_closed') return 'unknown'
  if (event.cancelled === true) return 'dismissed'
  if (typeof event.confirmed === 'boolean') return event.confirmed ? 'approved' : 'denied'
  if (typeof event.value === 'string') return 'answered'
}

// pi collapses nested dialogs into one visible prompt. A host can instead
// supply the complete list of individual requests and their stable IDs.
export class Prompts {
  #requests = new Map()
  #generation = randomUUID()
  #number = 0
  #dialog
  #canObserveDialogs
  #coverage = 'partial'

  constructor(mode, hasUI) {
    this.#canObserveDialogs = Boolean(hasUI) && (mode === 'tui' || mode === 'rpc')
  }

  get hasHostList() {
    return this.#coverage === 'host'
  }

  get firstPending() {
    const [first] = this.#requests.values()
    return first
  }

  get blockers() {
    // Omitting a partial list preserves blockers seen by another source.
    if (this.#coverage !== 'partial') return [...this.#requests.values()]
  }

  clear() {
    this.#dialog = undefined
    this.#requests.clear()
  }

  replace(requests) {
    if (!Array.isArray(requests)) return false
    const pending = requests.map(rpcRequest)
    if (pending.some(item => !item)) return false
    this.clear()
    this.#coverage = 'host'
    for (const item of pending) this.#requests.set(item.blocker_id, item)
    return true
  }

  open(event) {
    let blocker
    if (event.type === 'ui_prompt_start') {
      if (!this.#canObserveDialogs || this.hasHostList || this.#dialog) return
      const kind = dialogKind(event.kind)
      this.#coverage = kind && !this.#requests.size ? 'dialog' : 'partial'
      if (!kind) return
      this.#number++
      this.#dialog = this.#generation + '-q' + this.#number
      blocker = { blocker_id: this.#dialog, kind }
    } else if (event.type === 'human_prompt' && text(event.id) && HUMAN_KINDS.has(event.kind)) {
      blocker = { blocker_id: scopedId('host:', event.id), kind: event.kind }
    } else if (event.type === 'extension_ui_request' && event.human === true) {
      blocker = rpcRequest(event)
    }
    if (!blocker) return
    if (event.type !== 'ui_prompt_start' && !this.hasHostList) this.#coverage = 'partial'
    if (this.#requests.has(blocker.blocker_id)) return
    this.#requests.set(blocker.blocker_id, blocker)
    return blocker
  }

  close(event) {
    let blocker_id
    let resolution
    if (event.type === 'ui_prompt_end') {
      blocker_id = this.#dialog
      this.#dialog = undefined
      resolution = 'unknown'
    } else if (event.type === 'human_prompt_end' && text(event.id)) {
      blocker_id = scopedId('host:', event.id)
      resolution = KNOWN_RESOLUTIONS.has(event.resolution) ? event.resolution : 'unknown'
    } else if ((event.type === 'extension_ui_closed' || event.type === 'extension_ui_response') && text(event.id)) {
      blocker_id = scopedId('rpc:', event.id)
      resolution = rpcResolution(event)
    }
    if (!resolution || !this.#requests.delete(blocker_id)) return
    return { blocker_id, resolution }
  }
}
