/**
 * Normal-session token budget policy (v3.4.6 Beta P0-3): optional adapter that
 * extends the AgentOS Token budget semantics (per-task and per-day token caps)
 * from AgentUniverse sessions to ordinary Scaffold sessions.
 *
 * @module @deepseek-ai/dsh-agentos-token/normal-session-budget
 */

/** Configuration for ordinary-session token accounting. */
export interface NormalSessionTokenBudgetConfig {
  /** Per-session (task) token cap. */
  readonly taskLimit: number
  /** Per-day token cap shared across ordinary sessions. */
  readonly dailyLimit: number
  /** Warning thresholds, default `[0.7, 0.9]`. */
  readonly warnThresholds?: readonly [number, number]
  /** Tokens reserved for the next response (subtracted from task pressure), default 0. */
  readonly outputReserve?: number
}

/** Default normal-session budget mirrors the AgentOS Token defaults. */
export const DEFAULT_NORMAL_SESSION_TOKEN_BUDGET: Required<NormalSessionTokenBudgetConfig> = {
  taskLimit: 1_000_000,
  dailyLimit: 10_000_000,
  warnThresholds: [0.7, 0.9],
  outputReserve: 0,
}

/** Decision returned before a model call. */
export interface NormalSessionBudgetDecision {
  readonly kind: 'allow' | 'warn' | 'block'
  readonly allowed: boolean
  readonly code: string
  readonly pressure: number
  readonly taskUsed: number
  readonly taskLimit: number
  readonly dailyUsed: number
  readonly dailyLimit: number
  readonly reason: string
}

/** Provider-reported usage settled after a call. */
export interface NormalSessionTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
}

/**
 * In-memory per-task/per-day token budget for ordinary sessions.
 * Callers persist their own session ledger; this class only computes the policy decision.
 */
export class NormalSessionTokenBudget {
  /**
   * Effective token-budget configuration.
   */
  readonly config: Required<NormalSessionTokenBudgetConfig>
  private readonly now: () => number
  private dayKey = ''
  private dailyUsed = 0
  private readonly sessionUsed = new Map<string, number>()

  constructor(config: Partial<NormalSessionTokenBudgetConfig> = {}, now: () => number = Date.now) {
    this.config = { ...DEFAULT_NORMAL_SESSION_TOKEN_BUDGET, ...config }
    this.now = now
    this.rollDay()
  }

  private dateKey(): string {
    const date = new Date(this.now())
    const year = date.getUTCFullYear()
    const month = String(date.getUTCMonth() + 1).padStart(2, '0')
    const day = String(date.getUTCDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  private rollDay(): void {
    const key = this.dateKey()
    if (key !== this.dayKey) {
      this.dayKey = key
      this.dailyUsed = 0
    }
  }

  /**
   * Current per-session and per-day usage snapshot.
   * @param sessionId - Session identifier.
   * @returns The resulting value.
   */
  snapshot(sessionId: string): { readonly taskUsed: number; readonly dailyUsed: number; readonly dayKey: string } {
    this.rollDay()
    return { taskUsed: this.sessionUsed.get(sessionId) ?? 0, dailyUsed: this.dailyUsed, dayKey: this.dayKey }
  }

  /**
   * Evaluate whether another call fits the budget.
   * @param sessionId - ordinary session id.
   * @param estimatedCallTokens - estimated tokens for the upcoming call.
   * @returns allow/warn/block decision.
   */
  check(sessionId: string, estimatedCallTokens = 0): NormalSessionBudgetDecision {
    this.rollDay()
    const taskUsed = this.sessionUsed.get(sessionId) ?? 0
    const projectedTask = taskUsed + Math.max(0, Math.ceil(estimatedCallTokens))
    const projectedDaily = this.dailyUsed + Math.max(0, Math.ceil(estimatedCallTokens))
    const taskLimit = this.config.taskLimit
    const dailyLimit = this.config.dailyLimit
    const warn = this.config.warnThresholds
    const availableTask = Math.max(1, taskLimit - this.config.outputReserve)
    const pressure = Math.max(projectedTask / availableTask, projectedDaily / dailyLimit)
    if (projectedTask > taskLimit || projectedDaily > dailyLimit) {
      const reason = projectedTask > taskLimit
        ? `ordinary session token task limit exceeded (${projectedTask}/${taskLimit})`
        : `ordinary session token daily limit exceeded (${projectedDaily}/${dailyLimit})`
      return {
        kind: 'block', allowed: false, code: 'AGENTOS_TOKEN_BUDGET_EXCEEDED', pressure,
        taskUsed, taskLimit, dailyUsed: this.dailyUsed, dailyLimit, reason,
      }
    }
    if (pressure >= warn[1] || pressure >= warn[0]) {
      return {
        kind: 'warn', allowed: true, code: 'AGENTOS_TOKEN_BUDGET_WARNING', pressure,
        taskUsed, taskLimit, dailyUsed: this.dailyUsed, dailyLimit,
        reason: `ordinary session token budget at ${(pressure * 100).toFixed(0)}%`,
      }
    }
    return {
      kind: 'allow', allowed: true, code: 'OK', pressure,
      taskUsed, taskLimit, dailyUsed: this.dailyUsed, dailyLimit, reason: 'within ordinary-session token budget',
    }
  }

  /**
   * Settle provider-reported usage after a completed call (no double counting across resume).
   * @param sessionId - Session identifier.
   * @param usage - Token usage of the call.
   */
  settle(sessionId: string, usage: NormalSessionTokenUsage): void {
    this.rollDay()
    const input = Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0
    const output = Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0
    const total = Number.isFinite(usage.totalTokens) && (usage.totalTokens ?? 0) >= input + output
      ? usage.totalTokens as number
      : input + output
    if (total <= 0) return
    this.sessionUsed.set(sessionId, (this.sessionUsed.get(sessionId) ?? 0) + total)
    this.dailyUsed += total
  }

  /**
   * Forget one finished session's task counter (day counter remains).
   * @param sessionId - Session identifier.
   */
  resetSession(sessionId: string): void {
    this.sessionUsed.delete(sessionId)
  }
}
