import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AgentOsError,
  DEFAULT_DAILY_TOKEN_LIMIT,
  DEFAULT_MODEL_NAME,
  DEFAULT_MODEL_PROVIDER,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  DEFAULT_TASK_TOKEN_LIMIT,
  canonicalJson,
  isRecord,
  sha256Hex,
  toIso,
} from '@deepseek-ai/dsh-agentos-core'

/**
 * Token intelligence operating mode.
 */
export type TokenMode = 'economy' | 'balanced' | 'performance'

/**
 * User-confirmable Token intelligence configuration.
 */
export interface TokenPolicyConfig {
  readonly mode: TokenMode
  readonly dailyLimit: number
  readonly taskLimit: number
  readonly outputReserve: number
  readonly warnThresholds: readonly [number, number]
  readonly compactThreshold: number
  readonly allowModelUpgrade: boolean
  readonly defaultProvider: string
  readonly defaultModel: string
  readonly escalationMinBenefit: number
}

/**
 * Confirmed Decision-1 defaults (10,000,000 daily, 1,000,000 per task, Flash only, upgrade off).
 */
export const DEFAULT_TOKEN_POLICY_CONFIG: TokenPolicyConfig = {
  mode: 'balanced',
  dailyLimit: DEFAULT_DAILY_TOKEN_LIMIT,
  taskLimit: DEFAULT_TASK_TOKEN_LIMIT,
  outputReserve: DEFAULT_OUTPUT_RESERVE_TOKENS,
  warnThresholds: [0.7, 0.9],
  compactThreshold: 0.7,
  allowModelUpgrade: false,
  defaultProvider: DEFAULT_MODEL_PROVIDER,
  defaultModel: DEFAULT_MODEL_NAME,
  escalationMinBenefit: 2.0,
}

/**
 * Lifecycle state of Token policy confirmation.
 */
export type TokenPolicyState = 'unconfigured' | 'confirmed'

/**
 * Persisted policy record with version, confirmation time, and integrity hash.
 */
export interface TokenPolicyRecord {
  readonly schemaVersion: 1
  readonly setupVersion: 1
  readonly state: TokenPolicyState
  readonly config: TokenPolicyConfig
  readonly confirmedAt: string | undefined
  readonly configHash: string | undefined
  readonly pendingDraft: TokenPolicyConfig | undefined
  readonly updatedAt: string
}

/** Validate and normalize a policy config patch into a full config. */
function normalizeConfig(base: TokenPolicyConfig, patch: Partial<TokenPolicyConfig>): TokenPolicyConfig {
  const merged: TokenPolicyConfig = {
    mode: patch.mode ?? base.mode,
    dailyLimit: patch.dailyLimit ?? base.dailyLimit,
    taskLimit: patch.taskLimit ?? base.taskLimit,
    outputReserve: patch.outputReserve ?? base.outputReserve,
    warnThresholds: patch.warnThresholds ?? base.warnThresholds,
    compactThreshold: patch.compactThreshold ?? base.compactThreshold,
    allowModelUpgrade: patch.allowModelUpgrade ?? base.allowModelUpgrade,
    defaultProvider: patch.defaultProvider ?? base.defaultProvider,
    defaultModel: patch.defaultModel ?? base.defaultModel,
    escalationMinBenefit: patch.escalationMinBenefit ?? base.escalationMinBenefit,
  }
  assertValidConfig(merged)
  return merged
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Assert that a candidate Token policy config is well-formed and within bounds.
 * @param config - candidate configuration.
 * @returns nothing; throws `AgentOsError` on invalid fields.
 */
export function assertValidConfig(config: TokenPolicyConfig): void {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime validation rejects out-of-union config values from JS callers
  if (config.mode !== 'economy' && config.mode !== 'balanced' && config.mode !== 'performance') {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', `Invalid Token mode: ${String(config.mode)}`)
  }
  if (!isPositiveInt(config.dailyLimit) || !isPositiveInt(config.taskLimit)) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'Daily and per-task token limits must be positive safe integers')
  }
  if (!Number.isSafeInteger(config.outputReserve) || config.outputReserve < 0) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'outputReserve must be a non-negative integer')
  }
  const [w1, w2] = config.warnThresholds
  if (!(w1 > 0 && w1 < w2 && w2 <= 1)) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'warnThresholds must satisfy 0 < low < high <= 1')
  }
  if (!(config.compactThreshold > 0 && config.compactThreshold <= 1)) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'compactThreshold must be in (0, 1]')
  }
  if (typeof config.allowModelUpgrade !== 'boolean') {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'allowModelUpgrade must be a boolean')
  }
  if (config.defaultProvider.trim().length === 0 || config.defaultModel.trim().length === 0) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'defaultProvider and defaultModel must be non-empty')
  }
  if (!(config.escalationMinBenefit >= 1) || !Number.isFinite(config.escalationMinBenefit)) {
    throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', 'escalationMinBenefit must be a finite number >= 1')
  }
}

