/**
 * Extension trust service (`ctx.extensionTrust`): unified capability manifest
 * validation and authorization, ed25519 signature / allowlist trust policy,
 * upstream DSH rc contract tests, and durable canary rollout plus one-click
 * rollback backed by atomic state writes and a hash-chained audit log.
 *
 * @module @deepseek-ai/dsh-extension-trust/service
 */

import { existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import semver from 'semver'
import { canonicalDigest } from './canonical.ts'
import {
  compareContractBaseline,
  collectWorkspaceBaseline,
  type CollectBaselineOptions,
} from './contract.ts'
import {
  authorizeManifestOperation,
  subjectKeyOf,
  validateCapabilityManifest,
} from './manifest.ts'
import { evaluateTrust, signCapabilityManifest } from './trust.ts'
import { HashChainAuditLog } from './audit.ts'
import {
  ExtensionTrustError,
  type AuditEntry,
  type CapabilityManifest,
  type CapabilityManifestSignature,
  type ContractBaseline,
  type ContractTestOptions,
  type ContractTestReport,
  type ExtensionTrustConfig,
  type ManifestPolicyLimits,
  type ManifestValidationResult,
  type OperationAuthorization,
  type PermissionOperation,
  type RolloutDecision,
  type RolloutRecord,
  type RolloutStatus,
  type SignedCapabilityManifest,
  type StartRolloutInput,
  type TrustDecision,
  type TrustPolicySnapshot,
  type TrustSubjectContext,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    extensionTrust: ExtensionTrustService
  }
}

interface RolloutStateFile {
  readonly schemaVersion: 1
  readonly rollouts: Record<string, RolloutRecord>
}

const ACTIVE_STATUSES: readonly RolloutStatus[] = ['canary', 'rolling-out', 'promoted']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSignatureWrapper(value: unknown, manifest: CapabilityManifest): SignedCapabilityManifest | undefined {
  if (!isRecord(value)) return undefined
  const sig = value['signature']
  if (!isRecord(sig)) return undefined
  if (sig['algorithm'] !== 'ed25519') return undefined
  if (typeof sig['keyId'] !== 'string' || typeof sig['signature'] !== 'string' || typeof sig['manifestDigest'] !== 'string') {
    return undefined
  }
  const signature: CapabilityManifestSignature = {
    algorithm: 'ed25519',
    keyId: sig['keyId'],
    signature: sig['signature'],
    manifestDigest: sig['manifestDigest'],
  }
  return { manifest, signature }
}

function validateRolloutRecord(raw: unknown): RolloutRecord | undefined {
  if (!isRecord(raw)) return undefined
  const id = raw['id']
  const kind = raw['kind']
  const subjectId = raw['subjectId']
  const candidateVersion = raw['candidateVersion']
  const status = raw['status']
  if (typeof id !== 'string' || typeof subjectId !== 'string' || typeof candidateVersion !== 'string') return undefined
  if (typeof kind !== 'string' || !['plugin', 'mcp', 'connector', 'skill'].includes(kind)) return undefined
  if (typeof status !== 'string' || !['canary', 'rolling-out', 'promoted', 'rolled-back', 'halted'].includes(status)) return undefined
  if (typeof raw['percentage'] !== 'number' || !Number.isFinite(raw['percentage'])) return undefined
  if (typeof raw['revision'] !== 'number' || !Number.isInteger(raw['revision'])) return undefined
  if (typeof raw['actor'] !== 'string' || typeof raw['reason'] !== 'string') return undefined
  if (typeof raw['createdAt'] !== 'string' || typeof raw['updatedAt'] !== 'string') return undefined
  if (!Array.isArray(raw['cohort']) || !raw['cohort'].every(item => typeof item === 'string')) return undefined
  const previousVersion = raw['previousVersion']
  if (previousVersion !== null && typeof previousVersion !== 'string') return undefined
  return {
    id,
    kind: kind as RolloutRecord['kind'],
    subjectId,
    candidateVersion,
    previousVersion,
    percentage: raw['percentage'],
    cohort: [...raw['cohort']],
    status: status as RolloutStatus,
    revision: raw['revision'],
    actor: raw['actor'],
    reason: raw['reason'],
    createdAt: raw['createdAt'],
    updatedAt: raw['updatedAt'],
  }
}

