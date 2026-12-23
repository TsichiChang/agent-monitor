import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { profileDirectory } from '../adapters/profile.js'
import { HARNESSES, harnessDefinition } from './constants.js'

const DEFAULT_REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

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

export async function checkRepoDependencies(options = {}) {
  const { repoDir } = resolveContext(options)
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

export function harnessPaths(harness, options = {}) {
  const { homeDir, env } = resolveContext(options)
  const profile = harnessDefinition(harness)?.dshProfile
  if (profile) {
    const root = env.DSH_HOME?.trim() ? env.DSH_HOME : join(homeDir, '.dsh')
    const expanded = root === '~' || root.startsWith('~/') ? join(homeDir, root.slice(1)) : root
    const configDir = resolve(expanded, 'profiles', profile)
    return {
      configDirs: [configDir],
      targetFiles: [{ role: profile, path: join(configDir, 'cordis.patch.yml') }],
    }
  }
  switch (harness) {
    case 'claude': {
      const configDir = profileDirectory('claude', { homeDir, env })
      return {
        configDirs: [configDir],
        targetFiles: [{ role: 'settings', path: join(configDir, 'settings.json') }],
      }
    }
    case 'codex': {
      const configDir = profileDirectory('codex', { homeDir, env })
      return {
        configDirs: [configDir],
        targetFiles: [{ role: 'hooks', path: join(configDir, 'hooks.json') }],
      }
    }
    case 'agy': {
      const hooksDir = join(homeDir, '.gemini', 'config')
      const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
      return {
        configDirs: [hooksDir, cliDir],
        targetFiles: [
          { role: 'hooks', path: join(hooksDir, 'hooks.json') },
          { role: 'statusline', path: join(cliDir, 'settings.json') },
        ],
      }
    }
    case 'pi': {
      const configDir = join(homeDir, '.pi', 'agent')
      return {
        configDirs: [configDir],
        targetFiles: [{ role: 'extension', path: join(configDir, 'extensions', 'agent-monitor.js') }],
      }
    }
    default:
      throw new Error(`Unsupported harness "${harness}". Supported harnesses: ${HARNESSES.join(', ')}`)
  }
}

export async function detectHarness(harness, options = {}) {
  const context = resolveContext(options)
  const { configDirs, targetFiles } = harnessPaths(harness, context)
  const usesCLI = harnessDefinition(harness)?.usesCLI !== false
  const [executablePath, dirStates] = await Promise.all([
    usesCLI ? findExecutable(harness, context.pathEnv) : null,
    Promise.all(configDirs.map(async path => ({ path, exists: await isDirectory(path) }))),
  ])

  const existingConfigDirs = dirStates.filter(dir => dir.exists).map(dir => dir.path)
  return {
    harness,
    executablePath,
    configDirs: dirStates,
    existingConfigDirs,
    hasConfigDir: existingConfigDirs.length > 0,
    usesCLI,
    defaultSelected: usesCLI ? Boolean(executablePath) : existingConfigDirs.length > 0,
    targetFiles,
  }
}

export async function detectEnvironment(options = {}) {
  const context = resolveContext(options)
  const harnessList = options.harnesses ?? HARNESSES
  const [repo, detectedBun, harnesses] = await Promise.all([
    checkRepoDependencies(context),
    context.bunPath !== undefined ? Promise.resolve(context.bunPath) : findExecutable('bun', context.pathEnv),
    Promise.all(harnessList.map(harness => detectHarness(harness, context))),
  ])

  return {
    repo,
    nodePath: context.nodePath,
    bunPath: detectedBun,
    harnesses,
  }
}
