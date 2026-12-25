/**
 * Transactional Scaffold profile installer for AgentOS (design section 11.2).
 * Never targets upstream `PROFILE_TEMPLATES` profiles (`web`, `headless`, `acp`,
 * `sdk*`, `cua-mcp`) or arbitrary profile names: only `desktop` and `scaffold`.
 * External pinned plugins are written into the target profile's `package.json`
 * `dependencies` and `dsh.profile.bundles` in one rollback-safe transaction.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { AgentOsError, isRecord } from '@deepseek-ai/dsh-agentos-core'
import {
  AGENTOS_BUNDLE_PACKAGE_NAME,
  AGENTOS_HOST_PLUGIN_PACKAGE_NAME,
  FANG_PLUGIN_PACKAGE_NAME,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  SCAFFOLD_DEFAULT_PROFILE_BUNDLES,
  SCAFFOLD_DEFAULT_PROFILE_NAME,
  SCAFFOLD_PINNED_BUNDLES,
  W2M_PLUGIN_PACKAGE_NAME,
  isScaffoldProfileTarget,
  withScaffoldAgentosBundle,
  withScaffoldDefaultBundles,
} from '@deepseek-ai/dsh-agentos-core'

/**
 * Rollback-safe step labels passed to the optional fault-injection hook.
 */
export type InstallerStep =
  | 'preflight'
  | 'after-package-json'
  | 'after-lockfile'
  | 'before-bundle-integrity'
  | 'before-defaults'
  | 'after-all-writes'

/**
 * Metadata for one staged package version inspected before touching profile files.
 */
export interface StagedPackageInfo {
  /** Exact staged package version; must equal the pinned version. */
  readonly version: string
  /** Optional package `engines` map (`node`, `dsh`). */
  readonly engines?: Readonly<Record<string, string>>
  /** Optional package `peerDependencies` map. */
  readonly peerDependencies?: Readonly<Record<string, string>>
  /** Optional local tarball path hashed with SHA-512 for integrity verification. */
  readonly tarballPath?: string
  /** Optional upstream registry integrity string (`sha512-...`). */
  readonly integrity?: string
}

/**
 * User override persisted in `agentos/defaults.json` per managed bundle package.
 */
export interface BundleUserOverride {
  /** Whether the user wants this bundle enabled in `dsh.profile.bundles`. */
  readonly enabled: boolean
  /** ISO timestamp of the override update. */
  readonly updatedAt: string
  /** Optional human-readable reason recorded with the override. */
  readonly reason?: string
}

/**
 * Persistent `agentos/defaults.json` schema.
 */
export interface AgentOsDefaultsFile {
  /** Schema version (currently `1`). */
  readonly schemaVersion: number
  /** Last AgentOS bundle version applied to this profile. */
  readonly appliedVersion: string
  /** Per-bundle user overrides; explicit `enabled: false` survives upgrades. */
  readonly userOverrides: Readonly<Record<string, BundleUserOverride>>
}

/**
 * Integrity record entry for one pinned package written during installation.
 */
export interface BundleIntegrityEntry {
  /** Exact installed version. */
  readonly version: string
  /** Computed SHA-512 hex digest, or `null` when no local tarball was available. */
  readonly sha512: string | null
  /** Registry or computed Subresource Integrity string, or `null` when unknown. */
  readonly integrity: string | null
  /** `NOT_RUN` when real tarball digest acquisition was not performed. */
  readonly integrityState: 'VERIFIED' | 'NOT_RUN' | 'USER_DISABLED'
}

/**
 * `bundle-integrity.json` document written next to the profile `package.json`.
 */
export interface BundleIntegrityFile {
  /** Schema version (currently `1`). */
  readonly schemaVersion: number
  /** ISO timestamp of this install transaction. */
  readonly appliedAt: string
  /** Scaffold host version applying the bundles. */
  readonly appliedVersion: string
  /** Per-package version and SHA-512 digest verification status. */
  readonly packages: Readonly<Record<string, BundleIntegrityEntry>>
}

/**
 * Result of a transactional `applyDefaults` run.
 */
