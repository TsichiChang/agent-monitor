import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// The scanner and its reconciliation scope must refer to the same directory.
export function profileDirectory(harness, { homeDir = homedir(), env = process.env } = {}) {
  if (harness === 'codex') return resolve(env.CODEX_HOME || join(homeDir, '.codex'))
  if (harness === 'claude') return resolve(env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude'))
  return resolve(homeDir)
}
