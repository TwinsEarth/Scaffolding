import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  AgentOsError,
  DEFAULT_MODEL_NAME,
  DEFAULT_MODEL_PROVIDER,
  type AuditLedger,
  isRecord,
  toIso,
} from '@deepseek-ai/dsh-agentos-core'
import { type TokenPolicyConfig, TokenPolicyStore } from './policy.ts'
import { TokenLedger, type BudgetAccount } from './ledger.ts'
import { ModelRouter } from './model-router.ts'
import { type Compactor, createDeterministicCompactor, heuristicEstimateTokens } from './compactor.ts'

/**
 * The five TokenGate decisions from design section 7.2.
 */
export type TokenGateKind = 'allow' | 'compact' | 'route-down' | 'block-ask-user' | 'hard-stop'

/**
 * Recoverable checkpoint persisted whenever budget limits block model calls.
 */
export interface TokenCheckpoint {
  readonly budgetId: string
  readonly completed: readonly string[]
  readonly pending: readonly string[]
  readonly nextStep: string
  readonly taskUsed: number
  readonly taskLimit: number
  readonly dailyUsed: number
  readonly dailyLimit: number
  readonly createdAt: string
}

/**
 * Full TokenGate decision before any network request is issued.
 */
export interface TokenGateDecision {
  readonly kind: TokenGateKind
  readonly allowed: boolean
  readonly code: string
  readonly provider: string
  readonly model: string
  readonly compacted: boolean
  readonly upgraded: boolean
  readonly pressure: number
  readonly estimatedInput: number
  readonly estimatedCall: number
  readonly taskUsed: number
  readonly taskLimit: number
  readonly remainingTask: number
  readonly dailyUsed: number
  readonly dailyLimit: number
  readonly reason: string
  readonly checkpoint?: TokenCheckpoint
}

/**
 * Request evaluated before an LLM call.
 */
export interface TokenCallRequest {
  readonly budgetId: string
  readonly messages: readonly unknown[]
  readonly requestedProvider?: string | undefined
  readonly requestedModel?: string | undefined
  readonly benefitScore?: number | undefined
  readonly contextPressure?: number | undefined
  readonly preserve?: {
    readonly constraints: readonly string[]
    readonly acceptanceCriteria: readonly string[]
    readonly pendingSteps: readonly string[]
  }
  readonly checkpointContext?: {
    readonly completed: readonly string[]
    readonly pending: readonly string[]
    readonly nextStep: string
  }
}

/**
 * Approved call carrying the reservation to settle with real usage afterwards.
 */
export interface AuthorizedTokenCall {
  readonly decision: TokenGateDecision & { readonly kind: 'allow' | 'compact' | 'route-down' }
  readonly reservationId: string
  readonly messages: unknown[]
}

/**
 * Provider usage reported on the `usage` stream chunk.
 */
export interface ProviderTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * Estimate calibration diagnostics (rolling window up to 20 provider-usage samples).
 */
export interface CalibrationStatus {
  readonly sampleCount: number
  readonly samplesOver20Percent: number
  readonly calibrationFactor: number
  readonly recalibrated: boolean
}

/**
 * TokenIntelligenceOptions type contract.
 */
export interface TokenIntelligenceOptions {
  readonly policyStore: TokenPolicyStore
  readonly ledger?: TokenLedger
  readonly audit?: AuditLedger
  readonly estimate?: (messages: readonly unknown[]) => number
  readonly compactor?: Compactor
  readonly now?: () => number
  readonly stateDirectory?: string
}

/**
 * Deterministic plan assignment for one mission sub-task.
 */
export interface TokenPlanAssignment {
  readonly taskId: string
  readonly budgetId: string
  readonly estimatedTokens: number
  readonly allocatedTokens: number
  readonly feasible: boolean
}

/**
 * Mission token budget plan.
 */
