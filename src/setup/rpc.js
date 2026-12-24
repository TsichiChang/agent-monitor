import { applyPlan, inspectAll, planSetup, planUninstall, serializePlannedFile } from './engine.js'
import { HARNESS_ORDER } from './harnesses/index.js'

export function buildSetupRpcOptions(request = {}) {
  const homeDir = request.homeDir || undefined
  const pathEnv = request.pathEnv ?? process.env.PATH ?? ''
  const repoDir = request.repoDir || undefined
  const nodePath = request.nodePath || process.execPath
  const bunPath = request.bunPath === undefined ? undefined : request.bunPath
  const harnesses = Array.isArray(request.harnesses) && request.harnesses.length > 0
    ? request.harnesses
    : [...HARNESS_ORDER]
  const runtime = request.runtime || 'node'
  const sync = Boolean(request.sync)

  const env = request.isolateEnv
    ? {
      HOME: homeDir ?? process.env.HOME ?? '',
      PATH: pathEnv,
    }
    : {
      ...process.env,
      ...(homeDir ? { HOME: homeDir } : {}),
      PATH: pathEnv,
    }

  return {
    env,
    homeDir,
    pathEnv,
    repoDir,
    nodePath,
    bunPath,
    harnesses,
    runtime,
    sync,
  }
}

function serializeIssue(issue) {
  const out = { path: issue.path }
  if (issue.role !== undefined) out.role = issue.role
  if (issue.reason !== undefined) out.reason = issue.reason
  if (issue.manualGuidance !== undefined) out.manualGuidance = issue.manualGuidance
  return out
}

export function serializeSetupInspection(report) {
  return {
    repo: {
      status: report.repo.status,
      repoDir: report.repo.repoDir,
      hasNodeModules: Boolean(report.repo.hasNodeModules),
      hasValidators: Boolean(report.repo.hasValidators),
    },
    nodePath: report.nodePath,
    bunPath: report.bunPath ?? null,
    runtime: report.runtime,
    sync: Boolean(report.sync),
    harnesses: (report.harnesses ?? []).map(item => ({
      harness: item.harness,
      executablePath: item.executablePath ?? null,
      usesCLI: item.usesCLI,
      configDirs: (item.configDirs ?? []).map(dir => ({
        path: dir.path,
        exists: Boolean(dir.exists),
      })),
      hasConfigDir: Boolean(item.hasConfigDir),
      defaultSelected: Boolean(item.defaultSelected),
      status: item.status,
      hasManagedConfig: Boolean(item.hasManagedConfig),
      files: (item.files ?? []).map(file => {
        const out = {
          role: file.role,
          path: file.path,
          exists: Boolean(file.exists),
          status: file.status,
          hasManagedConfig: Boolean(file.hasManagedConfig),
        }
        if (file.reason !== undefined) out.reason = file.reason
        if (file.manualGuidance !== undefined) out.manualGuidance = file.manualGuidance
        return out
      }),
      conflicts: (item.conflicts ?? []).map(serializeIssue),
      invalidFiles: (item.invalidFiles ?? []).map(serializeIssue),
      manualGuidance: [...(item.manualGuidance ?? [])],
    })),
  }
}

export function serializeSetupPlan(plan) {
  const out = {
    operation: plan.operation,
    homeDir: plan.homeDir,
    repoDir: plan.repoDir,
    backupDir: plan.backupDir,
    harnesses: (plan.harnesses ?? []).map(item => ({
      harness: item.harness,
      currentStatus: item.currentStatus,
      status: item.status,
      conflicts: (item.conflicts ?? []).map(serializeIssue),
      invalidFiles: (item.invalidFiles ?? []).map(serializeIssue),
      manualGuidance: [...(item.manualGuidance ?? [])],
      files: (item.files ?? []).map(serializePlannedFile),
    })),
    files: (plan.files ?? []).map(serializePlannedFile),
    hasChanges: Boolean(plan.hasChanges),
    needsBackup: Boolean(plan.needsBackup),
    hasConflicts: Boolean(plan.hasConflicts),
    hasErrors: Boolean(plan.hasErrors),
  }
  if (plan.runtime !== undefined) out.runtime = plan.runtime
  if (plan.sync !== undefined) out.sync = Boolean(plan.sync)
  return out
}

export function serializeSetupApplied(applied) {
  return {
    operation: applied.operation,
    dryRun: Boolean(applied.dryRun),
    backupDir: applied.backupDir ?? null,
    backups: (applied.backups ?? []).map(record => ({
      sourcePath: record.sourcePath,
      backupPath: record.backupPath,
    })),
    created: (applied.created ?? []).map(serializePlannedFile),
    updated: (applied.updated ?? []).map(serializePlannedFile),
    deleted: (applied.deleted ?? []).map(serializePlannedFile),
    skipped: (applied.skipped ?? []).map(serializePlannedFile),
    noop: (applied.noop ?? []).map(serializePlannedFile),
  }
}

export async function executeSetupRpc(request = {}) {
  const options = buildSetupRpcOptions(request)
  switch (request.action) {
    case 'inspect':
      return serializeSetupInspection(await inspectAll(options))
    case 'plan-setup':
    case 'planSetup':
      return serializeSetupPlan(await planSetup(options))
    case 'apply-setup':
    case 'applySetup': {
      const plan = await planSetup(options)
      const applied = await applyPlan(plan, { dryRun: false, homeDir: options.homeDir })
      const inspection = await inspectAll(options)
      return {
        plan: serializeSetupPlan(plan),
        applied: serializeSetupApplied(applied),
        inspection: serializeSetupInspection(inspection),
      }
    }
    case 'plan-uninstall':
    case 'planUninstall':
      return serializeSetupPlan(await planUninstall(options))
    case 'apply-uninstall':
    case 'applyUninstall': {
      const plan = await planUninstall(options)
      const applied = await applyPlan(plan, { dryRun: false, homeDir: options.homeDir })
      const inspection = await inspectAll(options)
      return {
        plan: serializeSetupPlan(plan),
        applied: serializeSetupApplied(applied),
        inspection: serializeSetupInspection(inspection),
      }
    }
    default:
      throw new Error(`Unsupported setup-rpc action "${request.action}"`)
  }
}
