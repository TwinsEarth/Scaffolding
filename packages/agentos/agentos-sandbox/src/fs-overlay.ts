import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import type { SandboxSnapshotInfo } from './types.ts'

/**
 * Paths excluded from sandbox snapshots so secrets never persist into snapshots (section 9.3).
 */
export const SECRET_FILE_PATTERN = new RegExp(
  '(?:^|[/\\\\])(?:\\.env(?:\\..+)?|\\.npmrc|\\.netrc|credential' +
    's\\.jsonid_rsa|id_ed25519|[^/\\\\]+\\.(?:pem|key|p12|pfx))$',
  'iu',
)

/**
 * Recursively list relative file paths under a directory (skipping .git and node_modules).
 * @param root - root directory to walk.
 * @returns sorted relative paths with forward slashes.
 */
export function listFilesRecursive(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push(relative(root, full).replaceAll('\\', '/'))
    }
  }
  walk(root)
  out.sort()
  return out
}

function copyFiltered(source: string, dest: string, rootSource: string = source): string[] {
  const redacted: string[] = []
  if (!existsSync(source)) {
    mkdirSync(dest, { recursive: true })
    return redacted
  }
  mkdirSync(dest, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const srcFull = join(source, entry.name)
    const destFull = join(dest, entry.name)
    if (entry.isDirectory()) {
      redacted.push(...copyFiltered(srcFull, destFull, rootSource))
    } else if (entry.isFile()) {
      if (SECRET_FILE_PATTERN.test(entry.name) || SECRET_FILE_PATTERN.test(srcFull)) {
        redacted.push(relative(rootSource, srcFull).replaceAll('\\', '/'))
        continue
      }
      mkdirSync(dirname(destFull), { recursive: true })
      cpSync(srcFull, destFull)
    }
  }
  return redacted
}

/**
 * Copy a workspace directory into a sandbox workspace, excluding secret files and .git/node_modules.
 * @param source - source workspace directory.
 * @param destination - destination sandbox directory.
 * @returns relative paths of redacted secret files that were not copied.
 */
export function copyWorkspaceFiltered(source: string, destination: string): string[] {
  return copyFiltered(source, destination, source)
}

/**
 * Compute a manifest of file SHA-256 digests for a directory.
 * @param dir - directory to hash.
 * @returns mapping of relative forward-slash paths to sha256 hex.
 */
export function directoryDigestMap(dir: string): Record<string, string> {
  const map: Record<string, string> = {}
  for (const rel of listFilesRecursive(dir)) {
    map[rel] = sha256Hex(readFileSync(join(dir, rel)))
  }
  return map
}

/**
 * Write a snapshot directory with non-secret files plus `manifest.json`, and compute manifest digest.
 * @param workspaceDir - sandbox workspace directory.
 * @param snapshotDir - destination snapshot directory.
 * @param meta - snapshot metadata fields to embed in manifest.
 * @returns created snapshot info.
 */
export function writeSnapshot(
  workspaceDir: string,
  snapshotDir: string,
  meta: { snapshotRef: string; label: string; createdAt: string; isolationLabel: SandboxSnapshotInfo['isolationLabel'] },
): SandboxSnapshotInfo {
  if (existsSync(snapshotDir)) {
    rmSync(snapshotDir, { recursive: true, force: true })
  }
  const relRedacted = [...copyWorkspaceFiltered(workspaceDir, join(snapshotDir, 'files'))].sort()
  const digests = directoryDigestMap(join(snapshotDir, 'files'))
  const finalManifest = {
    schemaVersion: 1,
    snapshotRef: meta.snapshotRef,
    label: meta.label,
    createdAt: meta.createdAt,
    isolationLabel: meta.isolationLabel,
    redactedPaths: relRedacted,
    files: digests,
  }
  writeFileSync(join(snapshotDir, 'manifest.json'), `${JSON.stringify(finalManifest, null, 2)}\n`, 'utf8')
  return {
    snapshotRef: meta.snapshotRef,
    label: meta.label,
    createdAt: meta.createdAt,
    isolationLabel: meta.isolationLabel,
    fileCount: Object.keys(digests).length,
    manifestDigest: sha256Hex(canonicalJson(finalManifest)),
    redactedPaths: relRedacted,
  }
}