export interface TokenBudgetPlan {
  readonly missionId: string
  readonly provider: string
  readonly model: string
  readonly dailyLimit: number
  readonly dailyRemaining: number
  readonly totalRequested: number
  readonly totalAllocated: number
  readonly withinBudget: boolean
  readonly assignments: TokenPlanAssignment[]
}

/**
 * Token Intelligence orchestrator (Decision 1 + design section 7):
 *
 * - human-confirmed daily 10,000,000 / task 1,000,000 budgets;
 * - fixed `deepseek-official` / `deepseek-flash` by default, `allowModelUpgrade: false`;
 * - strict five-step gate order from section 7.4;
 * - reservation/settlement/release accounting, checkpoints, usage reconciliation, and >20% rolling-window estimate calibration;
 * - deterministic local compaction preserving constraints and acceptance criteria.
 */
export class TokenIntelligence {
  /**
   * TokenIntelligence.policyStore contract.
   */
  readonly policyStore: TokenPolicyStore
  /**
   * TokenIntelligence.ledger contract.
   */
  readonly ledger: TokenLedger
  /**
   * TokenIntelligence.router contract.
   */
  readonly router = new ModelRouter()
  private readonly audit: AuditLedger | undefined
  private readonly baseEstimate: (messages: readonly unknown[]) => number
  private readonly compactor: Compactor
  private readonly now: () => number
  private readonly checkpointFile: string | undefined
  private readonly checkpoints = new Map<string, TokenCheckpoint>()
  private readonly inFlightEstimatedInput = new Map<string, number>()
  private readonly samples: { estimatedInput: number; actualInput: number }[] = []
  private calibrationFactor = 1
  private recalibrated = false

  /**
   * Construct TokenIntelligence from policy store and optional audit/ledger hooks.
   * @param options - collaborators and persistence paths.
   */
  constructor(options: TokenIntelligenceOptions) {
    this.policyStore = options.policyStore
    this.ledger = options.ledger ?? new TokenLedger(this.policyStore.snapshot.config.dailyLimit, options.now?.() ?? Date.now())
    this.audit = options.audit
    this.baseEstimate = options.estimate ?? heuristicEstimateTokens
    this.compactor = options.compactor ?? createDeterministicCompactor()
    this.now = options.now ?? (() => Date.now())
    this.checkpointFile = options.stateDirectory !== undefined
      ? join(options.stateDirectory, 'token-checkpoints.json')
      : undefined
    this.ledger.setDailyLimit(this.policyStore.snapshot.config.dailyLimit)
    this.loadCheckpoints()
  }

  /**
   * Whether Token intelligence has passed human confirmation.
   * @returns the token intelligence.is confirmed result.
   */
  isConfirmed(): boolean {
    return this.policyStore.isConfirmed()
  }

  /**
   * Require confirmed Token settings before opening an adopted session or main model request.
   * @returns the confirmed Token policy config.
   */
  requireConfirmed(): TokenPolicyConfig {
    return this.policyStore.requireConfirmed()
  }

  /**
   * Open a task budget account (defaults to the confirmed per-task limit).
   * @param taskId - task identifier (namespaced into budget id).
   * @param limitOverride - optional tighter per-task limit.
   * @returns budget account snapshot.
   */
  openTaskBudget(taskId: string, limitOverride?: number): BudgetAccount {
    this.policyStore.requireConfirmed()
    const config = this.policyStore.snapshot.config
    this.ledger.setDailyLimit(config.dailyLimit)
    const limit = Math.min(config.taskLimit, limitOverride ?? config.taskLimit)
    return this.ledger.openBudget(`task:${taskId}`, limit, 'task', undefined, this.now())
  }

  /**
   * Open a child/sandbox budget backed by a parent budget (atomic reservation).
   * @param childBudgetId - child budget id.
   * @param parentBudgetId - funding parent budget id.
   * @param limit - allocated ceiling drawn from parent.
   * @returns child budget account snapshot.
   */
  openChildBudget(childBudgetId: string, parentBudgetId: string, limit: number): BudgetAccount {
    return this.ledger.openBudget(childBudgetId, limit, 'child', parentBudgetId, this.now())
  }

