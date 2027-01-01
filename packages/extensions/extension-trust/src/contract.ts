/**
 * Automated compatibility contract tests for upstream DSH rc upgrades.
 * Baselines capture package versions, `engines.dsh` ranges, peer dependencies,
 * public exports, `ctx` service keys and the capability schema version.
 *
 * @module @deepseek-ai/dsh-extension-trust/contract
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import semver from 'semver'
import type {
  ContractBaseline,
  ContractFinding,
  ContractTestOptions,
  ContractTestReport,
  ContractWaiver,
  PackageContractEntry,
} from './types.ts'

/** Options for collecting a baseline from a workspace checkout. */
export interface CollectBaselineOptions {
  /** Target upstream DSH version (for example `0.4.0-rc.2`) to record in the baseline. */
  readonly dshVersion?: string
  /** Explicit Cordis version override; defaults to `vendor/cordis/package.json` version. */
  readonly cordisVersion?: string
  /** Authoritative `ctx` service key list; defaults to scanning `src` Context merges. */
  readonly serviceKeys?: readonly string[]
  /** Fixed timestamp for reproducible baselines (ISO 8601). */
  readonly now?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function sortedStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b))
}

function stringRecord(value: unknown): Record<string, string> {
  const record = asRecord(value)
  if (record === undefined) return {}
  const out: Record<string, string> = {}
  for (const [key, member] of Object.entries(record)) {
    if (typeof member === 'string') out[key] = member
  }
  return out
}

/**
 * Extract `interface Context` property keys from TypeScript source text.
 * @param sourceText - TypeScript module text.
 * @returns Sorted unique context keys found in merge blocks.
 */
export function extractContextServiceKeys(sourceText: string): string[] {
  const keys: string[] = []
  const blockPattern = /interface\s+Context\s*\{([\s\S]*?)\n\s*\}/gu
  for (const match of sourceText.matchAll(blockPattern)) {
    const body = match[1] ?? ''
    const keyPattern = /^\s*(?:readonly\s+)?['"]?([A-Za-z_$][\w$]*)['"]?\s*:/gmu
    for (const keyMatch of body.matchAll(keyPattern)) {
      const key = keyMatch[1]
      if (key !== undefined) keys.push(key)
    }
  }
  return sortedStrings(keys)
}

/**
 * Extract top-level named export identifiers declared in an `index.ts` file.
 * @param sourceText - TypeScript module text.
 * @returns Sorted unique exported names.
 */
export function extractPublicExportNames(sourceText: string): string[] {
  const names: string[] = []
  const pattern = /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:class|function|const|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gu
  for (const match of sourceText.matchAll(pattern)) {
    const name = match[1]
    if (name !== undefined) names.push(name)
  }
  const defaultMatch = /\bexport\s+default\s+([A-Za-z_$][\w$]*)/u.exec(sourceText)
  if (defaultMatch?.[1] !== undefined) names.push('default')
  return sortedStrings(names)
}

function resolveModuleFile(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]
  return candidates.find(candidate => existsSync(candidate))
}

function collectModuleExportsInternal(filePath: string, visited: Set<string>): string[] {
  if (visited.has(filePath)) return []
  visited.add(filePath)
  if (!existsSync(filePath)) return []
  const source = readFileSync(filePath, 'utf8')
  const names = new Set<string>(extractPublicExportNames(source))
  for (const match of source.matchAll(/\bexport\s+\*\s+from\s+['"]([^'"]+)['"]/gu)) {
    const specifier = match[1]
    if (specifier === undefined) continue
    const resolved = resolveModuleFile(filePath, specifier)
    if (resolved !== undefined) {
      for (const name of collectModuleExportsInternal(resolved, visited)) {
        if (name !== 'default') names.add(name)
      }
    }
  }
  for (const match of source.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/gu)) {
    const list = match[1] ?? ''
    for (const part of list.split(',')) {
      const trimmed = part.trim()
      if (trimmed === '' || trimmed.startsWith('type ')) {
        const inner = trimmed.replace(/^type\s+/u, '').trim()
        if (inner !== '') names.add(inner.split(/\s+as\s+/u).pop() ?? inner)
        continue
      }
      const alias = innerName(trimmed)
      if (alias !== undefined) names.add(alias)
    }
  }
  return sortedStrings(names)
}