/**
 * Restore a snapshot directory's `files/` back into a sandbox workspace.
 * @param snapshotDir - snapshot directory containing `files/`.
 * @param targetDir - sandbox workspace directory to restore.
 */
export function restoreSnapshot(snapshotDir: string, targetDir: string): void {
  if (!existsSync(join(snapshotDir, 'files'))) return
  if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  cpSync(join(snapshotDir, 'files'), targetDir, { recursive: true })
}

/**
 * Compute changed and removed files between a snapshot's file tree and a base workspace.
 * @param baseDir - base workspace directory.
 * @param snapshotFilesDir - snapshot `files/` directory.
 * @returns changed relative paths, new relative paths, and removed relative paths.
 */
export function diffSnapshotAgainstBase(baseDir: string, snapshotFilesDir: string): {
  changed: string[]
  added: string[]
  removed: string[]
} {
  const baseMap = directoryDigestMap(baseDir)
  const snapMap = directoryDigestMap(snapshotFilesDir)
  const changed: string[] = []
  const added: string[] = []
  const removed: string[] = []
  for (const rel of Object.keys(snapMap)) {
    if (!(rel in baseMap)) added.push(rel)
    else if (baseMap[rel] !== snapMap[rel]) changed.push(rel)
  }
  for (const rel of Object.keys(baseMap)) {
    if (!(rel in snapMap)) removed.push(rel)
  }
  changed.sort()
  added.sort()
  removed.sort()
  return { changed, added, removed }
}

/**
 * Apply snapshot changes onto a target workspace directory safely (no path traversal).
 * @param snapshotFilesDir - snapshot `files/` directory.
 * @param targetDir - target workspace root directory.
 * @param pathsToWrite - relative paths to copy.
 * @param pathsToRemove - relative paths to remove.
 */
export function applySnapshotChanges(
  snapshotFilesDir: string,
  targetDir: string,
  pathsToWrite: readonly string[],
  pathsToRemove: readonly string[],
): void {
  const targetRoot = resolve(targetDir)
  const prefix = targetRoot.endsWith(sep) ? targetRoot : `${targetRoot}${sep}`
  const insideTarget = (p: string): boolean => p.startsWith(prefix) || p === targetRoot
  for (const rel of pathsToWrite) {
    const src = resolve(snapshotFilesDir, rel)
    const dest = resolve(targetRoot, rel)
    if (!insideTarget(dest)) continue
    if (SECRET_FILE_PATTERN.test(rel)) continue
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(src, dest)
  }
  for (const rel of pathsToRemove) {
    const dest = resolve(targetRoot, rel)
    if (!insideTarget(dest)) continue
    rmSync(dest, { force: true })
  }
}

/**
 * Compute diff paths for `diffRef` (snapshot ref or snapshot directory path).
 * @param snapshotFilesDir - snapshot files directory.
 * @param baseDir - base workspace directory.
 * @returns object with changed/added/removed lists and an opaque diffRef string.
 */
export function summarizeDiff(snapshotFilesDir: string, baseDir: string): {
  diffRef: string
  changed: string[]
  added: string[]
  removed: string[]
} {
  const diff = diffSnapshotAgainstBase(baseDir, snapshotFilesDir)
  const files = [...diff.changed, ...diff.added, ...diff.removed]
  return { diffRef: sha256Hex(files.join('\n')).slice(0, 16), ...diff }
}

/**
 * Check whether a path exists and is a regular file.
 * @param path - filesystem path to inspect.
 * @returns true only for existing regular files.
 */
export function isFilePath(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}