export interface InstallReport {
  /** Profile target name (`desktop` or `scaffold`). */
  readonly profileName: string
  /** Applied AgentOS version. */
  readonly appliedVersion: string
  /** Final `dsh.profile.bundles` list. */
  readonly bundles: readonly string[]
  /** Final merged `package.json.dependencies` map. */
  readonly dependencies: Readonly<Record<string, string>>
  /** Bundle health after post-install health probe (fail-closed on `false`). */
  readonly health: BundleHealthStatus
  /** True when an earlier user override was preserved rather than reset. */
  readonly preservedUserOverrides: boolean
}

/**
 * Health snapshot consumed by `UniverseController` to fail closed on admission.
 */
export interface BundleHealthStatus {
  /** Whether bundle and dependency health checks pass. */
  readonly ok: boolean
  /** Optional diagnostic detail when unhealthy. */
  readonly detail?: string
}

/**
 * Options for constructing an AgentOsInstaller.
 */
export interface AgentOsInstallerOptions {
  /** Scaffold host version written into `appliedVersion` and bundle integrity manifest. */
  readonly hostVersion: string
  /** DSH host engine version compared against external `engines.dsh` ranges. */
  readonly dshEngineVersion: string
  /** Node version compared against `engines.node` (defaults to `process.versions.node`). */
  readonly nodeVersion?: string
  /** Additional peer dependency versions already provided by the host runtime. */
  readonly providedPeerVersions?: Readonly<Record<string, string>>
  /** Resolver returning staged package metadata for `(packageName, exactVersion)`. */
  readonly stageProvider: (packageName: string, version: string) => Promise<StagedPackageInfo> | StagedPackageInfo
  /** Optional startup/post-install health probe; failure puts admission into fail-closed state. */
  readonly healthProbe?: () => Promise<BundleHealthStatus> | BundleHealthStatus
  /** Optional fault-injection hook for transactional rollback tests. */
  readonly failpoint?: (step: InstallerStep) => void
  /** Optional clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
}

/**
 * Managed external bundle package names (the only ones pinned by AgentOS defaults).
 */
export const MANAGED_PINNED_BUNDLE_NAMES: readonly string[] = Object.freeze([
  FANG_PLUGIN_PACKAGE_NAME,
  W2M_PLUGIN_PACKAGE_NAME,
])

interface SemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

interface FileSnapshot {
  readonly path: string
  readonly content: Buffer | null
}

function parseSemver(raw: string): SemVer | null {
  const trimmed = raw.trim().replace(/^v/, '')
  const match = /^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(trimmed)
  if (match === null) return null
  const minorRaw = match[2]
  const patchRaw = match[3]
  const preRaw = match[4]
  const prerelease = preRaw === undefined || preRaw === '' ? [] : preRaw.split('.')
  return {
    major: Number(match[1]),
    minor: minorRaw === undefined || minorRaw === 'x' || minorRaw === 'X' || minorRaw === '*' ? 0 : Number(minorRaw),
    patch: patchRaw === undefined || patchRaw === 'x' || patchRaw === 'X' || patchRaw === '*' ? 0 : Number(patchRaw),
    prerelease,
  }
}

function compareSemver(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const left = a.prerelease[i]
    const right = b.prerelease[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1
    if (leftNum) return -1
    if (rightNum) return 1
    return left < right ? -1 : 1
  }
  return 0
}

function isWildcard(raw: string): boolean {
  return raw === '' || raw === '*' || raw === 'x' || raw === 'X'
}

function matchComparator(version: SemVer, comparator: string): boolean {
  const comp = comparator.trim()
  if (isWildcard(comp)) return true
  const opMatch = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comp)
  if (opMatch === null) return false
  const op = opMatch[1] ?? ''
  const targetRaw = opMatch[2] ?? ''
  const parts = targetRaw.replace(/^v/, '').split('-')[0]?.split('.') ?? []
  const target = parseSemver(targetRaw)
  if (target === null) return false
  const cmp = compareSemver(version, target)
  const minorWild = parts.length < 2 || parts[1] === 'x' || parts[1] === 'X' || parts[1] === '*'
  const patchWild = parts.length < 3 || parts[2] === 'x' || parts[2] === 'X' || parts[2] === '*'
  if (op === '^') {
    if (target.major > 0) return version.major === target.major && cmp >= 0
    if (target.minor > 0) return version.major === 0 && version.minor === target.minor && cmp >= 0
    return version.major === 0 && version.minor === 0 && version.patch === target.patch
  }
  if (op === '~') {
    if (minorWild) return version.major === target.major && cmp >= 0
    return version.major === target.major && version.minor === target.minor && cmp >= 0
  }
  if (op === '' || op === '=') {
    if (version.major !== target.major) return false
    if (minorWild) return true
    if (version.minor !== target.minor) return false
    if (patchWild) return true
    return cmp === 0
  }
  if (op === '>=') return cmp >= 0
  if (op === '<=') return cmp <= 0
  if (op === '>') return cmp > 0
  if (op === '<') return cmp < 0
  return false
}