/**
 * Compute the policy config hash used for confirmation integrity checks.
 * @param config - confirmed policy config.
 * @returns lowercase SHA-256 hex.
 */
export function computeConfigHash(config: TokenPolicyConfig): string {
  return sha256Hex(canonicalJson(config))
}

/**
  * Determine whether moving from `current` to `next` is a policy escalation requiring explicit human re-confirmation (Decision 1,
  * section 7.3 item 4).
 * @param current - currently confirmed config.
 * @param next - proposed config.
 * @returns true when daily/task budget rises or model upgrade is turned on.
 */
export function requiresReconfirmation(current: TokenPolicyConfig, next: TokenPolicyConfig): boolean {
  return next.dailyLimit > current.dailyLimit
    || next.taskLimit > current.taskLimit
    || (next.allowModelUpgrade && !current.allowModelUpgrade)
}

/**
 * TokenPolicyStoreOptions type contract.
 */
export interface TokenPolicyStoreOptions {
  /** File path of the JSON store; omit for memory-only operation. */
  readonly filePath?: string
  /** Clock override for deterministic tests. */
  readonly now?: () => number
  /** Observer invoked after every state transition (for audit logging). */
  readonly onTransition?: (kind: string, detail: Record<string, unknown>) => void
}

function unconfiguredRecord(config: TokenPolicyConfig, nowMs: number): TokenPolicyRecord {
  return {
    schemaVersion: 1,
    setupVersion: 1,
    state: 'unconfigured',
    config,
    confirmedAt: undefined,
    configHash: undefined,
    pendingDraft: undefined,
    updatedAt: toIso(nowMs),
  }
}

function parseStoredRecord(text: string): TokenPolicyRecord | undefined {
  try {
    const raw: unknown = JSON.parse(text)
    if (!isRecord(raw) || raw['schemaVersion'] !== 1 || raw['setupVersion'] !== 1) return undefined
    const configRaw = raw['config']
    if (!isRecord(configRaw)) return undefined
    const config = normalizeConfig(DEFAULT_TOKEN_POLICY_CONFIG, configRaw)
    const state = raw['state']
    const confirmedAt = typeof raw['confirmedAt'] === 'string' ? raw['confirmedAt'] : undefined
    const configHash = typeof raw['configHash'] === 'string' ? raw['configHash'] : undefined
    if (state === 'confirmed') {
      if (confirmedAt === undefined || configHash !== computeConfigHash(config)) return undefined
      return {
        schemaVersion: 1,
        setupVersion: 1,
        state: 'confirmed',
        config,
        confirmedAt,
        configHash,
        pendingDraft: undefined,
        updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : confirmedAt,
      }
    }
    if (state === 'unconfigured') {
      return unconfiguredRecord(config, Date.now())
    }
    return undefined
  } catch (_error) {
    // Corrupted JSON must fall back to unconfigured (section 7.3 item 5).
    return undefined
  }
}

/**
  * Persistent Token policy store with human-first confirmation semantics: defaults are never silently confirmed; escalation requires
  * re-confirmation; corrupted or incompatible files revert to `unconfigured`.
 */
export class TokenPolicyStore {
  private readonly filePath: string | undefined
  private readonly now: () => number
  private readonly onTransition: (kind: string, detail: Record<string, unknown>) => void
  private record: TokenPolicyRecord

  /**
   * Load an existing policy file or initialize to `unconfigured`.
   * @param options - persistence path and clock/audit hooks.
   */
  constructor(options: TokenPolicyStoreOptions = {}) {
    this.filePath = options.filePath
    this.now = options.now ?? (() => Date.now())
    this.onTransition = options.onTransition ?? (() => {})
    const nowMs = this.now()
    let initial = unconfiguredRecord(DEFAULT_TOKEN_POLICY_CONFIG, nowMs)
    if (this.filePath !== undefined && existsSync(this.filePath)) {
      const loaded = parseStoredRecord(readFileSync(this.filePath, 'utf8'))
      if (loaded !== undefined) {
        initial = { ...loaded, updatedAt: toIso(nowMs) }
      } else {
        this.onTransition('token-policy.reset-unconfigured', { reason: 'corrupted-or-incompatible-file' })
      }
    }
    this.record = initial
    this.persist()
  }

