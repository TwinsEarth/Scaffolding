import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AgentOsError, isRecord, localDayKey, toIso } from '@deepseek-ai/dsh-agentos-core'

/**
 * Network actions subject to explicit NetworkConsent whitelisting.
 */
export type NetworkAction = 'publish-task' | 'claim-task' | 'offer-task' | 'send-progress' | 'submit-result' | 'cast-vote' | 'vote-request' | 'receive-task' | 'send-files' | 'discover-peers'

/**
 * Persisted NetworkConsent state (Decision 4: default disabled).
 */
export interface NetworkConsentConfig {
  readonly enabled: boolean
  readonly allowedActions: string[]
  readonly perTaskCreditLimit: number
  readonly dailyCreditLimit: number
  readonly capabilityWhitelist: string[]
  readonly maxParallelTasks: number
  readonly expiresAt: string | undefined
  readonly consentedAt: string | undefined
}

interface PersistedConsentFile {
  readonly schemaVersion: 1
  readonly consent: NetworkConsentConfig
  readonly dayKey: string
  readonly dailyCreditsUsed: number
}

function defaultConsent(): NetworkConsentConfig {
  return {
    enabled: false,
    allowedActions: [],
    perTaskCreditLimit: 0,
    dailyCreditLimit: 0,
    capabilityWhitelist: [],
    maxParallelTasks: 0,
    expiresAt: undefined,
    consentedAt: undefined,
  }
}

/**
  * NetworkConsent manager (Decision 4). Starts `enabled: false` and can ONLY be activated by an explicit call supplying credit
  * quotas, capability whitelist, allowed actions, and a finite future expiry time.
 */
export class NetworkConsentStore {
  private readonly filePath: string
  private readonly now: () => number
  private config: NetworkConsentConfig
  private dayKey: string
  private dailyCreditsUsed = 0

  /**
   * Load consent state from `<dataDir>/network-consent.json` (missing/corrupt file resets to safe default disabled).
   * @param dataDir - directory holding network consent state (must be sandbox/tmp owned by caller).
   * @param now - clock override for tests.
   */
  constructor(dataDir: string, now?: () => number) {
    this.now = now ?? (() => Date.now())
    this.filePath = join(dataDir, 'network-consent.json')
    this.config = defaultConsent()
    this.dayKey = localDayKey(this.now())
    if (existsSync(this.filePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
        if (isRecord(parsed) && isRecord(parsed['consent'])) {
          const c = parsed['consent']
          const loaded: NetworkConsentConfig = {
            enabled: c['enabled'] === true,
            allowedActions: Array.isArray(c['allowedActions']) ? c['allowedActions'].map(String) : [],
            perTaskCreditLimit: Number(c['perTaskCreditLimit'] ?? 0),
            dailyCreditLimit: Number(c['dailyCreditLimit'] ?? 0),
            capabilityWhitelist: Array.isArray(c['capabilityWhitelist']) ? c['capabilityWhitelist'].map(String) : [],
            maxParallelTasks: Number(c['maxParallelTasks'] ?? 0),
            expiresAt: typeof c['expiresAt'] === 'string' ? c['expiresAt'] : undefined,
            consentedAt: typeof c['consentedAt'] === 'string' ? c['consentedAt'] : undefined,
          }
          this.config = loaded
          this.dayKey = typeof parsed['dayKey'] === 'string' ? parsed['dayKey'] : this.dayKey
          this.dailyCreditsUsed = Number(parsed['dailyCreditsUsed'] ?? 0)
        }
      } catch (_error) {
        // Corrupt consent file fails closed to disabled consent and persists that safe default.
        this.config = defaultConsent()
        this.persist()
      }
    }
    this.rollDayIfNeeded()
  }

  /**
   * Read current consent configuration and runtime usage counters.
   * @returns current consent snapshot with `active` boolean and remaining daily credits.
   */
  getState(): NetworkConsentConfig & { active: boolean; dailyCreditsUsed: number; remainingDailyCredits: number } {
    this.rollDayIfNeeded()
    const active = this.isActive()
    return {
      ...this.config,
      active,
      dailyCreditsUsed: this.dailyCreditsUsed,
      remainingDailyCredits: Math.max(0, this.config.dailyCreditLimit - this.dailyCreditsUsed),
    }
  }

