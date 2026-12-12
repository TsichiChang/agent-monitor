import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// The scanner and its reconciliation scope must refer to the same directory.
export function profileDirectory(harness) {
  if (harness === 'codex') return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  if (harness === 'claude') return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
  return resolve(homedir())
}
