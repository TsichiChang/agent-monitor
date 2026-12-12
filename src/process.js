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

export function probeProcess({ pid, started_at }) {
  const time = startTime(pid)
  if (time === undefined) return undefined
  return time !== null && time === Math.floor(Date.parse(started_at) / 1000) * 1000
}