  /**
   * Estimate tokens (including rolling calibration factor when recalibrated).
   * @param messages - message list to estimate.
   * @returns calibrated token estimate.
   */
  estimateTokens(messages: readonly unknown[]): number {
    return Math.ceil(this.baseEstimate(messages) * this.calibrationFactor)
  }

  /**
    * Evaluate the section 7.4 TokenGate sequence without issuing any LLM request. Decision order is strictly: (1) daily hard-stop ->
    * (2) task limit block-ask-user -> (3) context-pressure compaction then re-estimate -> (4) route-down to Flash or block-ask-user
    * when over remaining budget -> (5) upgrade only if explicitly allowed and beneficial, otherwise Flash.
   * @param request - call inputs, budget id, context pressure, and preservation hints.
   * @returns discriminated TokenGate decision (`allowed` indicates whether a request may run).
   */
  evaluate(request: TokenCallRequest): TokenGateDecision {
    const snapshot = this.policyStore.snapshot
    const config = snapshot.config
    const policyConfirmed = this.policyStore.isConfirmed()
    const nowMs = this.now()
    this.ledger.setDailyLimit(config.dailyLimit)
    const dailyStatus = this.ledger.status(nowMs)
    const dailyUsed = dailyStatus.dailyUsed
    const dailyLimit = config.dailyLimit

    let budget = this.ledger.getBudget(request.budgetId)
    if (budget === undefined) {
      budget = this.ledger.openBudget(request.budgetId, config.taskLimit, 'task', undefined, nowMs)
    }
    const taskUsed = budget.used
    const taskLimit = budget.limit
    const remainingTask = budget.limit - budget.used - budget.reserved

    const base: TokenGateDecision = {
      kind: 'allow',
      allowed: true,
      code: 'OK',
      provider: DEFAULT_MODEL_PROVIDER,
      model: DEFAULT_MODEL_NAME,
      compacted: false,
      upgraded: false,
      pressure: request.contextPressure ?? 0,
      estimatedInput: 0,
      estimatedCall: 0,
      taskUsed,
      taskLimit,
      remainingTask,
      dailyUsed,
      dailyLimit,
      reason: '',
    }

    const checkpoint = (nextStep: string): TokenCheckpoint => ({
      budgetId: request.budgetId,
      completed: request.checkpointContext?.completed ?? [],
      pending: request.checkpointContext?.pending ?? [],
      nextStep: nextStep || request.checkpointContext?.nextStep || '请用户确认追加预算或终止任务',
      taskUsed: budget.used,
      taskLimit: budget.limit,
      dailyUsed,
      dailyLimit,
      createdAt: toIso(nowMs),
    })

    if (!policyConfirmed) {
      return {
        ...base,
        kind: 'block-ask-user',
        allowed: false,
        code: 'AGENTOS_TOKEN_UNCONFIGURED',
        reason: 'Token 智能未经人工首次确认，禁止发起主 Agent 模型请求',
        checkpoint: checkpoint('完成 Token 智能首次设置确认后重试'),
      }
    }

    let rawInputEstimate = Math.max(1, this.baseEstimate(request.messages))
    let estimatedInput = Math.ceil(rawInputEstimate * this.calibrationFactor)
    let estimatedCall = estimatedInput + config.outputReserve
    let pressure = request.contextPressure ?? estimatedInput / Math.max(1, config.taskLimit)

    // 1. Daily hard-stop.
    if (dailyUsed >= dailyLimit) {
      const cp = checkpoint('每日预算已耗尽：请用户追加每日预算、调整上限或终止任务')
      this.saveCheckpoint(cp)
      return {
        ...base,
        kind: 'hard-stop',
        allowed: false,
        code: 'AGENTOS_BUDGET_EXHAUSTED',
        estimatedInput,
        estimatedCall,
        pressure,
        reason: `dailyUsed(${String(dailyUsed)}) >= dailyLimit(${String(dailyLimit)})，硬停止`,
        checkpoint: cp,
      }
    }

    // 2. Per-task budget exhaustion block-ask-user.
    if (budget.used >= budget.limit) {
      const cp = checkpoint('单任务预算已用尽：请确认追加任务预算后从检查点继续')
      this.saveCheckpoint(cp)
      return {
        ...base,
        kind: 'block-ask-user',
        allowed: false,
        code: 'AGENTOS_BUDGET_EXHAUSTED',
        estimatedInput,
        estimatedCall,
        pressure,
        reason: `taskUsed(${String(taskUsed)}) >= taskLimit(${String(taskLimit)})，阻止并请求用户决策`,
        checkpoint: cp,
      }
    }

    // 3. Context pressure compaction and re-estimation (local deterministic, no extra LLM call).
    let compacted = false
    if (pressure >= config.compactThreshold || estimatedCall > remainingTask) {
      const targetTokens = Math.max(512, Math.floor(Math.min(config.taskLimit * 0.35, Math.max(0, remainingTask - config.outputReserve))))
      const preserve = {
        constraints: request.preserve?.constraints ?? [],
        acceptanceCriteria: request.preserve?.acceptanceCriteria ?? [],
        pendingSteps: request.preserve?.pendingSteps ?? request.checkpointContext?.pending ?? [],
      }
      const result = this.compactor({
        messages: request.messages,
        preserve,
        targetTokens,
        estimate: msgs => this.baseEstimate(msgs),
      })
      if (result.droppedMessageCount > 0) {
        compacted = true
        const compactedMessages = result.messages
        rawInputEstimate = Math.max(1, this.baseEstimate(compactedMessages))
        estimatedInput = Math.ceil(rawInputEstimate * this.calibrationFactor)
        estimatedCall = estimatedInput + config.outputReserve
        pressure = request.contextPressure !== undefined
          ? request.contextPressure
          : estimatedInput / Math.max(1, config.taskLimit)
        this.audit?.append('token.compacted', {
          budgetId: request.budgetId,
          droppedMessageCount: result.droppedMessageCount,
          estimatedBefore: Math.ceil(this.baseEstimate(request.messages) * this.calibrationFactor),
          estimatedAfter: estimatedInput,
          preservedVerified: result.preservedVerified,
        }, 'main-agent', nowMs)
      }
    }

    const baseAfterCompact = {
      ...base,
      compacted,
      pressure,
      estimatedInput,
      estimatedCall,
    }

    // 4. Estimated call exceeds remaining task budget -> route-down to Flash or block-ask-user.
    if (estimatedCall > remainingTask) {
      const candidateTarget = this.router.route({
        allowModelUpgrade: config.allowModelUpgrade,
        requestedProvider: request.requestedProvider,
        requestedModel: request.requestedModel,
        benefitScore: request.benefitScore,
        escalationMinBenefit: config.escalationMinBenefit,
        estimatedCall,
        remainingTask,
      })
      const alreadyFlash =
        candidateTarget.model === DEFAULT_MODEL_NAME ||
        request.requestedModel === DEFAULT_MODEL_NAME ||
        request.requestedModel === undefined
      if (!alreadyFlash && estimatedInput + config.outputReserve <= remainingTask) {
        return {
          ...baseAfterCompact,
          kind: 'route-down',
          allowed: true,
          provider: DEFAULT_MODEL_PROVIDER,
          model: DEFAULT_MODEL_NAME,
          reason: '超出任务剩余预算，按规则 route-down 到 deepseek-flash 并压缩上下文',
        }
      }
      const cp = checkpoint('压缩并尝试 Flash 后仍超出单任务剩余预算：请用户确认追加任务预算')
      this.saveCheckpoint(cp)
      return {
        ...baseAfterCompact,
        kind: 'block-ask-user',
        allowed: false,
        code: 'AGENTOS_BUDGET_EXHAUSTED',
        reason: `estimatedCall(${String(estimatedCall)}) > remainingTask(${String(remainingTask)})，Flash 亦不足，block-ask-user`,
        checkpoint: cp,
      }
    }

    // 5. Model upgrade only if user enabled it and rules allow; otherwise Flash.
    const routed = this.router.route({
      allowModelUpgrade: config.allowModelUpgrade,
      requestedProvider: request.requestedProvider,
      requestedModel: request.requestedModel,
      benefitScore: request.benefitScore,
      escalationMinBenefit: config.escalationMinBenefit,
      estimatedCall,
      remainingTask,
    })
    return {
      ...baseAfterCompact,
      kind: compacted ? 'compact' : 'allow',
      allowed: true,
      provider: routed.provider,
      model: routed.model,
      upgraded: routed.upgraded,
      reason: compacted ? `上下文已本地压缩并重新估算；${routed.reason}` : routed.reason,
    }
  }