/**
  * Evaluate whether a concrete semantic version satisfies a semver range string. Supports `*`, exact versions, `^`, `~`,
  * partial/x-ranges (`22`, `1.2.x`), whitespace-separated comparators (`>=0.2.0 <0.4.0`), ` - ` hyphen ranges, and `||`.
 * @param version - concrete version such as `'0.3.0'`.
 * @param range - range expression such as `'>=0.2.0 <0.4.0'`.
 * @returns true when the version satisfies the range.
 */
export function satisfiesSemverRange(version: string, range: string): boolean {
  const parsedVersion = parseSemver(version)
  if (parsedVersion === null) return false
  const branches = range.split('||').map(branch => branch.trim())
  for (const branch of branches) {
    if (branch === '') continue
    const hyphen = branch.split(' - ')
    let ok = true
    if (hyphen.length === 2) {
      const low = parseSemver(hyphen[0] ?? '')
      const high = parseSemver(hyphen[1] ?? '')
      ok = low !== null && high !== null && compareSemver(parsedVersion, low) >= 0 && compareSemver(parsedVersion, high) <= 0
    } else {
      const tokens = branch.split(/\s+/).filter(token => token !== '')
      ok = tokens.every(token => matchComparator(parsedVersion, token))
    }
    if (ok) return true
  }
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null
  const raw = readFileSync(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (!isPlainObject(parsed)) {
    throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', `JSON 文件不是对象：${filePath}`)
  }
  return parsed
}

function atomicWriteFile(filePath: string, content: string, txnId: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${txnId}`
  const fd = openSync(tmpPath, 'w')
  try {
    writeSync(fd, content, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmpPath, filePath)
}

/**
  * Update or insert exact dependency pins under `importers['.'].dependencies` in a profile `pnpm-lock.yaml` (writing both `specifier`
  * and `version` for every entry in `dependencies`, preserving non-listed existing dependencies) without disturbing any other
  * importer, package, or setting block in the file.
 * @param lockText - existing `pnpm-lock.yaml` text, or `null` when absent.
 * @param dependencies - full desired `dependencies` map written to profile `package.json`.
 * @returns updated lockfile YAML text.
 */
export function updateProfileLockfile(lockText: string | null, dependencies: Readonly<Record<string, string>>): string {
  const wanted = new Map<string, string>(Object.entries(dependencies))
  const lines = lockText === null || lockText.trim() === '' ? [] : lockText.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  let importersIdx = lines.findIndex(line => line === 'importers:')
  if (importersIdx < 0) {
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
    lines.push('importers:', '  .:')
    importersIdx = lines.length - 2
  }
  let dotIdx = -1
  for (let i = importersIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line !== '' && !line.startsWith(' ') && !line.startsWith('#')) break
    if (/^ {2}\.:\s*$/.test(line)) {
      dotIdx = i
      break
    }
  }
  if (dotIdx < 0) {
    lines.splice(importersIdx + 1, 0, '  .:')
    dotIdx = importersIdx + 1
  }

  let depsIdx = -1
  let depsEnd = dotIdx + 1
  for (let i = dotIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line !== '' && !/^ {4,}/.test(line)) {
      depsEnd = i
      break
    }
    if (/^ {4}dependencies:\s*$/.test(line)) depsIdx = i
    if (i === lines.length - 1) depsEnd = lines.length
  }
  if (depsIdx < 0) {
    const insertAt = dotIdx + 1
    lines.splice(insertAt, 0, '    dependencies:')
    depsIdx = insertAt
    depsEnd = insertAt + 1
  } else {
    depsEnd = depsIdx + 1
    while (depsEnd < lines.length) {
      const line = lines[depsEnd] ?? ''
      if (line !== '' && !/^ {6,}/.test(line)) break
      depsEnd += 1
    }
  }

  const existingEntries: string[] = []
  const seenKeptKeys = new Set<string>()
  for (let i = depsIdx + 1; i < depsEnd; i += 1) {
    const line = lines[i] ?? ''
    const m = /^ {6}((?:'[^']+'|"[^"]+"|[^\s:]+)):\s*$/.exec(line)
    if (m === null) continue
    let j = i + 1
    let hasVersion = false
    while (j < depsEnd && (lines[j] ?? '').trim() !== '' && !/^ {6}\S/.test(lines[j] ?? '')) {
      if (/^ {8}version:\s*/.test(lines[j] ?? '')) hasVersion = true
      j += 1
    }
    if (!hasVersion) continue
    const rawKey = m[1] ?? ''
    const key = rawKey.replace(/^['"]|['"]$/g, '')
    if (!wanted.has(key)) {
      for (let k = i; k < j; k += 1) existingEntries.push(lines[k] ?? '')
      seenKeptKeys.add(key)
    }
    i = j - 1
  }
  for (const [key, version] of wanted) {
    if (seenKeptKeys.has(key)) continue
    const rendered = /^[0-9A-Za-z.+_-]+$/.test(version) && version.includes('.') ? version : JSON.stringify(version)
    existingEntries.push(`      ${JSON.stringify(key)}:`, `        specifier: ${rendered}`, `        version: ${rendered}`)
  }
  lines.splice(depsIdx + 1, depsEnd - depsIdx - 1, ...existingEntries)
  return `${lines.join('\n')}\n`
}

function snapshotFiles(paths: readonly string[]): FileSnapshot[] {
  return paths.map(path => ({ path, content: existsSync(path) ? readFileSync(path) : null }))
}

function restoreSnapshots(snapshots: readonly FileSnapshot[]): void {
  for (const snap of snapshots) {
    if (snap.content === null) {
      if (existsSync(snap.path)) unlinkSync(snap.path)
      continue
    }
    atomicWriteFile(snap.path, snap.content.toString('utf8'), `rollback-${randomBytes(4).toString('hex')}`)
  }
}

function computeTarballHashes(tarballPath: string | undefined): { sha512: string | null; integrity: string | null } {
  if (tarballPath === undefined || !existsSync(tarballPath)) return { sha512: null, integrity: null }
  const bytes = readFileSync(tarballPath)
  const hex = createHash('sha512').update(bytes).digest('hex')
  const b64 = createHash('sha512').update(bytes).digest('base64')
  return { sha512: hex, integrity: `sha512-${b64}` }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, index) => item === b[index])
}

function readBundlesFromDsh(
  manifest: Record<string,
    unknown>,
): { dsh: Record<string, unknown>; profile: Record<string, unknown>; bundles: string[] } {
  const dsh = isPlainObject(manifest['dsh']) ? { ...manifest['dsh'] } : {}
  const profile = isPlainObject(dsh['profile']) ? { ...dsh['profile'] } : {}
  const rawBundles = Array.isArray(profile['bundles']) ? profile['bundles'] : []
  const bundles = rawBundles.filter((item): item is string => typeof item === 'string')
  return { dsh, profile, bundles }
}

/**
 * Check whether a bundle override explicitly disables the bundle.
 */
function explicitlyDisabled(value: unknown): boolean {
  return value === false
}

/**
 * Transactional AgentOS bundle installer for Scaffold Desktop (`desktop`) and Scaffold default (`scaffold`) profiles only (design
 * 11.2 steps 1-8).
 */
export class AgentOsInstaller {
  private readonly options: AgentOsInstallerOptions
  private healthState: BundleHealthStatus = { ok: true }

  /**
   * Construct an installer bound to host and DSH engine versions.
   * @param options - versions, staging resolver, health probe and optional failpoint hook.
   */
  constructor(options: AgentOsInstallerOptions) {
    this.options = options
  }

  /**
   * Current bundle/universe admission health snapshot used by `UniverseController`.
   * @returns `{ ok: true }` when healthy, or `{ ok: false, detail }` to fail closed.
   */
  universeHealth(): BundleHealthStatus {
    const status = this.healthState
    if (status.ok) return { ok: true }
    return { ok: false, ...(status.detail !== undefined ? { detail: status.detail } : {}) }
  }

  /**
   * Whether universe admission is currently forced fail-closed by bundle health.
   * @returns true when bundle health is degraded or failed.
   */
  isFailClosed(): boolean {
    return !this.healthState.ok
  }

  /**
    * Run the startup health probe and record its result into the fail-closed gate. A failed or throwing probe sets health to `{ ok:
    * false }` and never throws out of startup probing so the rest of Scaffold can still start in fail-closed mode.
   * @returns resulting health status after the probe.
   */
  async checkStartupHealth(): Promise<BundleHealthStatus> {
    if (this.options.healthProbe === undefined) {
      this.healthState = { ok: true }
      return { ok: true }
    }
    try {
      const result = await this.options.healthProbe()
      if (!result.ok) {
        this.healthState = { ok: false, detail: result.detail ?? '健康检查返回 ok=false' }
      } else {
        this.healthState = { ok: true }
      }
    } catch (error) {
      this.healthState = { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
    return this.universeHealth()
  }

  /**
    * Persist a user's explicit enable/disable choice for a managed bundle and sync it into `dsh.profile.bundles` so subsequent
    * `applyDefaults` runs never re-enable a bundle the user turned off. Forbidden default bundles can never be enabled.
   * @param profileDir - absolute path of the `desktop` or `scaffold` profile directory.
   * @param bundleName - managed bundle package name (e.g. `@twinsearth/fang-dsh-plugin`).
   * @param enabled - desired enabled state.
   * @param reason - optional user-facing reason string.
   * @throws AgentOsError when target profile is not Scaffold Desktop/default or bundle is forbidden.
   */
  recordUserOverride(profileDir: string, bundleName: string, enabled: boolean, reason?: string): void {
    const profileName = basename(profileDir)
    this.assertTargetProfile(profileName)
    if (enabled && FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES.includes(bundleName)) {
      throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', `禁止默认夹带的插件不可通过 override 启用：${bundleName}`)
    }
    const pkgPath = join(profileDir, 'package.json')
    const manifest = readJsonObject(pkgPath) ?? { name: `scaffold-profile-${profileName}`, private: true }
    const { dsh, profile, bundles } = readBundlesFromDsh(manifest)

    const defaultsPath = join(profileDir, 'agentos', 'defaults.json')
    const prevDefaults = this.readDefaultsSafe(defaultsPath)
    const userOverrides: Record<string, BundleUserOverride> = { ...(prevDefaults?.userOverrides ?? {}) }
    userOverrides[bundleName] = {
      enabled,
      updatedAt: new Date((this.options.now ?? (() => Date.now()))()).toISOString(),
      ...(reason !== undefined ? { reason } : {}),
    }
    const nextDefaults: AgentOsDefaultsFile = {
      schemaVersion: 1,
      appliedVersion: prevDefaults?.appliedVersion ?? this.options.hostVersion,
      userOverrides,
    }

    let nextBundles = bundles.filter(item => item !== bundleName)
    if (enabled) {
      const agentosIdx = nextBundles.indexOf(AGENTOS_BUNDLE_PACKAGE_NAME)
      if (agentosIdx >= 0) {
        nextBundles = [...nextBundles.slice(0, agentosIdx), bundleName, ...nextBundles.slice(agentosIdx)]
      } else {
        nextBundles = [...nextBundles, bundleName]
      }
    }

    profile['bundles'] = nextBundles
    dsh['profile'] = profile
    const nextManifest: Record<string, unknown> = { ...manifest, dsh }
    const txnId = randomBytes(6).toString('hex')
    atomicWriteFile(pkgPath, `${JSON.stringify(nextManifest, null, 2)}\n`, txnId)
    atomicWriteFile(defaultsPath, `${JSON.stringify(nextDefaults, null, 2)}\n`, txnId)
  }

  /**
    * Execute the 8-step transactional default-bundle migration on a `desktop` or `scaffold` profile directory. All profile file
    * mutations occur after pre-flight compatibility checks; any failure during writes or post-write verification restores
    * byte-for-byte snapshots of every touched file.
   * @param profileDir - absolute path of the target profile directory.
   * @param profileName - profile basename (defaults to `basename(profileDir)`).
   * @returns structured report of resulting bundles, dependencies, overrides and health.
   */
  async applyDefaults(profileDir: string, profileName: string = basename(profileDir)): Promise<InstallReport> {
    // Step 1: target allowlist guard.
    this.assertTargetProfile(profileName)

    const pkgPath = join(profileDir, 'package.json')
    const lockPath = join(profileDir, 'pnpm-lock.yaml')
    const integrityFilePath = join(profileDir, 'bundle-integrity.json')
    const defaultsPath = join(profileDir, 'agentos', 'defaults.json')
    const cordisUserPatchPath = join(profileDir, 'cordis.patch.yml')
    const snapshots = snapshotFiles([pkgPath, lockPath, integrityFilePath, defaultsPath])
    const userPatchBefore = existsSync(cordisUserPatchPath) ? readFileSync(cordisUserPatchPath, 'utf8') : null

    const manifest = readJsonObject(pkgPath) ?? { name: `scaffold-profile-${profileName}`, private: true }
    const prevDeps = isPlainObject(manifest['dependencies'])
      ? Object.fromEntries(Object.entries(manifest['dependencies']).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
    const { dsh, profile, bundles: currentBundles } = readBundlesFromDsh(manifest)
    const prevDefaults = this.readDefaultsSafe(defaultsPath)
    const userOverrides: Record<string, BundleUserOverride> = { ...(prevDefaults?.userOverrides ?? {}) }

    // Step 2: resolve enabled bundles from defaults + explicit user overrides.
    const enabledPins: Array<[string, string]> = []
    const integrityPackages: Record<string, BundleIntegrityEntry> = {}
    for (const [pkgName, version] of Object.entries(SCAFFOLD_PINNED_BUNDLES)) {
      const override = userOverrides[pkgName]
      if (override !== undefined && explicitlyDisabled(override.enabled)) {
        integrityPackages[pkgName] = { version, sha512: null, integrity: null, integrityState: 'USER_DISABLED' }
        continue
      }
      enabledPins.push([pkgName, version])
    }

    // Step 3: preflight stage metadata, exact pins, engines and peerDependencies.
    const stagedByName = new Map<string, StagedPackageInfo>()
    for (const [pkgName, exactVersion] of enabledPins) {
      const staged = await this.options.stageProvider(pkgName, exactVersion)
      this.assertStagedCompatible(pkgName, exactVersion, staged, prevDeps)
      stagedByName.set(pkgName, staged)
    }

    const dependencies: Record<string, string> = {
      ...prevDeps,
      [AGENTOS_BUNDLE_PACKAGE_NAME]: this.options.hostVersion,
    }
    // Remove managed pins for user-disabled bundles and set exact pins for enabled ones.
    for (const pkgName of MANAGED_PINNED_BUNDLE_NAMES) {
      const override = userOverrides[pkgName]
      if (override !== undefined && explicitlyDisabled(override.enabled)) {
        Reflect.deleteProperty(dependencies, pkgName)
      }
    }
    for (const [pkgName, version] of enabledPins) {
      dependencies[pkgName] = version
    }

    // Compose bundles: base Scaffold list + enabled pinned bundles before AgentOS bundle.
    let baseBundles: string[] = []
    if (currentBundles.length > 0) baseBundles = [...currentBundles]
    else if (profileName === SCAFFOLD_DEFAULT_PROFILE_NAME) baseBundles = [...SCAFFOLD_DEFAULT_PROFILE_BUNDLES]
    else baseBundles = ['@deepseek-ai/dsh-base']
    const cleaned = baseBundles.filter(
      item => item !== AGENTOS_BUNDLE_PACKAGE_NAME && !MANAGED_PINNED_BUNDLE_NAMES.includes(item),
    )
    const anchor = profileName === 'desktop'
      ? withScaffoldAgentosBundle(cleaned)
      : withScaffoldDefaultBundles(cleaned)
    const agentosIdx = anchor.indexOf(AGENTOS_BUNDLE_PACKAGE_NAME)
    const safeAnchorIdx = agentosIdx >= 0 ? agentosIdx : anchor.length
    const enabledPinNames = enabledPins.map(([name]) => name)
    const nextBundles = [
      ...anchor.slice(0, safeAnchorIdx),
      ...enabledPinNames,
      ...anchor.slice(safeAnchorIdx),
    ]
    for (const forbidden of FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES) {
      if (!currentBundles.includes(forbidden) && nextBundles.includes(forbidden)) {
        throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', `默认 bundle 禁止夹带插件：${forbidden}`)
      }
    }

    // Build staged document contents.
    profile['bundles'] = nextBundles
    dsh['profile'] = profile
    const nextManifest: Record<string, unknown> = { ...manifest, dsh, dependencies }
    const nextLock = updateProfileLockfile(existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : null, dependencies)

    for (const [pkgName, version] of enabledPins) {
      const staged = stagedByName.get(pkgName)
      const hashes = computeTarballHashes(staged?.tarballPath)
      integrityPackages[pkgName] = {
        version,
        sha512: hashes.sha512,
        integrity: hashes.integrity ?? staged?.integrity ?? null,
        integrityState: hashes.sha512 !== null ? 'VERIFIED' : 'NOT_RUN',
      }
    }
    integrityPackages[AGENTOS_BUNDLE_PACKAGE_NAME] = {
      version: this.options.hostVersion,
      sha512: null,
      integrity: null,
      integrityState: 'NOT_RUN',
    }
    const appliedAt = new Date((this.options.now ?? (() => Date.now()))()).toISOString()
    const integrityDoc: BundleIntegrityFile = {
      schemaVersion: 1,
      appliedAt,
      appliedVersion: this.options.hostVersion,
      packages: integrityPackages,
    }
    const nextDefaults: AgentOsDefaultsFile = {
      schemaVersion: 1,
      appliedVersion: this.options.hostVersion,
      userOverrides,
    }

    // Steps 4-6: write transactionally with fsync+rename and rollback on any failure.
    const txnId = randomBytes(6).toString('hex')
    try {
      this.options.failpoint?.('preflight')
      atomicWriteFile(pkgPath, `${JSON.stringify(nextManifest, null, 2)}\n`, txnId)
      this.options.failpoint?.('after-package-json')
      atomicWriteFile(lockPath, nextLock, txnId)
      this.options.failpoint?.('after-lockfile')
      atomicWriteFile(integrityFilePath, `${JSON.stringify(integrityDoc, null, 2)}\n`, txnId)
      this.options.failpoint?.('before-bundle-integrity')
      atomicWriteFile(defaultsPath, `${JSON.stringify(nextDefaults, null, 2)}\n`, txnId)
      this.options.failpoint?.('before-defaults')
      this.options.failpoint?.('after-all-writes')

      // Step 7: post-write read-back verification and user patch preservation check.
      const reread = readJsonObject(pkgPath)
      const rereadBundles = reread === null ? [] : readBundlesFromDsh(reread).bundles
      if (reread === null || !sameStringArray(rereadBundles, nextBundles)) {
        throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', '写入后 dsh.profile.bundles 校验不一致')
      }
      const userPatchAfter = existsSync(cordisUserPatchPath) ? readFileSync(cordisUserPatchPath, 'utf8') : null
      if (userPatchAfter !== userPatchBefore) {
        throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', '用户 cordis.patch.yml 被意外改动，事务回滚')
      }
    } catch (error) {
      try {
        restoreSnapshots(snapshots)
      } catch (rollbackError) {
        throw new AgentOsError(
          'AGENTOS_PROFILE_ROLLBACK_INCOMPLETE',
          `安装失败且回滚不完整：${String(rollbackError)}`,
          undefined,
          { cause: error },
        )
      }
      if (error instanceof AgentOsError) throw error
      throw new AgentOsError(
        'AGENTOS_BUNDLE_INSTALL_FAILED',
        `安装事务失败，已完整回滚：${error instanceof Error ? error.message : String(error)}`,
        { rolledBack: true },
        { cause: error },
      )
    }

    // Step 8: startup/post-install health probe (fail-closed admission on failure).
    const health = await this.checkStartupHealth()
    return {
      profileName,
      appliedVersion: this.options.hostVersion,
      bundles: nextBundles,
      dependencies,
      health,
      preservedUserOverrides: MANAGED_PINNED_BUNDLE_NAMES.some((name) => {
        const override = userOverrides[name]
        return override !== undefined && explicitlyDisabled(override.enabled)
      }),
    }
  }

  private assertTargetProfile(profileName: string): void {
    if (!isScaffoldProfileTarget(profileName)) {
      throw new AgentOsError(
        'AGENTOS_BUNDLE_INSTALL_FAILED',
        `AgentOS 默认 bundle 仅作用于 Scaffold Desktop (desktop) 与 Scaffold 默认 profile (scaffold)，拒绝目标 profile：${profileName}`,
        { profileName },
      )
    }
  }

  private assertStagedCompatible(
    pkgName: string,
    expectedVersion: string,
    staged: StagedPackageInfo,
    profileDeps: Readonly<Record<string, string>>,
  ): void {
    if (staged.version !== expectedVersion) {
      throw new AgentOsError(
        'AGENTOS_BUNDLE_INSTALL_FAILED',
        `${pkgName} 版本钉校验失败：期望精确 ${expectedVersion}，实际 ${staged.version}`,
        { packageName: pkgName, expectedVersion, actualVersion: staged.version },
      )
    }
    const nodeRange = staged.engines?.['node']
    const nodeVersion = this.options.nodeVersion ?? process.versions.node
    if (nodeRange !== undefined && !satisfiesSemverRange(nodeVersion, nodeRange)) {
      throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', `${pkgName} 要求 Node ${nodeRange}，当前 Node ${nodeVersion} 不兼容`)
    }
    const dshRange = staged.engines?.['dsh']
    if (dshRange !== undefined && !satisfiesSemverRange(this.options.dshEngineVersion, dshRange)) {
      throw new AgentOsError(
        'AGENTOS_BUNDLE_INSTALL_FAILED',
        `${pkgName} 要求 DSH ${dshRange}，当前宿主 DSH ${this.options.dshEngineVersion} 不兼容`,
      )
    }
    if (staged.peerDependencies !== undefined) {
      const peerPool: Record<string, string> = {
        ...profileDeps,
        ...agentOsHostVersions(this.options.hostVersion),
        ...(this.options.providedPeerVersions ?? {}),
      }
      for (const [peerName, peerRange] of Object.entries(staged.peerDependencies)) {
        const available = peerPool[peerName]
        if (available === undefined || !satisfiesSemverRange(available, peerRange)) {
          throw new AgentOsError(
            'AGENTOS_BUNDLE_INSTALL_FAILED',
            `${pkgName} 的 peerDependencies['${peerName}'] 要求 ${peerRange}，宿主提供版本 ${available ?? '(缺失)'} 不满足`,
          )
        }
      }
    }
  }

  private readDefaultsSafe(defaultsPath: string): AgentOsDefaultsFile | null {
    const raw = readJsonObject(defaultsPath)
    if (raw === null) return null
    const appliedVersion = typeof raw['appliedVersion'] === 'string' ? raw['appliedVersion'] : this.options.hostVersion
    const rawOverrides = isPlainObject(raw['userOverrides']) ? raw['userOverrides'] : {}
    const userOverrides: Record<string, BundleUserOverride> = {}
    for (const [key, value] of Object.entries(rawOverrides)) {
      if (!isPlainObject(value) || typeof value['enabled'] !== 'boolean') continue
      const updatedAt = typeof value['updatedAt'] === 'string' ? value['updatedAt'] : new Date(0).toISOString()
      const reason = value['reason']
      userOverrides[key] = {
        enabled: value['enabled'],
        updatedAt,
        ...(typeof reason === 'string' ? { reason } : {}),
      }
    }
    return { schemaVersion: 1, appliedVersion, userOverrides }
  }
}

function agentOsHostVersions(hostVersion: string): Record<string, string> {
  return {
    [AGENTOS_HOST_PLUGIN_PACKAGE_NAME]: hostVersion,
    [AGENTOS_BUNDLE_PACKAGE_NAME]: hostVersion,
  }
}