function innerName(clause: string): string | undefined {
  const parts = clause.trim().split(/\s+as\s+/u)
  const name = parts.at(-1)?.trim()
  return name === undefined || name === '' || name === 'default' ? undefined : name
}

/**
 * Extract public export names from an entry module, following relative
 * `export * from` and `export { ... }` re-exports recursively.
 * @param entryFile - Absolute path of the entry `.ts` module.
 * @returns Sorted unique exported symbol names.
 */
export function collectModuleExports(entryFile: string): string[] {
  return collectModuleExportsInternal(entryFile, new Set())
}

function readJsonFile(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return asRecord(parsed)
  } catch {
    return undefined
  }
}

/**
 * Build a package contract entry from a parsed package.json plus optional exports.
 * @param pkgJson - Parsed package.json object.
 * @param exportsList - Optional exported symbol names to track.
 * @returns Normalized package contract entry.
 */
export function packageEntryFromManifest(pkgJson: unknown, exportsList?: readonly string[]): PackageContractEntry {
  const record = asRecord(pkgJson) ?? {}
  const engines = asRecord(record['engines'])
  const version = typeof record['version'] === 'string' ? record['version'] : '0.0.0'
  return {
    version,
    ...(typeof engines?.['dsh'] === 'string' ? { enginesDsh: engines['dsh'] } : {}),
    peerDependencies: stringRecord(record['peerDependencies']),
    ...(exportsList === undefined ? {} : { exports: sortedStrings(exportsList) }),
  }
}

/**
 * Collect a compatibility baseline from a local workspace checkout by scanning
 * package manifests under `<group>/<pkg>/package.json`, `src/index.ts` exports
 * and `Context` merges.
 * @param repoRoot - Repository root directory to inspect (read-only).
 * @param options - Upstream DSH target version and optional overrides.
 * @returns Contract baseline snapshot.
 */
export function collectWorkspaceBaseline(repoRoot: string, options: CollectBaselineOptions = {}): ContractBaseline {
  const packages: Record<string, PackageContractEntry> = {}
  const manifests = globSync('packages/*/*/package.json', { cwd: repoRoot }).sort()
  for (const manifestRel of manifests) {
    const manifestAbs = join(repoRoot, manifestRel)
    const pkgJson = readJsonFile(manifestAbs)
    if (pkgJson === undefined || typeof pkgJson['name'] !== 'string') continue
    const packageDir = dirname(manifestAbs)
    const indexPath = join(packageDir, 'src', 'index.ts')
    const exportNames = existsSync(indexPath) ? collectModuleExports(indexPath) : undefined
    packages[pkgJson['name']] = packageEntryFromManifest(pkgJson, exportNames)
  }
  const vendorCordis = readJsonFile(join(repoRoot, 'vendor', 'cordis', 'package.json'))
  const vendorVersion = typeof vendorCordis?.['version'] === 'string' ? vendorCordis['version'] : '0.0.0'
  let serviceKeys: readonly string[]
  if (options.serviceKeys !== undefined) {
    serviceKeys = sortedStrings(options.serviceKeys)
  } else {
    const found = new Set<string>()
    for (const sourceRel of globSync('packages/*/*/src/**/*.ts', { cwd: repoRoot })) {
      for (const key of extractContextServiceKeys(readFileSync(join(repoRoot, sourceRel), 'utf8'))) found.add(key)
    }
    serviceKeys = sortedStrings(found)
  }
  return {
    schemaVersion: 1,
    capturedAt: options.now ?? new Date().toISOString(),
    dshVersion: options.dshVersion ?? '0.0.0',
    cordisVersion: options.cordisVersion ?? vendorVersion,
    packages,
    serviceKeys: [...serviceKeys],
    capabilitySchemaVersion: 1,
  }
}

/**
 * Build a baseline from an in-memory package map (for unpacked upstream rc trees).
 * @param input - Partial baseline fields; unspecified maps default to empty.
 * @returns Complete contract baseline.
 */