  /**
    * Authorize and reserve tokens for a call, failing closed (throwing) whenever policy is unconfirmed or a TokenGate budget check
    * blocks the request.
   * @param request - call request to authorize.
   * @returns approved model target, reservation id, and possibly compacted messages.
   */
  authorizeCall(request: TokenCallRequest): AuthorizedTokenCall & { messages: unknown[] } {
    this.policyStore.requireConfirmed()
    const decision = this.evaluate(request)
    if (!decision.allowed || (decision.kind !== 'allow' && decision.kind !== 'compact' && decision.kind !== 'route-down')) {
      this.audit?.append('token.gate-blocked', {
        budgetId: request.budgetId,
        gateKind: decision.kind,
        reason: decision.reason,
        hasCheckpoint: decision.checkpoint !== undefined,
      }, 'policy', this.now())
      throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', decision.reason, {
        gateKind: decision.kind,
        hardStop: decision.kind === 'hard-stop',
        checkpoint: decision.checkpoint ?? null,
      })
    }

    const allowedDecision = { ...decision, kind: decision.kind }
    let effectiveMessages: unknown[] = [...request.messages]
    if (decision.kind === 'compact') {
      const config = this.policyStore.snapshot.config
      const result = this.compactor({
        messages: request.messages,
        preserve: {
          constraints: request.preserve?.constraints ?? [],
          acceptanceCriteria: request.preserve?.acceptanceCriteria ?? [],
          pendingSteps: request.preserve?.pendingSteps ?? request.checkpointContext?.pending ?? [],
        },
        targetTokens: Math.max(512, Math.floor(Math.min(config.taskLimit * 0.35, decision.remainingTask))),
        estimate: msgs => this.baseEstimate(msgs),
      })
      if (result.droppedMessageCount > 0) effectiveMessages = result.messages
    }

    const reservation = this.ledger.reserve(
      request.budgetId,
      decision.estimatedCall,
      undefined,
      `token-intel:${decision.kind}`,
      this.now(),
    )
    this.inFlightEstimatedInput.set(reservation.reservationId, decision.estimatedInput)
    return {
      decision: allowedDecision,
      reservationId: reservation.reservationId,
      messages: effectiveMessages,
    }
  }

  /**
    * Settle a reservation using provider usage (`inputTokens` + `outputTokens`) or, when usage is missing, the reservation estimate
    * marked `estimated`. Updates the rolling 20-sample calibration window; when >= 5 samples exceed 20% deviation, recalibrates the
    * multiplier from median ratio.
   * @param reservationId - reservation returned by `authorizeCall` / `ledger.reserve`.
   * @param usage - provider token usage from `llm/stream` `usage` chunk, if present.
   * @returns settlement outcome and calibration status.
   */
  recordUsage(reservationId: string, usage?: ProviderTokenUsage): {
    settledTokens: number
    source: 'provider' | 'estimated'
    calibration: CalibrationStatus
  } {
    const estimatedInput = this.inFlightEstimatedInput.get(reservationId)
    this.inFlightEstimatedInput.delete(reservationId)
    let actualTotal: number | undefined
    if (usage !== undefined) {
      const total = usage.totalTokens ?? usage.inputTokens + usage.outputTokens
      if (Number.isFinite(total) && total >= 0) actualTotal = Math.round(total)
      if (estimatedInput !== undefined && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0) {
        this.samples.push({ estimatedInput, actualInput: usage.inputTokens })
        if (this.samples.length > 20) this.samples.shift()
        this.calibrate()
      }
    }
    const settled = this.ledger.settle(reservationId, actualTotal)
    this.audit?.append('token.usage', {
      reservationId,
      budgetId: settled.budgetId,
      settledTokens: settled.settledTokens,
      source: settled.source,
    }, 'main-agent', this.now())
    return { ...settled, calibration: this.calibrationStatus() }
  }

  /**
   * Release a reservation without spending tokens (e.g. request aborted before stream start).
   * @param reservationId - reservation to release.
   * @returns true when released.
   */
  releaseReservation(reservationId: string): boolean {
    this.inFlightEstimatedInput.delete(reservationId)
    return this.ledger.release(reservationId)
  }

  /**
   * Current estimate calibration diagnostics.
   * @returns rolling sample metrics and calibration multiplier.
   */
  calibrationStatus(): CalibrationStatus {
    const over = this.samples.filter((sample) => {
      const deviation = Math.abs(sample.actualInput - sample.estimatedInput) / Math.max(1, sample.actualInput)
      return deviation > 0.2
    }).length
    return {
      sampleCount: this.samples.length,
      samplesOver20Percent: over,
      calibrationFactor: this.calibrationFactor,
      recalibrated: this.recalibrated,
    }
  }

  /**
   * Retrieve the latest checkpoint for a budget, if one was produced.
   * @param budgetId - budget id value.
   * @returns the token intelligence.get checkpoint result.
   */
  getCheckpoint(budgetId: string): TokenCheckpoint | undefined {
    return this.checkpoints.get(budgetId)
  }

  /**
   * Aggregate Token intelligence status for the `token_intelligence_status` tool and UI.
   * @returns the token intelligence.status result.
   */
  status(): Record<string, unknown> {
    const record = this.policyStore.snapshot
    const ledgerStatus = this.ledger.status(this.now())
    return {
      confirmed: this.policyStore.isConfirmed(),
      state: record.state,
      confirmedAt: record.confirmedAt ?? null,
      configHash: record.configHash ?? null,
      config: record.config,
      usage: {
        day: ledgerStatus.day,
        dailyUsed: ledgerStatus.dailyUsed,
        dailyReserved: ledgerStatus.dailyReserved,
        dailyLimit: record.config.dailyLimit,
        dailyRemaining: ledgerStatus.dailyRemaining,
      },
      calibration: this.calibrationStatus(),
      checkpoints: [...this.checkpoints.values()],
      budgets: ledgerStatus.budgets,
    }
  }

  /**
   * Compute a deterministic Token budget plan across mission tasks within daily and per-task ceilings.
   * @param input - mission id and per-task work estimates.
   * @returns serializable plan with per-task budget ids and feasibility flags.
   */
  plan(input: {
    missionId: string
    tasks: readonly { taskId: string; estimatedInputTokens: number; expectedOutputTokens?: number; steps?: number }[]
    perTaskLimit?: number
  }): TokenBudgetPlan {
    const config = this.policyStore.snapshot.config
    const ledgerStatus = this.ledger.status(this.now())
    let dailyRemainingPool = ledgerStatus.dailyRemaining
    const perTaskCap = Math.min(config.taskLimit, input.perTaskLimit ?? config.taskLimit)
    let totalRequested = 0
    let totalAllocated = 0
    const assignments: TokenPlanAssignment[] = []
    for (const task of input.tasks) {
      const steps = task.steps !== undefined && task.steps > 0 ? Math.floor(task.steps) : 1
      const output = task.expectedOutputTokens ?? config.outputReserve
      const estimatedTokens = Math.max(0, Math.round((task.estimatedInputTokens + output) * steps))
      const allocatedTokens = Math.max(0, Math.min(perTaskCap, estimatedTokens, dailyRemainingPool))
      const singleCallMin = task.estimatedInputTokens + config.outputReserve
      const feasible = allocatedTokens >= singleCallMin
      dailyRemainingPool = Math.max(0, dailyRemainingPool - allocatedTokens)
      totalRequested += estimatedTokens
      totalAllocated += allocatedTokens
      assignments.push({
        taskId: task.taskId,
        budgetId: `task:${task.taskId}`,
        estimatedTokens,
        allocatedTokens,
        feasible,
      })
    }
    return {
      missionId: input.missionId,
      provider: DEFAULT_MODEL_PROVIDER,
      model: DEFAULT_MODEL_NAME,
      dailyLimit: config.dailyLimit,
      dailyRemaining: ledgerStatus.dailyRemaining,
      totalRequested,
      totalAllocated,
      withinBudget: assignments.every(item => item.feasible),
      assignments,
    }
  }

  private calibrate(): void {
    if (this.samples.length < 5) return
    let overCount = 0
    const ratios: number[] = []
    for (const sample of this.samples) {
      const deviation = Math.abs(sample.actualInput - sample.estimatedInput) / Math.max(1, sample.actualInput)
      if (deviation > 0.2) {
        overCount += 1
        ratios.push(sample.actualInput / Math.max(1, sample.estimatedInput))
      }
    }
    if (overCount >= 5) {
      ratios.sort((a, b) => a - b)
      const middle = ratios[Math.floor(ratios.length / 2)] ?? 1
      const clamped = Math.min(3, Math.max(0.5, middle))
      if (Number.isFinite(clamped) && clamped > 0) {
        this.calibrationFactor = Math.round(clamped * 1000) / 1000
        this.recalibrated = true
        this.audit?.append('token.calibrated', {
          calibrationFactor: this.calibrationFactor,
          sampleCount: this.samples.length,
          samplesOver20Percent: overCount,
        }, 'main-agent', this.now())
      }
    }
  }

  private saveCheckpoint(cp: TokenCheckpoint): void {
    this.checkpoints.set(cp.budgetId, cp)
    if (this.checkpointFile === undefined) return
    mkdirSync(dirname(this.checkpointFile), { recursive: true })
    const temp = `${this.checkpointFile}.${String(process.pid)}.tmp`
    writeFileSync(temp, JSON.stringify([...this.checkpoints.values()], null, 2), 'utf8')
    renameSync(temp, this.checkpointFile)
  }

  private loadCheckpoints(): void {
    if (this.checkpointFile === undefined || !existsSync(this.checkpointFile)) return
    try {
      const raw: unknown = JSON.parse(readFileSync(this.checkpointFile, 'utf8'))
      if (!Array.isArray(raw)) return
      for (const item of raw) {
        if (!isRecord(item) || typeof item['budgetId'] !== 'string') continue
        const completed = stringList(item['completed'])
        const pending = stringList(item['pending'])
        const cp: TokenCheckpoint = {
          budgetId: item['budgetId'],
          completed,
          pending,
          nextStep: typeof item['nextStep'] === 'string' ? item['nextStep'] : '请用户确认后继续',
          taskUsed: typeof item['taskUsed'] === 'number' ? item['taskUsed'] : 0,
          taskLimit: typeof item['taskLimit'] === 'number' ? item['taskLimit'] : 0,
          dailyUsed: typeof item['dailyUsed'] === 'number' ? item['dailyUsed'] : 0,
          dailyLimit: typeof item['dailyLimit'] === 'number' ? item['dailyLimit'] : 0,
          createdAt: typeof item['createdAt'] === 'string' ? item['createdAt'] : toIso(this.now()),
        }
        this.checkpoints.set(cp.budgetId, cp)
      }
    } catch (error) {
      this.audit?.append('token.checkpoint-load-failed', { error: String(error) }, 'system', this.now())
    }
  }
}
