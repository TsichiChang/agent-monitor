import { registerOpenClawPlugin } from '../openclaw.js'

export function register(api, options) {
  registerOpenClawPlugin(api, options)
}

export default {
  id: 'agent-monitor',
  name: 'Agent Monitor',
  register,
}
