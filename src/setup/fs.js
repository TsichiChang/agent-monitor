import { randomBytes } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function expandHome(rawPath, homeDir) {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2))
  return rawPath
}

export async function lstatSafe(targetPath) {
  try {
    return { exists: true, info: await lstat(targetPath) }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    return { exists: true, error: error.message }
  }
}

export async function checkNoSymlinkDir(dirPath) {
  const checked = await lstatSafe(dirPath)
  if (!checked.exists) return { exists: false, ok: true }
  if (checked.error) return { exists: true, ok: false, kind: 'error', error: checked.error }
  if (checked.info.isSymbolicLink()) return { exists: true, ok: false, kind: 'symlink' }
  if (!checked.info.isDirectory()) return { exists: true, ok: false, kind: 'not_dir' }
  return { exists: true, ok: true }
}

export async function readNoSymlinkFile(filePath) {
  const checked = await lstatSafe(filePath)
  if (!checked.exists) return { exists: false }
  if (checked.error) return { exists: true, ok: false, kind: 'error', error: checked.error }
  if (checked.info.isSymbolicLink()) return { exists: true, ok: false, kind: 'symlink' }
  if (!checked.info.isFile()) return { exists: true, ok: false, kind: 'non_file' }
  try {
    const content = await readFile(filePath, 'utf8')
    return { exists: true, ok: true, content, mode: checked.info.mode & 0o777 }
  } catch (error) {
    return { exists: true, ok: false, kind: 'error', error: error.message }
  }
}

export function serializeJson(data) {
  return `${JSON.stringify(data, null, 2)}\n`
}

export function formatBackupTimestamp(date) {
  const instant = date instanceof Date ? date : new Date(date)
  return instant.toISOString().replaceAll(':', '-').replaceAll('.', '-')
}

export function resolveBackupDir({ homeDir, now }) {
  const timestamp = formatBackupTimestamp(typeof now === 'function' ? now() : now)
  return join(resolve(homeDir), '.agent-monitor', 'backups', timestamp)
}

export function backupRelativePath(filePath, homeDir) {
  const absFile = resolve(filePath)
  const absHome = resolve(homeDir)
  const rel = relative(absHome, absFile)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel
  }
  const stripped = absFile.replace(/^\/+/, '')
  return join('external', stripped)
}

async function ensurePrivateDirTree(rootDir, targetDir) {
  const absRoot = resolve(rootDir)
  const absTarget = resolve(targetDir)
  await mkdir(absTarget, { recursive: true, mode: 0o700 })

  const rel = relative(absRoot, absTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    await chmod(absTarget, 0o700)
    return
  }

  let current = absRoot
  await chmod(current, 0o700)
  if (!rel) return
  for (const segment of rel.split('/').filter(Boolean)) {
    current = join(current, segment)
    await chmod(current, 0o700)
  }
}

export async function backupFile(filePath, { backupDir, homeDir }) {
  const absFile = resolve(filePath)
  const absHome = resolve(homeDir)
  const baseRoot = join(absHome, '.agent-monitor')
  const relPath = backupRelativePath(absFile, absHome)
  const destination = join(resolve(backupDir), relPath)

  await ensurePrivateDirTree(baseRoot, dirname(destination))
  await copyFile(absFile, destination)
  return destination
}

export async function readTextFile(filePath) {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    return { exists: true, ok: false, error: `Failed to stat ${filePath}: ${error.message}` }
  }

  if (!info.isFile()) {
    return { exists: true, ok: false, error: `Expected a regular file at ${filePath}` }
  }

  try {
    const content = await readFile(filePath, 'utf8')
    return { exists: true, ok: true, content, mode: info.mode & 0o777 }
  } catch (error) {
    return { exists: true, ok: false, error: `Failed to read ${filePath}: ${error.message}` }
  }
}

export async function readJsonObjectFile(filePath) {
  const result = await readTextFile(filePath)
  if (!result.exists || !result.ok) return result

  let parsed
  try {
    parsed = JSON.parse(result.content)
  } catch (error) {
    return { exists: true, ok: false, error: `Invalid JSON in ${filePath}: ${error.message}` }
  }

  if (!isPlainObject(parsed)) {
    return { exists: true, ok: false, error: `Expected top-level JSON object in ${filePath}` }
  }

  return {
    exists: true,
    ok: true,
    data: parsed,
    raw: result.content,
    mode: result.mode,
  }
}

export async function atomicWriteFile(filePath, content, options = {}) {
  const absPath = resolve(filePath)
  const dir = dirname(absPath)
  if (options.dirMode !== undefined) {
    await mkdir(dir, { recursive: true, mode: options.dirMode })
    await chmod(dir, options.dirMode)
  } else {
    await mkdir(dir, { recursive: true })
  }

  let targetMode = options.mode
  if (targetMode === undefined) {
    try {
      const existing = await stat(absPath)
      if (existing.isFile()) targetMode = existing.mode & 0o777
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  const tmpPath = join(dir, `.${basename(absPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: targetMode ?? 0o644 })
    if (targetMode !== undefined) {
      await chmod(tmpPath, targetMode)
    }
    await rename(tmpPath, absPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

export async function safeDeleteFile(filePath) {
  await unlink(resolve(filePath))
}

export async function safeRemoveEmptyDir(dirPath) {
  const absDir = resolve(dirPath)
  let info
  try {
    info = await lstat(absDir)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false
  try {
    await rmdir(absDir)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return false
    throw error
  }
}