  /**
   * Current immutable policy snapshot.
   */
  get snapshot(): TokenPolicyRecord {
    return structuredClone(this.record)
  }

  /**
   * Whether Token intelligence is human-confirmed and hash-consistent.
   * @returns the token policy store.is confirmed result.
   */
  isConfirmed(): boolean {
    if (this.record.state !== 'confirmed' || this.record.configHash === undefined) return false
    return computeConfigHash(this.record.config) === this.record.configHash
  }

  /**
   * Require confirmed Token settings before any main-agent model request or universe entry.
   * @returns the confirmed config.
   * @throws `AgentOsError` with code `AGENTOS_TOKEN_UNCONFIGURED` when unconfirmed.
   */
  requireConfirmed(): TokenPolicyConfig {
    if (!this.isConfirmed()) {
      throw new AgentOsError(
        'AGENTOS_TOKEN_UNCONFIGURED',
        'Token 智能尚未人工确认（首次使用必须设置并确认），主 Agent 模型请求已阻断。',
      )
    }
    return this.record.config
  }

  /**
    * Apply settings changes without confirming escalations. Non-escalating edits on a confirmed policy stay confirmed; raising
    * budgets or enabling model upgrade drops the policy back to `unconfigured` until `confirm()` is called.
   * @param patch - partial policy fields.
   * @returns updated record snapshot.
   */
  updateSettings(patch: Partial<TokenPolicyConfig>): TokenPolicyRecord {
    const baseForDraft = this.record.pendingDraft ?? this.record.config
    const nextConfig = normalizeConfig(baseForDraft, patch)
    const nowMs = this.now()
    if (this.record.state === 'confirmed' && this.isConfirmed()) {
      if (requiresReconfirmation(this.record.config, nextConfig)) {
        this.record = {
          ...unconfiguredRecord(nextConfig, nowMs),
          pendingDraft: nextConfig,
        }
        this.onTransition('token-policy.reconfirmation-required', {
          dailyLimit: nextConfig.dailyLimit,
          taskLimit: nextConfig.taskLimit,
          allowModelUpgrade: nextConfig.allowModelUpgrade,
        })
      } else {
        this.record = {
          ...this.record,
          config: nextConfig,
          configHash: computeConfigHash(nextConfig),
          pendingDraft: undefined,
          updatedAt: toIso(nowMs),
        }
        this.onTransition('token-policy.updated-tightened', { configHash: this.record.configHash })
      }
    } else {
      this.record = {
        ...unconfiguredRecord(nextConfig, nowMs),
        pendingDraft: nextConfig,
      }
      this.onTransition('token-policy.draft-updated', { confirmed: false })
    }
    this.persist()
    return this.snapshot
  }

  /**
    * Human confirmation action (`确认并启用 Token 智能`): applies patch (or the pending draft) and stamps `confirmedAt`, `configHash`,
    * `setupVersion: 1`.
   * @param patch - optional final edits applied right before confirmation.
   * @returns confirmed record snapshot.
   */
  confirm(patch: Partial<TokenPolicyConfig> = {}): TokenPolicyRecord {
    const base = this.record.pendingDraft ?? this.record.config
    const config = normalizeConfig(base, patch)
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    this.record = {
      schemaVersion: 1,
      setupVersion: 1,
      state: 'confirmed',
      config,
      confirmedAt: nowIso,
      configHash: computeConfigHash(config),
      pendingDraft: undefined,
      updatedAt: nowIso,
    }
    this.persist()
    this.onTransition('token-policy.confirmed', {
      confirmedAt: nowIso,
      configHash: this.record.configHash,
      dailyLimit: config.dailyLimit,
      taskLimit: config.taskLimit,
      allowModelUpgrade: config.allowModelUpgrade,
    })
    return this.snapshot
  }

  private persist(): void {
    if (this.filePath === undefined) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tempPath, `${JSON.stringify(this.record, null, 2)}\n`, 'utf8')
    renameSync(tempPath, this.filePath)
  }
}
