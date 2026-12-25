import { AgentOsError, randomId, toIso } from '@deepseek-ai/dsh-agentos-core'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { TokenIntelligence, TokenBudgetPlan } from '@deepseek-ai/dsh-agentos-token'
import type { AdoptionRegistry } from './registry.ts'
import type { MissionRecord, MissionRetrospective, MissionState, MissionStepAudit } from './types.ts'

/**
 * Allowed Mission state transitions (terminal states are immutable).
 */
export const MISSION_TRANSITIONS: Record<MissionState, readonly MissionState[]> = {
  draft: ['planning', 'cancelled'],
  planning: ['running', 'blocked_user', 'failed', 'cancelled'],
  running: ['waiting', 'reviewing', 'blocked_user', 'failed', 'cancelled'],
  waiting: ['running', 'cancelled', 'failed'],
  reviewing: ['completed', 'running', 'failed', 'cancelled'],
  blocked_user: ['running', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

type MissionTerminalState = 'completed' | 'failed' | 'cancelled'

function isTerminalState(state: MissionState): state is MissionTerminalState {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
}

/**
 * Input for creating and token-planning a Mission.
 */
export interface CreateMissionInput {
  readonly sessionId: string
  readonly title: string
  readonly goal: string
  readonly tasks: readonly {
    readonly taskId: string
    readonly estimatedInputTokens: number
    readonly expectedOutputTokens?: number
    readonly steps?: number
  }[]
  readonly perTaskLimit?: number
}

/**
 * Nine-field audit input (keys are verified before appending).
 */
export interface RecordMissionStepInput {
  readonly missionId: string
  readonly taskId: string
  readonly step: number
  readonly actionKind: string
  readonly model: string
  readonly budgetBefore: number
  readonly budgetAfter: number
  readonly policyDecision: string
  readonly toolCallId: string
  readonly resultDigest: string
}

/**
  * Mission orchestration state machine with deterministic Token planning, strict nine-field step audit records, and terminal
  * retrospectives. Never issues model requests on its own.
 */
export class MissionService {
  private readonly registry: AdoptionRegistry
  private readonly tokens: TokenIntelligence
  private readonly audit: AuditLedger
  private readonly now: () => number

  /**
   * Construct MissionService.
   * @param options - collaborators and optional clock.
   */
  constructor(options: { registry: AdoptionRegistry; tokens: TokenIntelligence; audit: AuditLedger; now?: () => number }) {
    this.registry = options.registry
    this.tokens = options.tokens
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
  }

  /**
    * Create a Mission and compute its deterministic Token budget plan. When Token policy is unconfirmed, the Mission moves `draft ->
    * planning -> blocked_user` without opening budgets or running; after human confirmation the caller may transition it to
    * `running`.
   * @param input - mission goal and planned task token estimates.
   * @returns created mission record.
   */
  create(input: CreateMissionInput): MissionRecord {
    if (input.title.trim() === '' || input.goal.trim() === '') {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'Mission 标题与目标不能为空')
    }
    const missionId = randomId('msn')
    const plan: TokenBudgetPlan = this.tokens.plan({
      missionId,
      tasks: input.tasks,
      ...(input.perTaskLimit !== undefined ? { perTaskLimit: input.perTaskLimit } : {}),
    })
    const nowIso = toIso(this.now())
    const record: MissionRecord = {
      missionId,
      sessionId: input.sessionId,
      state: 'draft',
      title: input.title,
      goal: input.goal,
      tokenPlan: plan,
      steps: [],
      retrospective: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.registry.putMission(record)
    this.audit.append('mission.state', { missionId, from: 'draft', to: 'planning', reason: 'create' }, 'main-agent', this.now())
    const planning: MissionRecord = { ...record, state: 'planning', updatedAt: toIso(this.now()) }
    this.registry.putMission(planning)

    if (this.tokens.isConfirmed() && plan.withinBudget) {
      for (const task of input.tasks) {
        this.tokens.openTaskBudget(task.taskId, input.perTaskLimit)
      }
      this.transition(missionId, 'running', 'token-plan-within-budget')
    } else {
      const reason = this.tokens.isConfirmed() ? 'token-plan-exceeds-daily-budget' : 'token-policy-unconfirmed'
      this.transition(missionId, 'blocked_user', reason)
    }
    const latest = this.registry.getMission(missionId)
    return latest ?? record
  }

  /**
   * Compute a Token budget plan without creating a Mission (read-only planning).
   * @param input - mission id (or generated label) and task estimates.
   * @returns deterministic token plan.
   */
  plan(input: {
    missionId: string
    tasks: readonly { taskId: string; estimatedInputTokens: number; expectedOutputTokens?: number; steps?: number }[]
    perTaskLimit?: number
  }): TokenBudgetPlan {
    return this.tokens.plan(input)
  }

  /**
   * Load a Mission by id (throws typed error when absent).
   * @param missionId - mission identifier.
   * @returns mission record.
   */
  get(missionId: string): MissionRecord {
    const found = this.registry.getMission(missionId)
    if (found === undefined) {
      throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `Mission ${missionId} 不存在`, { missionId })
    }
    return found
  }

  /**
   * Transition Mission state following the strict transition graph. Terminal transitions generate a deterministic retrospective once.
   * @param missionId - mission identifier.
   * @param nextState - target state.
   * @param reason - transition reason (redacted before persistence).
   * @returns updated mission record.
   */
  transition(missionId: string, nextState: MissionState, reason = ''): MissionRecord {
    const current = this.get(missionId)
    const allowed = MISSION_TRANSITIONS[current.state]
    if (!allowed.includes(nextState)) {
      throw new AgentOsError('AGENTOS_MISSION_STATE_INVALID', `Mission 状态不允许 ${current.state} -> ${nextState}`, {
        missionId,
        from: current.state,
        to: nextState,
      })
    }
    const retrospective = isTerminalState(nextState) && current.retrospective === null
      ? this.buildRetrospective(current, nextState)
      : current.retrospective
    const updated: MissionRecord = {
      ...current,
      state: nextState,
      retrospective,
      updatedAt: toIso(this.now()),
    }
    this.registry.putMission(updated)
    this.audit.append('mission.state', {
      missionId,
      from: current.state,
      to: nextState,
      reason,
    }, 'main-agent', this.now())
    if (updated.retrospective !== null && isTerminalState(nextState)) {
      this.audit.append('mission.retrospective', { ...updated.retrospective }, 'main-agent', this.now())
    }
    return updated
  }

  /**
   * Append a step audit entry with the exact nine required fields.
   * @param input - nine-field step audit payload.
   * @returns updated mission record.
   */
  recordStep(input: RecordMissionStepInput): MissionRecord {
    const current = this.get(input.missionId)
    if (isTerminalState(current.state)) {
      throw new AgentOsError('AGENTOS_MISSION_STATE_INVALID', `终态 Mission ${current.state} 不接受新的执行步骤审计`, { state: current.state })
    }
    if (!Number.isSafeInteger(input.step) || input.step < 1) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'Mission step 必须是正整数')
    }
    for (const [key, value] of [
      ['taskId', input.taskId], ['actionKind', input.actionKind], ['model', input.model],
      ['policyDecision', input.policyDecision], ['toolCallId', input.toolCallId], ['resultDigest', input.resultDigest],
    ] as const) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `Mission 审计九字段缺失或为空：${key}`)
      }
    }
    if (!Number.isFinite(input.budgetBefore) || !Number.isFinite(input.budgetAfter)) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'budgetBefore/budgetAfter 必须是有限数值')
    }
    const entry: MissionStepAudit = {
      missionId: input.missionId,
      taskId: input.taskId,
      step: input.step,
      actionKind: input.actionKind,
      model: input.model,
      budgetBefore: input.budgetBefore,
      budgetAfter: input.budgetAfter,
      policyDecision: input.policyDecision,
      toolCallId: input.toolCallId,
      resultDigest: input.resultDigest,
    }
    const updated: MissionRecord = {
      ...current,
      steps: [...current.steps, entry],
      updatedAt: toIso(this.now()),
    }
    this.registry.putMission(updated)
    this.audit.append('mission.step', { ...entry }, 'main-agent', this.now())
    return updated
  }

  /**
   * Build (or return existing) retrospective for a terminal Mission.
   * @param missionId - mission identifier.
   * @returns retrospective record.
   */
  getRetrospective(missionId: string): MissionRetrospective {
    const current = this.get(missionId)
    if (current.retrospective !== null) return current.retrospective
    if (!isTerminalState(current.state)) {
      throw new AgentOsError('AGENTOS_MISSION_STATE_INVALID', `Mission ${current.state} 尚未结束，不能生成复盘`)
    }
    return this.buildRetrospective(current, current.state)
  }

  private buildRetrospective(mission: MissionRecord, finalState: MissionTerminalState): MissionRetrospective {
    const actionKinds = [...new Set(mission.steps.map(s => s.actionKind))]
    const firstBudget = mission.steps[0]?.budgetBefore ?? 0
    const lastBudget = mission.steps[mission.steps.length - 1]?.budgetAfter ?? firstBudget
    const totalBudgetConsumed = Math.max(0, firstBudget - lastBudget)
    return {
      missionId: mission.missionId,
      finalState,
      stepCount: mission.steps.length,
      totalBudgetConsumed,
      actionKinds,
      summary: `Mission「${mission.title}」以 ${finalState} 结束：共执行 ${String(mission.steps.length)} 个审计步骤，动作类型 ${String(actionKinds.length)} 类，Token 净消耗约 ${String(totalBudgetConsumed)}。`,
      generatedAt: toIso(this.now()),
    }
  }
}
