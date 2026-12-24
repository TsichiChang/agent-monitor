#!/usr/bin/env node

import { isMonitorDisabled } from '../src/adapters/shared.js'

const usage = [
  'agent-monitor setup [options]               一键探测并接入本机 Harness',
  'agent-monitor uninstall [options]           精准卸载受管配置并保留自定义项',
  'agent-monitor status [--harness <list>]     查看依赖与各端接入状态',
  'agent-monitor serve                         持续输出规范状态快照（NDJSON）',
  'agent-monitor hook claude|codex|agy [--sync] 从标准输入读取一次 Hook',
  'agent-monitor statusline agy                旁路读取一份状态栏输入',
  'agent-monitor scan claude|codex|agy         读取当前活跃实例',
  'agent-monitor watch claude|codex|agy        定期核对活跃实例',
  'agent-monitor mirror codex|agy              读取宿主转发的 JSON-RPC（NDJSON）',
].join('\n')

const [command, harness, mode, ...extra] = process.argv.slice(2)
const supported = ['claude', 'codex', 'agy']
const commands = {
  serve: [undefined], hook: supported, statusline: ['agy'],
  scan: supported, watch: supported, mirror: ['codex', 'agy'],
}

const MAX_STDIN_BYTES = 4 * 1024 * 1024

function isValidInvocation() {
  if (extra.length) return false
  if (mode !== undefined && !(command === 'hook' && mode === '--sync')) return false
  return Object.hasOwn(commands, command) && commands[command].includes(harness)
}

async function readInput(timeoutMs) {
  // Native hooks pipe one ready JSON object. Don't spend the socket budget on stalled stdin.
  const timer = setTimeout(() => process.exit(0), timeoutMs)
  try {
    let raw = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      raw += chunk
      if (raw.length > MAX_STDIN_BYTES) return
    }
    return JSON.parse(raw)
  } finally {
    clearTimeout(timer)
  }
}

const PROCESS_CAPABLE_TYPES = new Set([
  'state.snapshot',
  'instance.started',
  'instance.ended',
  'turn.started',
  'turn.activity',
  'turn.ended',
  'turn.interrupted',
  'hitl.requested',
  'idle.entered',
  'error.occurred',
])

async function forward() {
  // Allow for process startup and exit outside Node's performance clock.
  try {
    const adapter = await import(`../src/adapters/${harness}.js`)
    const isStatusLine = command === 'statusline'
    const isSync = isStatusLine || mode === '--sync' || adapter.syncHook === true
    const budget = (isSync ? 50 : 200) - 16
    const input = await readInput(Math.min(50, Math.floor(budget / 3)))
    if (!input) return
    if (!isStatusLine && typeof adapter.neutralResult === 'function') {
      const reply = adapter.neutralResult(input)
      if (reply) console.log(JSON.stringify(reply))
    }
    const messages = isStatusLine ? adapter.statusLine(input) : adapter.hook(input)
    if (!messages.length) return
    // Only async hooks can afford ps inspection; sync hooks stay strictly within the 50ms ADR-0004 budget.
    let callerProcess
    if (!isStatusLine && !isSync && process.ppid > 1) {
      const { callerFingerprint } = await import('../src/process.js')
      callerProcess = callerFingerprint(process.ppid, true)
    }
    // Async hooks can finish loading out of order. Anchor them at process start.
    const startedAt = new Date(performance.timeOrigin).toISOString()
    for (const message of messages) {
      message.occurred_at ??= startedAt
      if (callerProcess && message.payload && PROCESS_CAPABLE_TYPES.has(message.type) && !message.payload.process) {
        message.payload.process = callerProcess
        if (Array.isArray(message.payload.blind_spots)) {
          message.payload.blind_spots = message.payload.blind_spots.filter(spot => spot !== 'process_liveness')
        }
      }
    }
    const { sendOnce } = await import('../src/transport.js')
    const source = {
      harness,
      adapter_id: `${harness}-${command}`,
      source_kind: isStatusLine ? 'poller' : 'hook',
    }
    const timeoutMs = Math.ceil(budget - performance.now())
    if (timeoutMs > 0) await sendOnce(source, messages, { timeoutMs })
  } catch {
    // Hook failures must stay invisible to the harness.
  }
}

async function main() {
  if (!command || command === '--help' || command === '-h') return console.log(usage)
  if (command === 'setup' || command === 'uninstall' || command === 'status') {
    const { runSetup, runStatus, runUninstall } = await import('../src/setup/index.js')
    if (command === 'status') return runStatus(process.argv.slice(3))
    const result = command === 'setup'
      ? await runSetup(process.argv.slice(3))
      : await runUninstall(process.argv.slice(3))
    if (result?.hasBlockingErrors) process.exitCode = 1
    return
  }
  if (!isValidInvocation()) throw new Error(usage)
  if (command === 'serve') {
    const { serve } = await import('../src/serve.js')
    return serve()
  }
  if (isMonitorDisabled()) return
  if (command === 'hook' || command === 'statusline') return forward()
  const { observe } = await import('../src/observe.js')
  return observe(command, harness)
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
