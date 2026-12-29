import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const PS_ENV = { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }

function isValidPid(pid, min = 1) {
  return Number.isSafeInteger(pid) && pid >= min && pid <= 0x7fffffff
}

function parseStartTimeOutput(rawOutput) {
  const output = rawOutput.trim()
  if (!output) return undefined
  const status = output.split(/\s+/).at(-1)
  if (!status) return undefined
  if (status.startsWith('Z')) return null
  const time = Date.parse(output.slice(0, -status.length).trim() + ' UTC')
  return Number.isFinite(time) ? time : undefined
}

function killZeroFallback(pid) {
  // An unavailable ps or a permission failure is inconclusive.
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return null
  }
  return undefined
}

// POSIX ps reports local time to the second. Read the requested PID only.
function startTime(pid) {
  if (!isValidPid(pid, 1)) return undefined
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,stat='], {
      env: PS_ENV,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
    })
    return parseStartTimeOutput(output)
  } catch {
    return killZeroFallback(pid)
  }
}

async function startTimeAsync(pid) {
  if (!isValidPid(pid, 1)) return undefined
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart=,stat='], {
      env: PS_ENV,
      encoding: 'utf8',
      timeout: 500,
      maxBuffer: 64 * 1024,
    })
    return parseStartTimeOutput(stdout)
  } catch {
    return killZeroFallback(pid)
  }
}

export function fingerprint(pid, shared = false) {
  const time = startTime(pid)
  if (time != null) return { pid, started_at: new Date(time).toISOString(), shared }
}

export async function fingerprintAsync(pid, shared = false) {
  const time = await startTimeAsync(pid)
  if (time != null) return { pid, started_at: new Date(time).toISOString(), shared }
}

const TRANSIENT_HOOK_SHELL_RE = /^(?:\/usr\/bin\/env\s+(?:-\S+\s+)*)?(?:\/(?:[\w.-]+\/)*)?(?:sh|zsh|bash|dash|fish|ksh|tcsh|csh)\s+(?:(?:--login|--interactive|-l|-i)\s+)*-[a-zA-Z]*c[a-zA-Z]*\b/
const CALLER_PS_RE = /^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+([\s\S]+)$/

function parseCallerPsOutput(rawOutput, ppid, shared) {
  const info = rawOutput.trim()
  const match = CALLER_PS_RE.exec(info)
  if (!match) return { targetPid: ppid }
  const grandParent = Number.parseInt(match[1], 10)
  if (grandParent > 1 && TRANSIENT_HOOK_SHELL_RE.test(match[4])) {
    return { targetPid: grandParent }
  }
  if (match[2].startsWith('Z')) return { resolved: undefined, done: true }
  const time = Date.parse(match[3] + ' UTC')
  if (Number.isFinite(time)) {
    return { resolved: { pid: ppid, started_at: new Date(time).toISOString(), shared }, done: true }
  }
  return { targetPid: ppid }
}

export function callerFingerprint(ppid = process.ppid, shared = true) {
  if (!isValidPid(ppid, 2)) return undefined
  let targetPid = ppid
  try {
    const info = execFileSync('ps', ['-p', String(ppid), '-o', 'ppid=,stat=,lstart=,args='], {
      env: PS_ENV,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 400,
    })
    const parsed = parseCallerPsOutput(info, ppid, shared)
    if (parsed.done) return parsed.resolved
    targetPid = parsed.targetPid
  } catch {
    // Fall back to direct ppid if command args inspection is unavailable.
  }
  return fingerprint(targetPid, shared)
}

export async function callerFingerprintAsync(ppid = process.ppid, shared = true) {
  if (!isValidPid(ppid, 2)) return undefined
  let targetPid = ppid
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(ppid), '-o', 'ppid=,stat=,lstart=,args='], {
      env: PS_ENV,
      encoding: 'utf8',
      timeout: 400,
      maxBuffer: 64 * 1024,
    })
    const parsed = parseCallerPsOutput(stdout, ppid, shared)
    if (parsed.done) return parsed.resolved
    targetPid = parsed.targetPid
  } catch {
    // Fall back to direct ppid if command args inspection is unavailable.
  }
  return fingerprintAsync(targetPid, shared)
}

export function probeProcess({ pid, started_at }) {
  const time = startTime(pid)
  if (time === undefined) return undefined
  return time !== null && time === Math.floor(Date.parse(started_at) / 1000) * 1000
}

export async function probeProcessAsync({ pid, started_at }) {
  const time = await startTimeAsync(pid)
  if (time === undefined) return undefined
  return time !== null && time === Math.floor(Date.parse(started_at) / 1000) * 1000
}
