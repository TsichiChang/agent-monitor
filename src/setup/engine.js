import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HARNESSES, findHarnessConfig, getHarnessConfig } from './harnesses/index.js'
import {
  atomicWriteFile,
  backupFile,
  resolveBackupDir,
  safeDeleteFile,
} from './fs.js'

const DEFAULT_REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// Uniform allowlist serializer so sensitive profile files flagged with
// redactContent are always redacted across both JSON.stringify and setup-rpc.
export function serializePlannedFile(file) {
  const redactContent = file.redactContent === true || Boolean(findHarnessConfig(file.harness)?.redactContent)
  const out = {
    harness: file.harness,
    role: file.role,
    path: file.path,
    exists: Boolean(file.exists),
    action: file.action,
    status: file.status,
  }
  if (file.summary !== undefined) out.summary = file.summary
  if (!redactContent && typeof file.content === 'string') out.content = file.content
  if (file.reason !== undefined) out.reason = file.reason
  if (file.manualGuidance !== undefined) out.manualGuidance = file.manualGuidance
  return out
}

export class PlannedFile {
  constructor(fields) {
    Object.assign(this, fields)
  }

  toJSON() {
    return serializePlannedFile(this)
  }
}

export function resolveContext(options = {}) {
  const env = options.env ?? process.env
  const homeDir = resolve(options.homeDir ?? env.HOME ?? homedir())
  const pathEnv = options.pathEnv ?? env.PATH ?? ''
  const repoDir = resolve(options.repoDir ?? DEFAULT_REPO_DIR)
  const nodePath = resolve(options.nodePath ?? process.execPath)
  const bunPath = options.bunPath === undefined ? undefined : (options.bunPath ? resolve(options.bunPath) : null)
  const now = options.now ?? (() => new Date())
  const platform = options.platform ?? process.platform

  return { env, homeDir, pathEnv, repoDir, nodePath, bunPath, now, platform }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function findExecutable(name, pathEnv = process.env.PATH ?? '') {
  if (!name || typeof pathEnv !== 'string') return null
  for (const entry of pathEnv.split(delimiter)) {
    if (!entry) continue
    const candidate = resolve(entry, name)
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

async function checkRepoDependencies(context) {
  const { repoDir } = context
  const nodeModulesPath = join(repoDir, 'node_modules')
  const validatorsPath = join(repoDir, 'src', 'validators.cjs')

  const [hasNodeModules, hasValidators] = await Promise.all([
    isDirectory(nodeModulesPath),
    isFile(validatorsPath),
  ])

  let status
  if (!hasNodeModules) status = 'missing_dependencies'
  else if (!hasValidators) status = 'missing_validators'
  else status = 'ready'

  return {
    status,
    repoDir,
    hasNodeModules,
    hasValidators,
    nodeModulesPath,
    validatorsPath,
  }
}

async function resolveRuntimeSpec(context, { runtime = 'node', sync = false } = {}) {
  if (runtime !== 'node' && runtime !== 'bun') {
    throw new Error(`Unsupported hook runtime "${runtime}". Expected "node" or "bun"`)
  }

  let bunPath = context.bunPath
  if (runtime === 'bun' && bunPath === undefined) {
    bunPath = await findExecutable('bun', context.pathEnv)
  }
  if (runtime === 'bun' && !bunPath) {
    throw new Error('Bun executable not found in PATH; install bun or omit --hook-runtime bun')
  }

  return {
    repoDir: context.repoDir,
    nodePath: context.nodePath,
    bunPath,
    runtime,
    sync,
  }
}

async function detectHarness(harnessId, context) {
  const config = getHarnessConfig(harnessId)
  const { configDirs, targetFiles } = config.resolvePaths(context)
  const { usesCLI } = config
  const [executablePath, dirStates] = await Promise.all([
    usesCLI ? findExecutable(config.id, context.pathEnv) : null,
    Promise.all(configDirs.map(async path => ({ path, exists: await isDirectory(path) }))),
  ])

  const existingConfigDirs = dirStates.filter(dir => dir.exists).map(dir => dir.path)
  return {
    harness: config.id,
    executablePath,
    configDirs: dirStates,
    existingConfigDirs,
    hasConfigDir: existingConfigDirs.length > 0,
    usesCLI,
    defaultSelected: usesCLI ? Boolean(executablePath) : existingConfigDirs.length > 0,
    targetFiles,
  }
}

function toIssue(file) {
  const issue = { role: file.role, path: file.path, reason: file.reason }
  if (file.manualGuidance !== undefined) issue.manualGuidance = file.manualGuidance
  return issue
}

function stripInternalFileFields(file) {
  const { data: _data, ...publicFields } = file
  return publicFields
}

async function inspectHarnessInternal(harnessId, context, runtimeSpec, targetFilesOverride) {
  const config = getHarnessConfig(harnessId)
  const targetFiles = targetFilesOverride ?? config.resolvePaths(context).targetFiles
  const { status, files } = await config.inspect(targetFiles, context, runtimeSpec)

  return {
    harness: config.id,
    status,
    hasManagedConfig: files.some(file => file.hasManagedConfig),
    files,
    conflicts: files.filter(file => file.status === 'conflict').map(toIssue),
    invalidFiles: files.filter(file => file.status === 'invalid_config').map(toIssue),
    manualGuidance: files.filter(file => file.manualGuidance).map(file => file.manualGuidance),
  }
}

export async function inspectAll(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const runtime = options.runtime ?? 'node'
  const sync = options.sync ?? false

  const [repo, detectedBun, detectedHarnesses] = await Promise.all([
    checkRepoDependencies(context),
    context.bunPath !== undefined ? Promise.resolve(context.bunPath) : findExecutable('bun', context.pathEnv),
    Promise.all(harnessList.map(harness => detectHarness(harness, context))),
  ])

  const runtimeSpec = await resolveRuntimeSpec(
    { ...context, bunPath: detectedBun },
    { runtime, sync },
  )

  const harnesses = await Promise.all(
    detectedHarnesses.map(async detected => {
      const inspected = await inspectHarnessInternal(
        detected.harness,
        context,
        runtimeSpec,
        detected.targetFiles,
      )
      return {
        ...detected,
        status: inspected.status,
        hasManagedConfig: inspected.hasManagedConfig,
        files: inspected.files.map(stripInternalFileFields),
        conflicts: inspected.conflicts,
        invalidFiles: inspected.invalidFiles,
        manualGuidance: inspected.manualGuidance,
      }
    }),
  )

  return {
    repo,
    nodePath: context.nodePath,
    bunPath: detectedBun,
    runtime,
    sync,
    harnesses,
  }
}

function wrapPlannedFile(config, file) {
  return new PlannedFile({
    harness: config.id,
    ...file,
    ...(config.redactContent ? { redactContent: true } : {}),
  })
}

function planHarness(operation, inspected, context, runtimeSpec) {
  const config = getHarnessConfig(inspected.harness)
  const manualGuidance = operation === 'setup' ? inspected.manualGuidance : []

  // Corrupt or unreadable target files block any write for this harness,
  // unless the harness explicitly supports partial uninstall of healthy independent managed files.
  if (inspected.status === 'invalid_config' && !(operation === 'uninstall' && config.allowPartialInvalidUninstall)) {
    const invalidReason = inspected.invalidFiles.map(f => f.reason).join('; ')
    return {
      harness: config.id,
      currentStatus: inspected.status,
      status: 'invalid_config',
      conflicts: inspected.conflicts,
      invalidFiles: inspected.invalidFiles,
      manualGuidance,
      files: inspected.files.map(file => wrapPlannedFile(config, {
        role: file.role,
        path: file.path,
        exists: file.exists,
        action: 'skip',
        status: 'invalid_config',
        reason: file.status === 'invalid_config'
          ? file.reason
          : `Skipped because ${config.id} has invalid config: ${invalidReason}`,
      })),
    }
  }

  const planned = operation === 'setup'
    ? config.planSetup(inspected, context, runtimeSpec)
    : config.planUninstall(inspected, context)

  return {
    harness: config.id,
    currentStatus: inspected.status,
    status: planned.status,
    conflicts: inspected.conflicts,
    invalidFiles: inspected.invalidFiles,
    manualGuidance,
    files: planned.files.map(file => wrapPlannedFile(config, file)),
  }
}

function summarizePlan(operation, meta, harnessPlans) {
  const files = harnessPlans.flatMap(h => h.files)
  const hasChanges = files.some(f => f.action === 'create' || f.action === 'update' || f.action === 'delete')
  const needsBackup = files.some(f => (f.action === 'update' || f.action === 'delete') && f.exists && !f.skipBackup)
  const hasConflicts = files.some(f => f.status === 'conflict')
  const hasErrors = files.some(f => f.status === 'invalid_config')

  return {
    operation,
    ...meta,
    harnesses: harnessPlans,
    files,
    hasChanges,
    needsBackup,
    hasConflicts,
    hasErrors,
  }
}

export async function planSetup(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const runtime = options.runtime ?? 'node'
  const sync = options.sync ?? false
  const runtimeSpec = await resolveRuntimeSpec(context, { runtime, sync })
  const backupDir = resolveBackupDir(context)

  const inspectedList = await Promise.all(
    harnessList.map(harness => inspectHarnessInternal(harness, context, runtimeSpec)),
  )
  const harnessPlans = inspectedList.map(inspected => planHarness('setup', inspected, context, runtimeSpec))

  return summarizePlan('setup', {
    homeDir: context.homeDir,
    repoDir: context.repoDir,
    runtime,
    sync,
    backupDir,
  }, harnessPlans)
}

export async function planUninstall(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const runtimeSpec = await resolveRuntimeSpec(context, { runtime: 'node', sync: false })
  const backupDir = resolveBackupDir(context)

  const inspectedList = await Promise.all(
    harnessList.map(harness => inspectHarnessInternal(harness, context, runtimeSpec)),
  )
  const harnessPlans = inspectedList.map(inspected => planHarness('uninstall', inspected, context, runtimeSpec))

  return summarizePlan('uninstall', {
    homeDir: context.homeDir,
    repoDir: context.repoDir,
    backupDir,
  }, harnessPlans)
}

export async function applyPlan(plan, options = {}) {
  const dryRun = options.dryRun === true
  const homeDir = options.homeDir ?? plan.homeDir
  const backupDir = options.now ? resolveBackupDir({ homeDir, now: options.now }) : plan.backupDir

  const created = []
  const updated = []
  const deleted = []
  const skipped = []
  const noop = []
  const backups = []

  if (!dryRun) {
    for (const file of plan.files) {
      if (file.action === 'skip' || file.action === 'noop') continue
      const config = getHarnessConfig(file.harness)
      if (config.verify) await config.verify(file)
    }
  }

  for (const file of plan.files) {
    if (file.action === 'skip') {
      skipped.push(file)
      continue
    }
    if (file.action === 'noop') {
      noop.push(file)
      continue
    }

    if (dryRun) {
      if (file.action === 'create') created.push(file)
      else if (file.action === 'update') updated.push(file)
      else if (file.action === 'delete') deleted.push(file)
      continue
    }

    const config = getHarnessConfig(file.harness)
    if (config.verify) await config.verify(file)

    if ((file.action === 'update' || file.action === 'delete') && file.exists && !file.skipBackup) {
      const backupPath = await backupFile(file.path, { backupDir, homeDir })
      backups.push({ sourcePath: file.path, backupPath })
    }

    if (file.action === 'create' || file.action === 'update') {
      const content = config.materializeContent ? await config.materializeContent(file) : file.content
      await atomicWriteFile(file.path, content, { mode: file.mode, dirMode: file.dirMode })
      if (file.action === 'create') created.push(file)
      else updated.push(file)
    } else if (file.action === 'delete') {
      await safeDeleteFile(file.path)
      deleted.push(file)
    }
  }

  if (!dryRun && deleted.length > 0) {
    const deletedByHarness = new Map()
    for (const file of deleted) {
      let list = deletedByHarness.get(file.harness)
      if (!list) {
        list = []
        deletedByHarness.set(file.harness, list)
      }
      list.push(file)
    }
    for (const [harnessId, harnessDeleted] of deletedByHarness) {
      const config = getHarnessConfig(harnessId)
      if (config.afterDelete) await config.afterDelete(harnessDeleted)
    }
  }

  return {
    operation: plan.operation,
    dryRun,
    backupDir: !dryRun && backups.length > 0 ? backupDir : (dryRun && plan.needsBackup ? backupDir : null),
    backups,
    created,
    updated,
    deleted,
    skipped,
    noop,
    harnesses: plan.harnesses,
  }
}