  /**
    * Explicitly enable cross-user network consent. Fails unless all required quotas, whitelist entries, allowed actions, and future
    * expiry are provided.
   * @param settings - explicit consent limits supplied by the user.
   * @returns persisted enabled consent.
   */
  enable(settings: {
    readonly allowedActions: readonly string[]
    readonly perTaskCreditLimit: number
    readonly dailyCreditLimit: number
    readonly capabilityWhitelist: readonly string[]
    readonly maxParallelTasks: number
    readonly expiresAt: string
  }): NetworkConsentConfig {
    if (
      settings.allowedActions.length === 0
      || settings.capabilityWhitelist.length === 0
      || !Number.isFinite(settings.perTaskCreditLimit) || settings.perTaskCreditLimit <= 0
      || !Number.isFinite(settings.dailyCreditLimit) || settings.dailyCreditLimit <= 0
      || !Number.isFinite(settings.maxParallelTasks) || settings.maxParallelTasks <= 0
      || !settings.expiresAt
    ) {
      throw new AgentOsError('AGENTOS_NETWORK_CONSENT_INVALID', '开启跨用户网络必须显式设置额度、能力白名单、允许动作和有效期（Decision 4）')
    }
    const expiryMs = Date.parse(settings.expiresAt)
    if (!Number.isFinite(expiryMs) || expiryMs <= this.now()) {
      throw new AgentOsError('AGENTOS_NETWORK_CONSENT_INVALID', 'expiresAt 必须是未来的有效时间')
    }
    this.config = {
      enabled: true,
      allowedActions: [...settings.allowedActions],
      perTaskCreditLimit: settings.perTaskCreditLimit,
      dailyCreditLimit: settings.dailyCreditLimit,
      capabilityWhitelist: [...settings.capabilityWhitelist],
      maxParallelTasks: settings.maxParallelTasks,
      expiresAt: settings.expiresAt,
      consentedAt: toIso(this.now()),
    }
    this.dailyCreditsUsed = 0
    this.dayKey = localDayKey(this.now())
    this.persist()
    return this.config
  }

  /**
   * Immediately disable cross-user network access.
   * @returns the network consent store.disable result.
   */
  disable(): NetworkConsentConfig {
    this.config = { ...this.config, enabled: false }
    this.persist()
    return this.config
  }

  /**
   * Check whether NetworkConsent is currently active (enabled and not expired).
   * @returns true iff enabled and within validity window.
   */
  isActive(): boolean {
    this.rollDayIfNeeded()
    if (!this.config.enabled || this.config.expiresAt === undefined) return false
    return Date.parse(this.config.expiresAt) > this.now()
  }

  /**
   * Assert a network action is covered by active consent, quotas, and capability whitelist.
   * @param action - action being attempted.
   * @param credits - credits spent/earned on this operation.
   * @param options - optional capability tag and current parallel task count.
   */
  assertAllowed(action: NetworkAction, credits = 0, options: { capability?: string; activeParallelCount?: number } = {}): void {
    this.rollDayIfNeeded()
    if (!this.isActive()) {
      throw new AgentOsError('AGENTOS_NETWORK_CONSENT_REQUIRED', '跨用户网络未开启或授权已过期，需在首次设置中显式开启并设额度（Decision 4）')
    }
    if (!this.config.allowedActions.includes(action)) {
      throw new AgentOsError('AGENTOS_NETWORK_ACTION_FORBIDDEN', `动作 ${action} 不在 NetworkConsent.allowedActions 内`, { action })
    }
    if (options.capability !== undefined && !this.config.capabilityWhitelist.includes(options.capability)) {
      throw new AgentOsError('AGENTOS_NETWORK_CAPABILITY_FORBIDDEN', `能力 ${options.capability} 不在 NetworkConsent 白名单内`, { capability: options.capability })
    }
    if (credits > this.config.perTaskCreditLimit) {
      throw new AgentOsError('AGENTOS_NETWORK_QUOTA_EXCEEDED', `单任务积分 ${String(credits)} 超过额度 ${String(this.config.perTaskCreditLimit)}`)
    }
    if (this.dailyCreditsUsed + Math.max(0, credits) > this.config.dailyCreditLimit) {
      throw new AgentOsError('AGENTOS_NETWORK_QUOTA_EXCEEDED', `当日网络积分累计将超过额度 ${String(this.config.dailyCreditLimit)}`)
    }
    if (options.activeParallelCount !== undefined && options.activeParallelCount > this.config.maxParallelTasks) {
      throw new AgentOsError('AGENTOS_NETWORK_QUOTA_EXCEEDED', `并发任务数超过上限 ${String(this.config.maxParallelTasks)}`)
    }
  }

  /**
   * Account network credits used on a completed/authorized operation.
   * @param credits - non-negative credits consumed against daily limit.
   */
  recordCredits(credits: number): void {
    this.rollDayIfNeeded()
    this.dailyCreditsUsed += Math.max(0, credits)
    this.persist()
  }

  private rollDayIfNeeded(): void {
    const today = localDayKey(this.now())
    if (today !== this.dayKey) {
      this.dayKey = today
      this.dailyCreditsUsed = 0
      this.persist()
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const file: PersistedConsentFile = {
      schemaVersion: 1,
      consent: this.config,
      dayKey: this.dayKey,
      dailyCreditsUsed: this.dailyCreditsUsed,
    }
    const tmp = `${this.filePath}.${String(process.pid)}.tmp`
    writeFileSync(tmp, JSON.stringify(file, null, 2), 'utf8')
    renameSync(tmp, this.filePath)
  }
}