export function createContractBaseline(input: {
  readonly dshVersion: string
  readonly cordisVersion: string
  readonly packages?: Readonly<Record<string, PackageContractEntry>>
  readonly serviceKeys?: readonly string[]
  readonly now?: string
  readonly capabilitySchemaVersion?: number
}): ContractBaseline {
  const packages: Record<string, PackageContractEntry> = {}
  for (const [name, entry] of Object.entries(input.packages ?? {})) {
    packages[name] = {
      version: entry.version,
      ...(entry.enginesDsh === undefined ? {} : { enginesDsh: entry.enginesDsh }),
      peerDependencies: { ...entry.peerDependencies },
      ...(entry.exports === undefined ? {} : { exports: [...entry.exports] }),
    }
  }
  return {
    schemaVersion: 1,
    capturedAt: input.now ?? new Date().toISOString(),
    dshVersion: input.dshVersion,
    cordisVersion: input.cordisVersion,
    packages,
    serviceKeys: sortedStrings(input.serviceKeys ?? []),
    capabilitySchemaVersion: input.capabilitySchemaVersion ?? 1,
  }
}

function satisfiesWithPrerelease(version: string, range: string): boolean {
  try {
    return semver.satisfies(version, range, { includePrerelease: true })
  } catch {
    return false
  }
}

function matchingWaiver(
  finding: ContractFinding,
  waivers: readonly ContractWaiver[],
  nowMs: number,
): ContractWaiver | undefined {
  for (const waiver of waivers) {
    if (waiver.rule !== finding.rule) continue
    if (waiver.subject !== undefined && waiver.subject !== finding.subject) continue
    if (waiver.owner.trim() === '' || waiver.reason.trim() === '') continue
    const expiryMs = Date.parse(waiver.expiresAt)
    if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) continue
    return waiver
  }
  return undefined
}

function pushBreaking(breaking: ContractFinding[], rule: string, subject: string, detail: string): void {
  breaking.push({ rule, subject, detail, severity: 'breaking' })
}

/**
 * Run compatibility contract tests comparing a baseline against a candidate
 * upstream DSH rc baseline. Fails closed on removed `ctx` services, removed
 * packages/exports, `engines.dsh` ranges that reject the target rc (evaluated
 * with `includePrerelease` so `-0` bounds like `<0.5.0-0` work for rc tags),
 * unsatisfied `@deepseek-ai/cordis` peer ranges, and schema downgrades.
 * Only unexpired, owned and reasoned waivers move a breaking finding to `waived`.
 * @param baseline - Baseline captured on the currently supported DSH version.
 * @param candidate - Candidate baseline for the upstream DSH rc under evaluation.
 * @param options - Waivers and reference time for expiry checks.
 * @returns Machine-readable contract test report (`passed` iff zero unwaived breaking findings).
 */
