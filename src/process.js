import { execFileSync } from 'node:child_process'

// POSIX ps reports local time to the second. Read the requested PID only.
function startTime(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return undefined
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,stat='], {
      env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
    }).trim()
    const status = output.split(/\s+/).at(-1)
    if (status.startsWith('Z')) return null
    const time = Date.parse(output.slice(0, -status.length).trim() + ' UTC')
    return Number.isFinite(time) ? time : undefined
  } catch {
    // An unavailable ps or a permission failure is inconclusive.
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return null
    }
  }
}

export function fingerprint(pid, shared = false) {
  const time = startTime(pid)
  if (time != null) return { pid, started_at: new Date(time).toISOString(), shared }
}

const TRANSIENT_HOOK_SHELL_RE = /^(?:\/usr\/bin\/env\s+(?:-\S+\s+)*)?(?:\/(?:[\w.-]+\/)*)?(?:sh|zsh|bash|dash|fish|ksh|tcsh|csh)\s+(?:(?:--login|--interactive|-l|-i)\s+)*-[a-zA-Z]*c[a-zA-Z]*\b/
const CALLER_PS_RE = /^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+([\s\S]+)$/

export function callerFingerprint(ppid = process.ppid, shared = true) {
  if (!Number.isSafeInteger(ppid) || ppid <= 1 || ppid > 0x7fffffff) return undefined
  let targetPid = ppid
  try {
    const info = execFileSync('ps', ['-p', String(ppid), '-o', 'ppid=,stat=,lstart=,args='], {
      env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 400,
    }).trim()
    const match = CALLER_PS_RE.exec(info)
    if (match) {
      const grandParent = Number.parseInt(match[1], 10)
      if (grandParent > 1 && TRANSIENT_HOOK_SHELL_RE.test(match[4])) {
        targetPid = grandParent
      } else {
        if (match[2].startsWith('Z')) return undefined
        const time = Date.parse(match[3] + ' UTC')
        if (Number.isFinite(time)) {
          return { pid: ppid, started_at: new Date(time).toISOString(), shared }
        }
      }
    }
  } catch {
    // Fall back to direct ppid if command args inspection is unavailable.
  }
  return fingerprint(targetPid, shared)
}

export function probeProcess({ pid, started_at }) {
  const time = startTime(pid)
  if (time === undefined) return undefined
  return time !== null && time === Math.floor(Date.parse(started_at) / 1000) * 1000
}