function hashBucketInPercent(subjectId: string, bucketKey: string, percentage: number): boolean {
  const hex = canonicalDigest({ subjectId, bucketKey }).slice(0, 8)
  const value = Number.parseInt(hex, 16) % 10_000
  return value < percentage * 100
}

/**
 * Cordis service providing capability manifests, trust verification, DSH rc
 * contract tests and rollout/rollback controls under `ctx.extensionTrust`.
 */
export class ExtensionTrustService extends Service {
  static Config: z<ExtensionTrustConfig> = z.object({
    dataDir: z.string().default(''),
    mode: z.union(['allowlist', 'signature', 'signature-or-allowlist'] as const).default('signature-or-allowlist'),
    allowUnsignedBuiltin: z.boolean().default(true),
    trustedKeys: z.dict(z.string()).default({}),
    allowlist: z.array(z.string()).default([]),
    blocklist: z.array(z.string()).default([]),
    pinnedHashes: z.dict(z.string()).default({}),
    allowAbsolutePaths: z.boolean().default(false),
    allowBroadFilesystem: z.boolean().default(false),
    allowBroadNetwork: z.boolean().default(false),
    allowUnsandboxedExec: z.boolean().default(false),
    allowHighRiskCombinations: z.boolean().default(false),
  })

  private readonly dataDir: string
  private readonly manifestLimits: ManifestPolicyLimits
  private readonly trustPolicy: TrustPolicySnapshot
  private readonly auditLog: HashChainAuditLog
  private readonly rolloutFilePath: string
  private readonly rollouts = new Map<string, RolloutRecord>()
  private readonly now: () => string

  constructor(ctx: Context, config: ExtensionTrustConfig) {
    super(ctx, 'extensionTrust')
    this.dataDir = config.dataDir !== '' ? resolve(config.dataDir) : resolve(process.cwd(), '.scaffold', 'extension-trust')
    mkdirSync(this.dataDir, { recursive: true })
    this.now = () => new Date().toISOString()
    this.manifestLimits = {
      allowAbsolutePaths: config.allowAbsolutePaths,
      allowBroadFilesystem: config.allowBroadFilesystem,
      allowBroadNetwork: config.allowBroadNetwork,
      allowUnsandboxedExec: config.allowUnsandboxedExec,
      allowHighRiskCombinations: config.allowHighRiskCombinations,
    }
    this.trustPolicy = {
      mode: config.mode,
      allowUnsignedBuiltin: config.allowUnsignedBuiltin,
      trustedKeys: { ...config.trustedKeys },
      allowlist: [...config.allowlist],
      blocklist: [...config.blocklist],
      pinnedHashes: { ...config.pinnedHashes },
    }
    this.auditLog = new HashChainAuditLog(resolve(this.dataDir, 'audit.jsonl'), this.now)
    this.rolloutFilePath = resolve(this.dataDir, 'rollouts.json')
    this.loadRolloutState()
  }