export function compareContractBaseline(
  baseline: ContractBaseline,
  candidate: ContractBaseline,
  options: ContractTestOptions = {},
): ContractTestReport {
  const nowIso = options.now ?? new Date().toISOString()
  const parsedNow = Date.parse(nowIso)
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now()
  const breaking: ContractFinding[] = []
  const warnings: ContractFinding[] = []

  if (semver.valid(candidate.dshVersion) === null) {
    pushBreaking(breaking, 'CANDIDATE_DSH_VERSION_INVALID', 'dshVersion', `Candidate dshVersion ${candidate.dshVersion} is not valid semver`)
  }
  const candidateSchemaVersion: number = candidate.schemaVersion
  if (candidateSchemaVersion !== 1) {
    pushBreaking(breaking, 'BASELINE_SCHEMA_MISMATCH', 'schemaVersion', `Expected baseline schemaVersion 1, got ${String(candidate.schemaVersion)}`)
  }
  if (candidate.capabilitySchemaVersion < baseline.capabilitySchemaVersion) {
    pushBreaking(
      breaking,
      'CAPABILITY_SCHEMA_DOWNGRADE',
      'capabilitySchemaVersion',
      `Capability schema version dropped from ${baseline.capabilitySchemaVersion} to ${candidate.capabilitySchemaVersion}`,
    )
  }

  const candidateKeys = new Set(candidate.serviceKeys)
  for (const key of baseline.serviceKeys) {
    if (!candidateKeys.has(key)) {
      pushBreaking(breaking, 'SERVICE_KEY_REMOVED', `ctx.${key}`, `Service ctx.${key} existed in baseline but is missing in candidate`)
    }
  }

  for (const [name, baseEntry] of Object.entries(baseline.packages)) {
    const candEntry = candidate.packages[name]
    if (candEntry === undefined) {
      pushBreaking(breaking, 'PACKAGE_REMOVED', name, `Package ${name} existed in baseline but is absent from candidate`)
      continue
    }
    if (baseEntry.exports !== undefined) {
      if (candEntry.exports === undefined) {
        warnings.push({ rule: 'EXPORT_LIST_MISSING', subject: name, detail: `Candidate does not record export list for ${name}`, severity: 'warning' })
      } else {
        const candExports = new Set(candEntry.exports)
        for (const exp of baseEntry.exports) {
          if (!candExports.has(exp)) pushBreaking(breaking, 'EXPORT_REMOVED', `${name}:${exp}`, `Export ${exp} removed from ${name}`)
        }
      }
    }
    const baseCordisPeer = baseEntry.peerDependencies['@deepseek-ai/cordis']
    const candCordisPeer = candEntry.peerDependencies['@deepseek-ai/cordis']
    if (baseCordisPeer !== undefined) {
      if (candCordisPeer === undefined) {
        pushBreaking(breaking, 'PEER_DEPENDENCY_REMOVED', `${name}@deepseek-ai/cordis`, `${name} dropped peer dependency @deepseek-ai/cordis`)
      } else {
        if (semver.valid(candidate.cordisVersion) !== null) {
          if (!satisfiesWithPrerelease(candidate.cordisVersion, baseCordisPeer)) {
            pushBreaking(
              breaking,
              'PEER_RANGE_UNSATISFIED',
              `${name}@deepseek-ai/cordis`,
              `${name} baseline peer range ${baseCordisPeer} does not accept candidate Cordis ${candidate.cordisVersion}`,
            )
          } else if (!satisfiesWithPrerelease(candidate.cordisVersion, candCordisPeer)) {
            pushBreaking(
              breaking,
              'PEER_RANGE_UNSATISFIED',
              `${name}@deepseek-ai/cordis`,
              `${name} candidate peer range ${candCordisPeer} does not satisfy candidate Cordis ${candidate.cordisVersion}`,
            )
          }
        }
      }
    }
  }

  for (const name of Object.keys(candidate.packages)) {
    if (!Object.hasOwn(baseline.packages, name)) {
      warnings.push({ rule: 'PACKAGE_ADDED', subject: name, detail: `Package ${name} is newly added in candidate`, severity: 'warning' })
    }
  }

  // Evaluate `engines.dsh` on candidate packages against target upstream DSH rc.
  const enginePackages = new Set([...Object.keys(baseline.packages), ...Object.keys(candidate.packages)])
  if (semver.valid(candidate.dshVersion) !== null) {
    for (const name of [...enginePackages].sort()) {
      const candRange = candidate.packages[name]?.enginesDsh
      if (candRange === undefined) continue
      if (!satisfiesWithPrerelease(candidate.dshVersion, candRange)) {
        pushBreaking(
          breaking,
          'ENGINE_DSH_UNSUPPORTED',
          name,
          `engines.dsh "${candRange}" does not accept target DSH ${candidate.dshVersion} (includePrerelease)`,
        )
      }
      const baseRange = baseline.packages[name]?.enginesDsh
      if (baseRange !== undefined && semver.valid(baseline.dshVersion) !== null
        && satisfiesWithPrerelease(baseline.dshVersion, baseRange)
        && !satisfiesWithPrerelease(baseline.dshVersion, candRange)) {
        pushBreaking(
          breaking,
          'ENGINE_RANGE_NARROWED',
          name,
          `engines.dsh narrowed from "${baseRange}" to "${candRange}" dropping baseline DSH ${baseline.dshVersion}`,
        )
      }
    }
  }

  const waivers = options.waivers ?? []
  const unwaived: ContractFinding[] = []
  const waived: (ContractFinding & { readonly waiverId: string })[] = []
  for (const finding of breaking) {
    const waiver = matchingWaiver(finding, waivers, nowMs)
    if (waiver === undefined) unwaived.push(finding)
    else waived.push({ ...finding, waiverId: waiver.id })
  }

  return {
    passed: unwaived.length === 0,
    ranAt: nowIso,
    baselineDsh: baseline.dshVersion,
    candidateDsh: candidate.dshVersion,
    baselineCordis: baseline.cordisVersion,
    candidateCordis: candidate.cordisVersion,
    breaking: unwaived,
    waived,
    warnings,
    checkedPackages: Object.keys(baseline.packages).length,
    checkedServiceKeys: baseline.serviceKeys.length,
  }
}