  private loadRolloutState(): void {
    if (!existsSync(this.rolloutFilePath)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.rolloutFilePath, 'utf8'))
    } catch (error) {
      throw new ExtensionTrustError('Rollout state file is corrupt JSON; refusing to start fail-open', 'STATE_CORRUPT', { cause: error })
    }
    if (!isRecord(parsed) || parsed['schemaVersion'] !== 1 || !isRecord(parsed['rollouts'])) {
      throw new ExtensionTrustError('Rollout state file has unexpected shape; refusing to start fail-open', 'STATE_CORRUPT')
    }
    for (const [key, value] of Object.entries(parsed['rollouts'])) {
      const record = validateRolloutRecord(value)
      if (record === undefined || record.id !== key) {
        throw new ExtensionTrustError(`Invalid rollout record for id ${key}; refusing to start fail-open`, 'STATE_CORRUPT')
      }
      this.rollouts.set(key, record)
    }
  }

  private persistRolloutState(): void {
    const recordMap: Record<string, RolloutRecord> = {}
    for (const [key, value] of [...this.rollouts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      recordMap[key] = value
    }
    const state: RolloutStateFile = { schemaVersion: 1, rollouts: recordMap }
    const tmpPath = `${this.rolloutFilePath}.tmp-${String(process.pid)}`
    const fd = openSync(tmpPath, 'w', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(state, null, 2), 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmpPath, this.rolloutFilePath)
  }

  private commitRollout(record: RolloutRecord, action: string): RolloutRecord {
    const previous = this.rollouts.get(record.id)
    this.rollouts.set(record.id, record)
    try {
      this.persistRolloutState()
      this.auditLog.append(action, record.actor, record.reason, {
        id: record.id,
        status: record.status,
        percentage: record.percentage,
        revision: record.revision,
        ...(previous === undefined ? {} : { previousStatus: previous.status, previousPercentage: previous.percentage }),
      })
    } catch (error) {
      if (previous === undefined) this.rollouts.delete(record.id)
      else this.rollouts.set(record.id, previous)
      throw error
    }
    return record
  }

  private requireRollout(id: string): RolloutRecord {
    const record = this.rollouts.get(id)
    if (record === undefined) throw new ExtensionTrustError(`Rollout not found: ${id}`, 'ROLLOUT_NOT_FOUND')
    return record
  }

  /**
   * Validate and normalize an untrusted capability manifest against host policy limits.
   * @param input - Candidate manifest object from a plugin, MCP config, connector or SKILL.md.
   * @param policyLimits - Optional per-call limit overrides merged over service limits.
   * @returns Validation result with errors, warnings and normalized manifest.
   */
  validateManifest(input: unknown, policyLimits: Partial<ManifestPolicyLimits> = {}): ManifestValidationResult {
    return validateCapabilityManifest(input, { ...this.manifestLimits, ...policyLimits })
  }

  /**
   * Sign a validated manifest with an Ed25519 private key PEM (used in memory only, never persisted).
   * @param manifest - Validated capability manifest to sign.
   * @param privateKeyPem - Ed25519 PKCS#8 private key PEM.
   * @param keyId - Optional explicit key id; defaults to derived public key digest prefix.
   * @returns Signed manifest wrapper with base64 signature and canonical digest.
   */
  signManifest(manifest: CapabilityManifest, privateKeyPem: string, keyId?: string): SignedCapabilityManifest {
    return signCapabilityManifest(manifest, privateKeyPem, keyId)
  }

  /**
   * Evaluate trust (blocklist, builtin allowance, hash pins, allowlist, ed25519 signature)
   * for a manifest and optional detached signature wrapper, recording an audit entry.
   * @param input - Manifest input plus optional `signed` signature and loader `context`.
   * @returns Trust decision with basis and machine code.
   */
  trustManifest(input: {
    readonly manifest: unknown
    readonly signed?: unknown
    readonly context?: TrustSubjectContext
  }): TrustDecision {
    const validation = this.validateManifest(input.manifest)
    if (!validation.valid || validation.manifest === undefined) {
      const decision: TrustDecision = {
        trusted: false,
        code: 'MANIFEST_INVALID',
        reason: validation.errors.map(e => `${e.code}: ${e.message}`).join('; '),
        basis: 'none',
        manifestDigest: canonicalDigest(input.manifest),
      }
      this.auditLog.append('trust.denied', 'system', decision.code, { code: decision.code, reason: decision.reason })
      return decision
    }
    const manifest = validation.manifest
    const signedWrapper = input.signed === undefined ? undefined : parseSignatureWrapper(input.signed, manifest)
    if (input.signed !== undefined && signedWrapper === undefined) {
      const rejected: TrustDecision = {
        trusted: false,
        code: 'SIGNATURE_MALFORMED',
        reason: 'Provided signature wrapper is malformed',
        basis: 'none',
        manifestDigest: canonicalDigest(manifest),
      }
      this.auditLog.append('trust.denied', 'system', rejected.code, { subject: subjectKeyOf(manifest.subject), code: rejected.code })
      return rejected
    }
    const decision = evaluateTrust(manifest, this.trustPolicy, signedWrapper, input.context ?? {})
    this.auditLog.append('trust.evaluated', 'system', `${subjectKeyOf(manifest.subject)}: ${decision.code}`, {
      subject: subjectKeyOf(manifest.subject),
      trusted: decision.trusted,
      code: decision.code,
      basis: decision.basis,
    })
    return decision
  }

  /**
   * Unified authorization gate combining manifest validation, rollout enforcement
   * (halted or rolled-back candidates are rejected immediately), trust policy and
   * fine-grained permission matching. Fails closed on every missing check.
   * @param input - Manifest, permission operation, optional signature and loader context.
   * @returns Operation authorization result with code and reason.
   */
  authorize(input: {
    readonly manifest: unknown
    readonly operation: PermissionOperation
    readonly signed?: unknown
    readonly context?: TrustSubjectContext
  }): OperationAuthorization {
    const validation = this.validateManifest(input.manifest)
    if (!validation.valid || validation.manifest === undefined) {
      const denied: OperationAuthorization = {
        allowed: false,
        code: 'MANIFEST_INVALID',
        reason: validation.errors.map(e => `${e.code}: ${e.message}`).join('; '),
      }
      this.auditLog.append('authorize.denied', 'system', denied.code, { code: denied.code })
      return denied
    }
    const manifest = validation.manifest
    const subjectKey = subjectKeyOf(manifest.subject)
    const rollout = this.rollouts.get(subjectKey)
    if (rollout !== undefined && rollout.status === 'halted') {
      const denied: OperationAuthorization = {
        allowed: false,
        code: 'ROLLOUT_HALTED',
        reason: `Subject ${subjectKey} is halted by rollout kill switch`,
      }
      this.auditLog.append('authorize.denied', 'system', denied.code, { subject: subjectKey, code: denied.code })
      return denied
    }
    if (rollout !== undefined && rollout.status === 'rolled-back' && manifest.subject.version !== rollout.previousVersion) {
      const denied: OperationAuthorization = {
        allowed: false,
        code: 'ROLLOUT_ROLLED_BACK',
        reason: `Candidate ${manifest.subject.version} of ${subjectKey} was rolled back; serve previousVersion ${String(rollout.previousVersion)}`,
      }
      this.auditLog.append('authorize.denied', 'system', denied.code, {
        subject: subjectKey,
        code: denied.code,
        previousVersion: rollout.previousVersion,
      })
      return denied
    }
    const trustInput = {
      manifest,
      ...(input.signed === undefined ? {} : { signed: input.signed }),
      ...(input.context === undefined ? {} : { context: input.context }),
    }
    const trust = this.trustManifest(trustInput)
    if (!trust.trusted) {
      return { allowed: false, code: 'TRUST_REJECTED', reason: `${trust.code}: ${trust.reason}` }
    }
    const operationDecision = authorizeManifestOperation(manifest, input.operation)
    if (!operationDecision.allowed) {
      this.auditLog.append('authorize.denied', 'system', `${subjectKey}: ${operationDecision.code}`, {
        subject: subjectKey,
        operation: input.operation.kind,
        code: operationDecision.code,
      })
    }
    return operationDecision
  }

  /**
   * Capture a compatibility contract baseline from a workspace checkout (read-only scan).
   * @param repoRoot - Repository root directory to inspect.
   * @param options - Upstream DSH target version and optional service key override.
   * @returns Baseline snapshot.
   */
  captureBaseline(repoRoot: string, options: CollectBaselineOptions = {}): ContractBaseline {
    return collectWorkspaceBaseline(repoRoot, options)
  }

  /**
   * Run upstream DSH rc contract tests between two baselines and audit the verdict.
   * @param baseline - Known-good baseline baseline captured before the upgrade.
   * @param candidate - Candidate baseline built from the upstream DSH rc.
   * @param options - Optional time-bounded waivers and reference time.
   * @returns Contract test report (`passed` true iff zero unwaived breaking findings).
   */
  runContractTests(
    baseline: ContractBaseline,
    candidate: ContractBaseline,
    options: ContractTestOptions = {},
  ): ContractTestReport {
    const report = compareContractBaseline(baseline, candidate, options)
    this.auditLog.append('contract.tested', 'system', `contract tests passed=${String(report.passed)}`, {
      passed: report.passed,
      baselineDsh: report.baselineDsh,
      candidateDsh: report.candidateDsh,
      breakingCount: report.breaking.length,
      waivedCount: report.waived.length,
      warningCount: report.warnings.length,
      breaking: report.breaking.slice(0, 50).map(f => ({ rule: f.rule, subject: f.subject })),
    })
    return report
  }

  /**
   * Check whether one manifest's declared `engines.dsh` range accepts a target upstream DSH version.
   * @param manifestInput - Manifest candidate carrying optional `engines.dsh`.
   * @param targetDshVersion - Target upstream DSH version (for example `0.4.0-rc.2`).
   * @returns `{ compatible, reason }` evaluated with prerelease support.
   */
  checkEngineCompatibility(manifestInput: unknown, targetDshVersion: string): { readonly compatible: boolean; readonly reason: string } {
    const validation = this.validateManifest(manifestInput)
    if (!validation.valid || validation.manifest === undefined) {
      return { compatible: false, reason: 'Manifest is invalid' }
    }
    if (semver.valid(targetDshVersion) === null) {
      return { compatible: false, reason: `Target DSH version is not valid semver: ${targetDshVersion}` }
    }
    const range = validation.manifest.engines?.dsh
    if (range === undefined) {
      return { compatible: true, reason: 'Manifest declares no engines.dsh restriction' }
    }
    const ok = semver.satisfies(targetDshVersion, range, { includePrerelease: true })
    return ok
      ? { compatible: true, reason: `engines.dsh "${range}" accepts ${targetDshVersion}` }
      : { compatible: false, reason: `engines.dsh "${range}" rejects DSH ${targetDshVersion}` }
  }

  /**
   * Start a new canary rollout for an extension subject. An active rollout for the
   * same subject must be rolled back or halted first (never silently overwritten).
   * @param input - Rollout configuration including candidate version and previous version.
   * @returns Persisted rollout record.
   */
  startRollout(input: StartRolloutInput): RolloutRecord {
    if (input.actor.trim() === '' || input.subjectId.trim() === '' || input.candidateVersion.trim() === '') {
      throw new ExtensionTrustError('actor, subjectId and candidateVersion are required for a rollout', 'INVALID_ROLLOUT')
    }
    const percentage = input.percentage ?? 0
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      throw new ExtensionTrustError('Rollout percentage must be a finite number between 0 and 100', 'INVALID_ROLLOUT')
    }
    const id = subjectKeyOf({ kind: input.kind, id: input.subjectId })
    const existing = this.rollouts.get(id)
    if (existing !== undefined && (ACTIVE_STATUSES.includes(existing.status) || existing.status === 'halted')) {
      throw new ExtensionTrustError(`Subject ${id} already has an open rollout; roll back or promote before restarting`, 'ROLL_OUT_EXISTS')
    }
    const timestamp = this.now()
    const record: RolloutRecord = {
      id,
      kind: input.kind,
      subjectId: input.subjectId,
      candidateVersion: input.candidateVersion,
      previousVersion: input.previousVersion ?? null,
      percentage,
      cohort: [...new Set(input.cohort ?? [])],
      status: percentage > 0 ? 'rolling-out' : 'canary',
      revision: 1,
      actor: input.actor,
      reason: input.reason ?? 'rollout started',
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    return this.commitRollout(record, 'rollout.started')
  }

  /**
   * Adjust rollout percentage (0–100) while in canary or rolling-out status.
   * @param id - Rollout id (`<kind>:<subjectId>`).
   * @param percentage - Target cohort percentage.
   * @param actor - Actor performing the change.
   * @param reason - Reason recorded in audit log.
   * @returns Updated rollout record.
   */
  setRolloutPercentage(id: string, percentage: number, actor: string, reason: string = 'rollout percentage updated'): RolloutRecord {
    const existing = this.requireRollout(id)
    if (existing.status !== 'canary' && existing.status !== 'rolling-out') {
      throw new ExtensionTrustError(`Cannot set percentage on rollout in status ${existing.status}`, 'INVALID_ROLLOUT')
    }
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      throw new ExtensionTrustError('Rollout percentage must be between 0 and 100', 'INVALID_ROLLOUT')
    }
    const next: RolloutRecord = {
      ...existing,
      percentage,
      status: percentage > 0 ? 'rolling-out' : 'canary',
      revision: existing.revision + 1,
      actor,
      reason,
      updatedAt: this.now(),
    }
    return this.commitRollout(next, 'rollout.percentage')
  }

  /**
   * Promote a rollout to 100% (candidate served to everyone). Keeps `previousVersion`
   * so one-click rollback remains available after full promotion.
   * @param id - Rollout id.
   * @param actor - Actor performing promotion.
   * @param reason - Promotion reason for audit.
   * @returns Updated rollout record (idempotent when already promoted).
   */
  promoteRollout(id: string, actor: string = 'operator', reason: string = 'promoted to 100%'): RolloutRecord {
    const existing = this.requireRollout(id)
    if (existing.status === 'promoted') return existing
    if (existing.status !== 'canary' && existing.status !== 'rolling-out') {
      throw new ExtensionTrustError(`Cannot promote rollout in status ${existing.status}`, 'INVALID_ROLLOUT')
    }
    const next: RolloutRecord = {
      ...existing,
      status: 'promoted',
      percentage: 100,
      revision: existing.revision + 1,
      actor,
      reason,
      updatedAt: this.now(),
    }
    return this.commitRollout(next, 'rollout.promoted')
  }

  /**
   * One-click rollback: atomically mark the rollout rolled back, persist to disk
   * (fsync + rename) and append to the hash-chained audit log before returning.
   * After return, `rolloutDecision` and `authorize` immediately stop serving the candidate.
   * @param id - Rollout id to roll back.
   * @param actor - Actor triggering rollback (default `operator`).
   * @param reason - Rollback reason for audit (default `one-click rollback`).
   * @returns Rolled-back rollout record.
   */
  rollbackRollout(id: string, actor: string = 'operator', reason: string = 'one-click rollback'): RolloutRecord {
    const existing = this.requireRollout(id)
    const next: RolloutRecord = {
      ...existing,
      status: 'rolled-back',
      percentage: 0,
      revision: existing.revision + 1,
      actor,
      reason,
      updatedAt: this.now(),
    }
    return this.commitRollout(next, 'rollout.rolled_back')
  }

  /**
   * One-click global rollback: roll back every non-terminal rollout in one atomic state write.
   * @param actor - Actor triggering global rollback.
   * @param reason - Reason recorded in the audit log.
   * @returns Updated rollout records (all rolled-back or previously rolled-back records).
   */
  rollbackAll(actor: string = 'operator', reason: string = 'global one-click rollback'): readonly RolloutRecord[] {
    const updated: RolloutRecord[] = []
    const previousMap = new Map(this.rollouts)
    const timestamp = this.now()
    const changedIds: string[] = []
    for (const [key, record] of this.rollouts.entries()) {
      if (record.status === 'rolled-back') {
        updated.push(record)
        continue
      }
      const next: RolloutRecord = {
        ...record,
        status: 'rolled-back',
        percentage: 0,
        revision: record.revision + 1,
        actor,
        reason,
        updatedAt: timestamp,
      }
      this.rollouts.set(key, next)
      updated.push(next)
      changedIds.push(key)
    }
    try {
      this.persistRolloutState()
      this.auditLog.append('rollout.rollback_all', actor, reason, { count: changedIds.length, ids: changedIds.sort() })
    } catch (error) {
      for (const [key, value] of previousMap) this.rollouts.set(key, value)
      throw error
    }
    return updated.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Halt a rollout immediately (`rolloutDecision` returns `allowed: false` for all traffic).
   * @param id - Rollout id to halt.
   * @param actor - Actor triggering halt.
   * @param reason - Halt reason for audit.
   * @returns Halted rollout record.
   */
  haltRollout(id: string, actor: string = 'operator', reason: string = 'emergency halt'): RolloutRecord {
    const existing = this.requireRollout(id)
    const next: RolloutRecord = {
      ...existing,
      status: 'halted',
      revision: existing.revision + 1,
      actor,
      reason,
      updatedAt: this.now(),
    }
    return this.commitRollout(next, 'rollout.halted')
  }

  /**
   * Resolve the serving decision for one subject and stickiness bucket key
   * (for example tenant id, user id or session id). Bucketless callers outside
   * the explicit cohort never flip randomly into a partial canary.
   * @param kind - Extension subject kind.
   * @param subjectId - Extension subject id.
   * @param bucketKey - Optional stable bucketing key for deterministic cohort assignment.
   * @returns Deterministic serving decision.
   */
  rolloutDecision(kind: StartRolloutInput['kind'], subjectId: string, bucketKey?: string): RolloutDecision {
    const id = subjectKeyOf({ kind, id: subjectId })
    const record = this.rollouts.get(id)
    if (record === undefined) {
      return { id, serveCandidate: false, allowed: true, version: null, status: 'none', reason: 'no-rollout-configured', revision: 0 }
    }
    if (record.status === 'halted') {
      return { id, serveCandidate: false, allowed: false, version: null, status: 'halted', reason: 'rollout halted', revision: record.revision }
    }
    if (record.status === 'rolled-back') {
      return {
        id,
        serveCandidate: false,
        allowed: record.previousVersion !== null,
        version: record.previousVersion,
        status: 'rolled-back',
        reason: 'candidate rolled back to previousVersion',
        revision: record.revision,
      }
    }
    if (record.status === 'promoted') {
      return {
        id,
        serveCandidate: true,
        allowed: true,
        version: record.candidateVersion,
        status: 'promoted',
        reason: 'fully promoted',
        revision: record.revision,
      }
    }
    const inExplicitCohort = bucketKey !== undefined && record.cohort.includes(bucketKey)
    const inPercentBucket = bucketKey !== undefined
      && hashBucketInPercent(id, bucketKey, record.percentage)
    const serveCandidate = inExplicitCohort || inPercentBucket
    let reason: string
    if (inExplicitCohort) reason = 'explicit cohort'
    else if (inPercentBucket) reason = 'percentage bucket hit'
    else if (bucketKey === undefined) reason = 'bucket key required for canary'
    else reason = 'outside canary cohort'
    return {
      id,
      serveCandidate,
      allowed: true,
      version: serveCandidate ? record.candidateVersion : record.previousVersion,
      status: record.status,
      reason,
      revision: record.revision,
    }
  }

  /**
   * Read a rollout record by id if present.
   * @param id - Rollout id.
   * @returns Rollout record or undefined.
   */
  getRollout(id: string): RolloutRecord | undefined {
    return this.rollouts.get(id)
  }

  /**
   * List all known rollout records sorted by id.
   * @returns Sorted rollout records.
   */
  listRollouts(): readonly RolloutRecord[] {
    return [...this.rollouts.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Return recorded audit entries in chain order.
   * @returns Immutable array of hash-chained audit entries.
   */
  auditEntries(): readonly AuditEntry[] {
    return this.auditLog.list()
  }

  /**
   * Verify the hash chain of the persisted audit log.
   * @returns Chain integrity report (`ok`, `length`, `firstBadSeq`).
   */
  verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    return this.auditLog.verify()
  }
}

export default ExtensionTrustService
