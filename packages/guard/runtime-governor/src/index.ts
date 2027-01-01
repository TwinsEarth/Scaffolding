/**
 * Runtime Governor (v3.4.6 Beta P0-3): closes the runaway loop gap with
 * per-turn and per-session budgets (steps, wall-clock, tokens, cost, tool calls,
 * consecutive failures, no-progress), 70%/90% `runtime-warning` injection,
 * graceful termination with a persisted state summary, and resume-safe ledger
 * accounting persisted in the Session log.
 *
 * @module @deepseek-ai/dsh-runtime-governor
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { canonicalJson, isRecord, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import { NormalSessionTokenBudget } from '@deepseek-ai/dsh-agentos-token'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'runtime-warning': {
      kind: 'runtime-warning'
      form: 'notice'
      summary: string
      thresholds: number[]
      metrics: string[]
    }
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Runtime Governor accounting delta persisted to make resume/continuation idempotent. */
    'runtime/ledger': {
      turn: number
      steps?: number
      toolCalls?: number
      toolFailures?: number
      consecutiveFailures?: number
      tokens?: number
      costUsd?: number
      wallMs?: number
      attemptId?: string
    }
    /** Model-visible + UI/telemetry budget threshold warning. */
    'runtime/budget-warning': {
      turn: number
      step: number
      threshold: number
      metrics: string[]
      message: string
    }
    /** Budget exceeded or no-progress termination reason with deterministic state summary. */
    'runtime/budget-exceeded': {
      turn: number
      step: number
      metric: string
      limit: number
      observed: number
      reason: string
      summary: string
    }
    /** End-of-turn accounting summary persisted in the session log. */
    'runtime/turn-summary': {
      turn: number
      steps: number
      toolCalls: number
      tokens: number
      costUsd: number
      wallMs: number
      reason: string
    }
  }
}

/** Flattened runtime governor configuration. */
export interface Config {
  /** Maximum model steps per turn (default 40). */
  maxStepsPerTurn?: number
  /** Maximum model steps per session (default 400). */
  maxStepsPerSession?: number
  /** Maximum wall-clock milliseconds per turn (default 15 minutes). */
  maxWallClockMsPerTurn?: number
  /** Maximum wall-clock milliseconds per session (default 4 hours). */
  maxWallClockMsPerSession?: number
  /** Maximum tokens per turn (default 200000). */
  maxTokensPerTurn?: number
  /** Maximum tokens per session (default 2000000). */
  maxTokensPerSession?: number
  /** Maximum estimated USD cost per turn (default 5). */
  maxCostUsdPerTurn?: number
  /** Maximum estimated USD cost per session (default 50). */
  maxCostUsdPerSession?: number
  /** Maximum tool calls per turn (default 50). */
  maxToolCallsPerTurn?: number
  /** Maximum tool calls per session (default 500). */
  maxToolCallsPerSession?: number
  /** Maximum consecutive failed tool calls before stopping (default 5). */
  maxConsecutiveFailures?: number
  /** Identical combined tool/result/goal/todo state repeats tolerated (default 3). */
  noProgressThreshold?: number
  /** Fractions of any budget that emit a runtime-warning (default [0.7, 0.9]). */
  warnThresholds?: number[]
  /** Estimated USD price per million input tokens (default 0.27). */
  inputUsdPerMillionTokens?: number
  /** Estimated USD price per million output tokens (default 1.10). */
  outputUsdPerMillionTokens?: number
  /** Optional: also enforce the AgentOS Token ordinary-session task/day budget (default false). */
  agentosTokenBudget?: boolean
  /** AgentOS Token per-task token limit when `agentosTokenBudget` is enabled (default 1000000). */
  agentosTokenTaskLimit?: number
  /** AgentOS Token per-day token limit when `agentosTokenBudget` is enabled (default 10000000). */
  agentosTokenDailyLimit?: number
}

const REQUIRED_CONFIG: Required<Omit<Config, 'warnThresholds'>> & { warnThresholds: number[] } = {
  maxStepsPerTurn: 40,
  maxStepsPerSession: 400,
  maxWallClockMsPerTurn: 15 * 60_000,
  maxWallClockMsPerSession: 4 * 60 * 60_000,
  maxTokensPerTurn: 200_000,
  maxTokensPerSession: 2_000_000,
  maxCostUsdPerTurn: 5,
  maxCostUsdPerSession: 50,
  maxToolCallsPerTurn: 50,
  maxToolCallsPerSession: 500,
  maxConsecutiveFailures: 5,
  noProgressThreshold: 3,
  warnThresholds: [0.7, 0.9],
  inputUsdPerMillionTokens: 0.27,
  outputUsdPerMillionTokens: 1.10,
  agentosTokenBudget: false,
  agentosTokenTaskLimit: 1_000_000,
  agentosTokenDailyLimit: 10_000_000,
}

/** Schemastery schema validating governor config with defaults. */
export const Config: z<Config> = z.object({
  maxStepsPerTurn: z.number().default(REQUIRED_CONFIG.maxStepsPerTurn),
  maxStepsPerSession: z.number().default(REQUIRED_CONFIG.maxStepsPerSession),
  maxWallClockMsPerTurn: z.number().default(REQUIRED_CONFIG.maxWallClockMsPerTurn),
  maxWallClockMsPerSession: z.number().default(REQUIRED_CONFIG.maxWallClockMsPerSession),
  maxTokensPerTurn: z.number().default(REQUIRED_CONFIG.maxTokensPerTurn),
  maxTokensPerSession: z.number().default(REQUIRED_CONFIG.maxTokensPerSession),
  maxCostUsdPerTurn: z.number().default(REQUIRED_CONFIG.maxCostUsdPerTurn),
  maxCostUsdPerSession: z.number().default(REQUIRED_CONFIG.maxCostUsdPerSession),
  maxToolCallsPerTurn: z.number().default(REQUIRED_CONFIG.maxToolCallsPerTurn),
  maxToolCallsPerSession: z.number().default(REQUIRED_CONFIG.maxToolCallsPerSession),
  maxConsecutiveFailures: z.number().default(REQUIRED_CONFIG.maxConsecutiveFailures),
  noProgressThreshold: z.number().default(REQUIRED_CONFIG.noProgressThreshold),
  warnThresholds: z.array(z.number()).default([...REQUIRED_CONFIG.warnThresholds]),
  inputUsdPerMillionTokens: z.number().default(REQUIRED_CONFIG.inputUsdPerMillionTokens),
  outputUsdPerMillionTokens: z.number().default(REQUIRED_CONFIG.outputUsdPerMillionTokens),
  agentosTokenBudget: z.boolean().default(REQUIRED_CONFIG.agentosTokenBudget),
  agentosTokenTaskLimit: z.number().default(REQUIRED_CONFIG.agentosTokenTaskLimit),
  agentosTokenDailyLimit: z.number().default(REQUIRED_CONFIG.agentosTokenDailyLimit),
})

/** Plugin name. */
export const name = 'runtime-governor'

type MetricId =
  | 'steps'
  | 'wallClockMs'
  | 'tokens'
  | 'costUsd'
  | 'toolCalls'
  | 'consecutiveFailures'
  | 'noProgress'
  | 'agentosToken'

interface ExceededInfo {
  readonly metric: MetricId
  readonly limit: number
  readonly observed: number
  readonly reason: string
}

interface SessionState {
  readonly sessionId: string
  readonly session: Session
  restored: boolean
  ready: Promise<void>
  turn: number
  sessionSteps: number
  sessionToolCalls: number
  sessionTokens: number
  sessionCostUsd: number
  sessionWallMs: number
  turnSteps: number
  turnToolCalls: number
  turnTokens: number
  turnCostUsd: number
  turnWallBase: number
  turnStartMs: number
  consecutiveFailures: number
  repeatCount: number
  lastProgressHash: string | undefined
  warned: Set<string>
  exceeded: ExceededInfo | undefined
  exceededAnnounced: boolean
  terminated: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  lastUserText: string
  lastAssistantText: string
  lastToolText: string
  todoHash: string
  goalHash: string
  countedCallIds: Set<string>
  seenAttempts: Set<string>
}

function blocksText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

function reasonText(reason: unknown): string {
  if (typeof reason === 'string') return reason
  try {
    return canonicalJson(reason)
  } catch {
    return String(reason)
  }
}

function eventData(event: SessionEvent): Record<string, unknown> {
  const data = event.data
  return isRecord(data) ? data : {}
}

/**
 * Mount the runtime governor on the host context.
 * @param ctx - Cordis plugin context.
 * @param config - budget configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const settings = Object.assign({}, REQUIRED_CONFIG, config, { warnThresholds: config.warnThresholds ?? REQUIRED_CONFIG.warnThresholds })
  const states = new Map<string, SessionState>()
  const recent = new Map<string, { userText?: string; assistantText?: string; toolText?: string }>()
  const tokenBudget = settings.agentosTokenBudget
    ? new NormalSessionTokenBudget({
      taskLimit: settings.agentosTokenTaskLimit,
      dailyLimit: settings.agentosTokenDailyLimit,
    })
    : undefined

  function appendEvent(session: Session, type: 'runtime/ledger', data: SessionEventMap['runtime/ledger']): void
  function appendEvent(session: Session, type: 'runtime/budget-warning', data: SessionEventMap['runtime/budget-warning']): void
  function appendEvent(session: Session, type: 'runtime/budget-exceeded', data: SessionEventMap['runtime/budget-exceeded']): void
  function appendEvent(session: Session, type: 'runtime/turn-summary', data: SessionEventMap['runtime/turn-summary']): void
  function appendEvent(
    session: Session,
    type: 'runtime/ledger' | 'runtime/budget-warning' | 'runtime/budget-exceeded' | 'runtime/turn-summary',
    data: SessionEventMap['runtime/ledger']
      | SessionEventMap['runtime/budget-warning']
      | SessionEventMap['runtime/budget-exceeded']
      | SessionEventMap['runtime/turn-summary'],
  ): void {
    try {
      switch (type) {
        case 'runtime/ledger':
          session.append(type, data as SessionEventMap['runtime/ledger'])
          break
        case 'runtime/budget-warning':
          session.append(type, data as SessionEventMap['runtime/budget-warning'])
          break
        case 'runtime/budget-exceeded':
          session.append(type, data as SessionEventMap['runtime/budget-exceeded'])
          break
        case 'runtime/turn-summary':
          session.append(type, data as SessionEventMap['runtime/turn-summary'])
          break
      }
    } catch (_accountingLogFailed) {
      // Accounting/log persistence must not break the turn itself.
    }
  }

  const summaryOf = (state: SessionState): string => {
    const turnElapsed = state.turnStartMs > 0 ? Math.max(0, Date.now() - state.turnStartMs) : 0
    return [
      `turn=${state.turn}`,
      `steps=${state.turnSteps}`,
      `toolCalls=${state.turnToolCalls}`,
      `tokens=${state.turnTokens}`,
      `costUsd=${state.turnCostUsd.toFixed(6)}`,
      `wallMs=${state.turnWallBase + turnElapsed}`,
      `consecutiveFailures=${state.consecutiveFailures}`,
      `noProgressRepeats=${state.repeatCount}`,
      `todo/goal=${truncate(`${state.todoHash}:${state.goalHash}`, 80)}`,
      `task=${truncate(state.lastUserText, 160) || 'none'}`,
      `lastAssistant=${truncate(state.lastAssistantText, 160) || 'none'}`,
      `lastTool=${truncate(state.lastToolText, 160) || 'none'}`,
    ].join('; ')
  }

  const restoreState = (state: SessionState): Promise<void> => {
    if (state.restored) return Promise.resolve()
    return state.session.readEvents().then((events) => {
      for (const event of events) {
        if (event.type === 'runtime/ledger') {
          const data = eventData(event)
          const turn = typeof data['turn'] === 'number' ? data['turn'] : 0
          const steps = typeof data['steps'] === 'number' ? data['steps'] : 0
          const toolCalls = typeof data['toolCalls'] === 'number' ? data['toolCalls'] : 0
          const tokens = typeof data['tokens'] === 'number' ? data['tokens'] : 0
          const costUsd = typeof data['costUsd'] === 'number' ? data['costUsd'] : 0
          const wallMs = typeof data['wallMs'] === 'number' ? data['wallMs'] : 0
          state.sessionSteps += steps
          state.sessionToolCalls += toolCalls
          state.sessionTokens += tokens
          state.sessionCostUsd += costUsd
          state.sessionWallMs += wallMs
          if (turn > state.turn) {
            state.turn = turn
            state.turnSteps = 0
            state.turnToolCalls = 0
            state.turnTokens = 0
            state.turnCostUsd = 0
            state.turnWallBase = 0
          }
          if (turn === state.turn) {
            state.turnSteps += steps
            state.turnToolCalls += toolCalls
            state.turnTokens += tokens
            state.turnCostUsd += costUsd
            state.turnWallBase += wallMs
          }
          if (typeof data['consecutiveFailures'] === 'number') {
            state.consecutiveFailures = data['consecutiveFailures']
          }
          if (typeof data['attemptId'] === 'string') state.seenAttempts.add(data['attemptId'])
        } else if (event.type === 'user/message') {
          const data = eventData(event)
          const source = isRecord(data['source']) ? data['source'] : {}
          if (source['kind'] === 'user') {
            const content = Array.isArray(data['content']) ? data['content'] as ContentBlock[] : []
            const text = blocksText(content)
            if (text !== '') state.lastUserText = text
          }
        } else if (event.type === 'assistant/message') {
          const data = eventData(event)
          const message = isRecord(data['message']) ? data['message'] : {}
          const content = Array.isArray(message['content']) ? message['content'] as ContentBlock[] : []
          const text = blocksText(content)
          if (text !== '') state.lastAssistantText = text
        }
      }
      state.restored = true
    }).catch(() => {
      state.restored = true
    })
  }

  const stateFor = (session: Session): SessionState => {
    const sid = String(session.id)
    let state = states.get(sid)
    if (state === undefined) {
      const recentForSession = recent.get(sid)
      state = {
        sessionId: sid,
        session,
        restored: false,
        ready: Promise.resolve(),
        turn: -1,
        sessionSteps: 0,
        sessionToolCalls: 0,
        sessionTokens: 0,
        sessionCostUsd: 0,
        sessionWallMs: 0,
        turnSteps: 0,
        turnToolCalls: 0,
        turnTokens: 0,
        turnCostUsd: 0,
        turnWallBase: 0,
        turnStartMs: 0,
        consecutiveFailures: 0,
        repeatCount: 0,
        lastProgressHash: undefined,
        warned: new Set(),
        exceeded: undefined,
        exceededAnnounced: false,
        terminated: false,
        timer: undefined,
        lastUserText: recentForSession?.userText ?? '',
        lastAssistantText: recentForSession?.assistantText ?? '',
        lastToolText: recentForSession?.toolText ?? '',
        todoHash: '',
        goalHash: '',
        countedCallIds: new Set(),
        seenAttempts: new Set(),
      }
      state.ready = restoreState(state)
      states.set(sid, state)
    }
    return state
  }

  const clearTimer = (state: SessionState): void => {
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  const resetTurn = (state: SessionState, turn: number): void => {
    clearTimer(state)
    state.turn = turn
    state.turnSteps = 0
    state.turnToolCalls = 0
    state.turnTokens = 0
    state.turnCostUsd = 0
    state.turnWallBase = 0
    state.turnStartMs = Date.now()
    state.consecutiveFailures = 0
    state.repeatCount = 0
    state.lastProgressHash = undefined
    state.warned.clear()
    state.exceeded = undefined
    state.exceededAnnounced = false
    state.terminated = false
    state.countedCallIds.clear()
  }

  const turnElapsed = (state: SessionState): number => {
    if (state.turnStartMs <= 0) return state.turnWallBase
    return state.turnWallBase + Math.max(0, Date.now() - state.turnStartMs)
  }

  const markExceeded = (state: SessionState, info: ExceededInfo): void => {
    if (state.exceeded !== undefined) return
    state.exceeded = info
    if (!state.exceededAnnounced) {
      state.exceededAnnounced = true
      const summary = `Runtime budget exhausted (${info.metric}: ${info.observed}/${info.limit}): ${info.reason}. State summary: ${summaryOf(state)}`
      appendEvent(state.session, 'runtime/budget-exceeded', {
        turn: state.turn,
        step: state.turnSteps,
        metric: info.metric,
        limit: info.limit,
        observed: info.observed,
        reason: info.reason,
        summary,
      })
    }
  }

  const cancelWithSummary = (agent: Agent, state: SessionState, info: ExceededInfo): void => {
    if (state.terminated) return
    markExceeded(state, info)
    state.terminated = true
    clearTimer(state)
    const summary = `Runtime budget exhausted (${info.metric}: ${info.observed}/${info.limit}): ${info.reason}. State summary: ${summaryOf(state)}`
    try {
      agent.cancel({ kind: 'hook', reason: summary })
    } catch (_concurrentCancellationFailed) {
      // Cancellation may already have happened concurrently.
    }
  }

  const checkBudgets = (state: SessionState): ExceededInfo | undefined => {
    const elapsed = turnElapsed(state)
    const checks: Array<{ metric: MetricId; observed: number; limit: number; reason: string; inclusive?: boolean }> = [
      { metric: 'steps', observed: state.turnSteps, limit: settings.maxStepsPerTurn, reason: 'per-turn step budget exceeded' },
      { metric: 'steps', observed: state.sessionSteps, limit: settings.maxStepsPerSession, reason: 'per-session step budget exceeded' },
      { metric: 'wallClockMs', observed: elapsed, limit: settings.maxWallClockMsPerTurn, reason: 'per-turn wall-clock budget exceeded' },
      { metric: 'wallClockMs', observed: state.sessionWallMs + elapsed, limit: settings.maxWallClockMsPerSession, reason: 'per-session wall-clock budget exceeded' },
      { metric: 'tokens', observed: state.turnTokens, limit: settings.maxTokensPerTurn, reason: 'per-turn token budget exceeded' },
      { metric: 'tokens', observed: state.sessionTokens, limit: settings.maxTokensPerSession, reason: 'per-session token budget exceeded' },
      { metric: 'costUsd', observed: state.turnCostUsd, limit: settings.maxCostUsdPerTurn, reason: 'per-turn cost budget exceeded' },
      { metric: 'costUsd', observed: state.sessionCostUsd, limit: settings.maxCostUsdPerSession, reason: 'per-session cost budget exceeded' },
      { metric: 'toolCalls', observed: state.turnToolCalls, limit: settings.maxToolCallsPerTurn, reason: 'per-turn tool-call budget exceeded' },
      { metric: 'toolCalls', observed: state.sessionToolCalls, limit: settings.maxToolCallsPerSession, reason: 'per-session tool-call budget exceeded' },
      { metric: 'consecutiveFailures', observed: state.consecutiveFailures, limit: settings.maxConsecutiveFailures, reason: 'consecutive tool failures budget exceeded', inclusive: true },
      { metric: 'noProgress', observed: state.repeatCount, limit: settings.noProgressThreshold, reason: 'no-progress loop detected (combined tool/result/goal/todo hash unchanged)', inclusive: true },
    ]
    for (const check of checks) {
      if (check.limit <= 0) continue
      if (check.inclusive === true ? check.observed >= check.limit : check.observed > check.limit) {
        return { metric: check.metric, limit: check.limit, observed: check.observed, reason: check.reason }
      }
    }
    return undefined
  }

  const collectWarnings = (
    state: SessionState,
    turn: number,
    step: number,
  ): { metrics: string[]; thresholds: number[]; text: string } | undefined => {
    const elapsed = turnElapsed(state)
    const ratios: Array<{ metric: string; ratio: number }> = []
    const add = (metric: string, observed: number, limit: number): void => {
      if (limit > 0) ratios.push({ metric, ratio: observed / limit })
    }
    add('turn.steps', state.turnSteps, settings.maxStepsPerTurn)
    add('session.steps', state.sessionSteps, settings.maxStepsPerSession)
    add('turn.wallClockMs', elapsed, settings.maxWallClockMsPerTurn)
    add('session.wallClockMs', state.sessionWallMs + elapsed, settings.maxWallClockMsPerSession)
    add('turn.tokens', state.turnTokens, settings.maxTokensPerTurn)
    add('session.tokens', state.sessionTokens, settings.maxTokensPerSession)
    add('turn.costUsd', state.turnCostUsd, settings.maxCostUsdPerTurn)
    add('session.costUsd', state.sessionCostUsd, settings.maxCostUsdPerSession)
    add('turn.toolCalls', state.turnToolCalls, settings.maxToolCallsPerTurn)
    add('session.toolCalls', state.sessionToolCalls, settings.maxToolCallsPerSession)
    add('consecutiveFailures', state.consecutiveFailures, settings.maxConsecutiveFailures)
    add('noProgress', state.repeatCount, settings.noProgressThreshold)
    const thresholds = [...settings.warnThresholds].filter(value => value > 0 && value < 1).sort((a, b) => a - b)
    const triggered: Array<{ threshold: number; metrics: string[] }> = []
    for (const threshold of thresholds) {
      const hit = ratios.filter(item => item.ratio >= threshold).map(item => item.metric)
      // Only state metrics not already warned for this threshold (keyed per metric).
      const fresh = hit.filter(metric => !state.warned.has(`${turn}:${metric}:${threshold}`))
      if (fresh.length === 0) continue
      for (const metric of fresh) state.warned.add(`${turn}:${metric}:${threshold}`)
      triggered.push({ threshold, metrics: fresh })
    }
    if (triggered.length === 0) return undefined
    const metrics = [...new Set(triggered.flatMap(item => item.metrics))]
    const lines = triggered.map(item => `${Math.round(item.threshold * 100)}% 阈值：${item.metrics.join(', ')}`)
    const text = `[runtime-warning] 运行时预算提醒（step ${step}，turn ${turn}）：${lines.join('；')}。请立即收束范围、避免重复无效调用，并在预算内给出当前进展摘要；达到上限后将自动优雅停机。`
    return { metrics, thresholds: triggered.map(item => item.threshold), text }
  }

  const scheduleWallTimer = (agent: Agent, state: SessionState): void => {
    clearTimer(state)
    if (settings.maxWallClockMsPerTurn <= 0 && settings.maxWallClockMsPerSession <= 0) return
    const elapsed = turnElapsed(state)
    const remainingTurn = settings.maxWallClockMsPerTurn > 0 ? settings.maxWallClockMsPerTurn - elapsed : Number.POSITIVE_INFINITY
    const remainingSession = settings.maxWallClockMsPerSession > 0
      ? settings.maxWallClockMsPerSession - (state.sessionWallMs + elapsed)
      : Number.POSITIVE_INFINITY
    const remaining = Math.min(remainingTurn, remainingSession)
    if (!Number.isFinite(remaining)) return
    if (remaining <= 0) {
      const info: ExceededInfo = remainingTurn <= remainingSession
        ? { metric: 'wallClockMs', limit: settings.maxWallClockMsPerTurn, observed: Math.round(elapsed), reason: 'per-turn wall-clock budget exceeded' }
        : { metric: 'wallClockMs', limit: settings.maxWallClockMsPerSession, observed: Math.round(state.sessionWallMs + elapsed), reason: 'per-session wall-clock budget exceeded' }
      cancelWithSummary(agent, state, info)
      return
    }
    const scheduledTurn = state.turn
    const timer = setTimeout(() => {
      if (state.terminated || state.turn !== scheduledTurn) return
      const nowElapsed = turnElapsed(state)
      if (settings.maxWallClockMsPerSession > 0 && state.sessionWallMs + nowElapsed >= settings.maxWallClockMsPerSession) {
        cancelWithSummary(agent, state, {
          metric: 'wallClockMs', limit: settings.maxWallClockMsPerSession, observed: Math.round(state.sessionWallMs + nowElapsed), reason: 'per-session wall-clock budget exceeded',
        })
      } else if (settings.maxWallClockMsPerTurn > 0 && nowElapsed >= settings.maxWallClockMsPerTurn) {
        cancelWithSummary(agent, state, {
          metric: 'wallClockMs', limit: settings.maxWallClockMsPerTurn, observed: Math.round(nowElapsed), reason: 'per-turn wall-clock budget exceeded',
        })
      }
    }, Math.min(remaining, 2_147_483_647))
    timer.unref()
    state.timer = timer
  }

  const costOf = (usage: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    totalTokens?: number
  }): { tokens: number; costUsd: number } => {
    const input = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0
    const output = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0
    const totalReported = typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0
    const tokens = Math.max(input + output, totalReported)
    const costUsd = (input / 1_000_000) * settings.inputUsdPerMillionTokens + (output / 1_000_000) * settings.outputUsdPerMillionTokens
    return { tokens, costUsd }
  }

  // Record recent messages for deterministic state summaries.
  ctx.on('session/event', (session, event) => {
    const sid = String(session.id)
    const state = states.get(sid)
    if (event.type === 'user/message') {
      const data = eventData(event)
      const source = isRecord(data['source']) ? data['source'] : {}
      if (source['kind'] === 'user') {
        const content = Array.isArray(data['content']) ? data['content'] as ContentBlock[] : []
        const text = blocksText(content)
        if (text !== '') {
          recent.set(sid, { ...recent.get(sid), userText: text })
          if (state !== undefined) state.lastUserText = text
        }
      }
      return
    }
    if (event.type === 'assistant/message') {
      const data = eventData(event)
      const message = isRecord(data['message']) ? data['message'] : {}
      const content = Array.isArray(message['content']) ? message['content'] as ContentBlock[] : []
      const text = blocksText(content)
      if (text !== '') {
        recent.set(sid, { ...recent.get(sid), assistantText: text })
        if (state !== undefined) state.lastAssistantText = text
      }
      return
    }
    if (event.type === 'turn/start') {
      if (state !== undefined) {
        const turn = typeof eventData(event)['turn'] === 'number' ? eventData(event)['turn'] as number : state.turn + 1
        if (state.turn !== turn) resetTurn(state, turn)
        if (state.turnStartMs <= 0) state.turnStartMs = Date.now()
      }
      return
    }
    if (event.type === 'turn/end') {
      if (state !== undefined) {
        const data = eventData(event)
        const turn = typeof data['turn'] === 'number' ? data['turn'] : state.turn
        if (state.turn !== turn) resetTurn(state, turn)
        clearTimer(state)
        const elapsed = turnElapsed(state)
        if (elapsed > 0) {
          state.sessionWallMs += elapsed
          state.turnWallBase += elapsed
          state.turnStartMs = 0
          queueMicrotask(() => { appendEvent(session, 'runtime/ledger', { turn, wallMs: elapsed }) })
        }
        if (state.turnSteps > 0 || state.turnToolCalls > 0 || state.turnTokens > 0) {
          const summaryEvent = {
            turn,
            steps: state.turnSteps,
            toolCalls: state.turnToolCalls,
            tokens: state.turnTokens,
            costUsd: state.turnCostUsd,
            wallMs: Math.round(state.turnWallBase),
            reason: reasonText(data['reason']),
          }
          queueMicrotask(() => { appendEvent(session, 'runtime/turn-summary', summaryEvent) })
        }
        state.terminated = false
      }
      return
    }
    if (event.type.startsWith('todo/') || event.type.startsWith('goal/') || event.type.startsWith('plan/')) {
      if (state !== undefined) {
        const digest = sha256Hex(canonicalJson(eventData(event)))
        if (event.type.startsWith('todo/')) state.todoHash = digest
        else state.goalHash = digest
      }
    }
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next): Promise<PreStepDecision> => {
    const session = agent.session
    const state = stateFor(session)
    await state.ready
    // Restored state may already include this in-flight turn; only reset on genuinely new turn.
    if (state.turn !== turn) resetTurn(state, turn)
    const userTexts: string[] = []
    for (const message of messages) {
      if (message.source.kind === 'user') {
        const text = blocksText(message.content)
        if (text !== '') userTexts.push(text)
      }
    }
    if (userTexts.length > 0) state.lastUserText = userTexts.join('\n')
    state.turnSteps += 1
    state.sessionSteps += 1
    appendEvent(session, 'runtime/ledger', { turn, steps: 1 })
    scheduleWallTimer(agent, state)

    if (state.exceeded !== undefined) {
      markExceeded(state, state.exceeded)
      return { kind: 'reject' }
    }
    const exceeded = checkBudgets(state)
    if (exceeded !== undefined) {
      markExceeded(state, exceeded)
      return { kind: 'reject' }
    }
    if (tokenBudget !== undefined) {
      const decision = tokenBudget.check(state.sessionId, 0)
      if (decision.kind === 'block') {
        markExceeded(state, {
          metric: 'agentosToken', limit: decision.taskLimit, observed: decision.taskUsed, reason: decision.reason,
        })
        return { kind: 'reject' }
      }
    }
    const base = await next()
    if (base.kind !== 'enter') return base
    const warning = collectWarnings(state, turn, step)
    if (warning === undefined) return base
    const message = createUserMessage({
      content: [{ type: 'text', text: warning.text }],
      source: {
        kind: 'runtime-warning',
        form: 'notice',
        summary: `runtime budget warning (${warning.metrics.join(', ')})`,
        thresholds: warning.thresholds,
        metrics: warning.metrics,
      },
    })
    for (const threshold of warning.thresholds) {
      appendEvent(session, 'runtime/budget-warning', {
        turn,
        step,
        threshold,
        metrics: warning.metrics,
        message: warning.text,
      })
    }
    return { ...base, messages: [...base.messages, message] }
  })

  ctx.on('agent/request-finish', async (payload, next) => {
    const session = payload.agent.session
    const state = stateFor(session)
    await state.ready
    if (state.turn !== payload.turn) resetTurn(state, payload.turn)
    const attemptKey = String(payload.attemptId)
    if (!state.seenAttempts.has(attemptKey)) {
      state.seenAttempts.add(attemptKey)
      const usage = isRecord(payload.usage) ? payload.usage as Record<string, number> : {}
      const { tokens, costUsd } = costOf({
        inputTokens: typeof usage['inputTokens'] === 'number' ? usage['inputTokens'] : 0,
        outputTokens: typeof usage['outputTokens'] === 'number' ? usage['outputTokens'] : 0,
        totalTokens: typeof usage['totalTokens'] === 'number' ? usage['totalTokens'] : 0,
      })
      if (tokens > 0 || costUsd > 0) {
        state.turnTokens += tokens
        state.sessionTokens += tokens
        state.turnCostUsd += costUsd
        state.sessionCostUsd += costUsd
        appendEvent(session, 'runtime/ledger', { turn: payload.turn, tokens, costUsd, attemptId: attemptKey })
        tokenBudget?.settle(state.sessionId, {
          inputTokens: typeof usage['inputTokens'] === 'number' ? usage['inputTokens'] : 0,
          outputTokens: typeof usage['outputTokens'] === 'number' ? usage['outputTokens'] : 0,
          totalTokens: tokens,
        })
      }
    }
    return next()
  })

  ctx.on('tools/pre-execute', async (exec: ToolExecution, next): Promise<PreToolDecision> => {
    const session = exec.agent?.session
    if (session === undefined) return next()
    const state = stateFor(session)
    await state.ready
    if (state.exceeded !== undefined) {
      markExceeded(state, state.exceeded)
      return { kind: 'deny', reason: `RUNTIME_BUDGET: ${state.exceeded.reason} (${state.exceeded.observed}/${state.exceeded.limit})` }
    }
    const callDedupKey = String(exec.rootCallId)
    if (!state.countedCallIds.has(callDedupKey)) {
      state.countedCallIds.add(callDedupKey)
      state.turnToolCalls += 1
      state.sessionToolCalls += 1
      appendEvent(session, 'runtime/ledger', { turn: state.turn, toolCalls: 1 })
    }
    const exceeded = checkBudgets(state)
    if (exceeded !== undefined) {
      markExceeded(state, exceeded)
      return { kind: 'deny', reason: `RUNTIME_BUDGET: ${exceeded.reason} (${exceeded.observed}/${exceeded.limit})` }
    }
    return next()
  })

  ctx.on('tools/post-execute', async (exec: ToolExecution, result: ToolExecutionResult, next): Promise<PostToolDecision> => {
    const downstream = await next()
    const session = exec.agent?.session
    if (session === undefined) return downstream
    const state = stateFor(session)
    await state.ready
    const failed = result.isError
    if (failed) {
      state.consecutiveFailures += 1
    } else {
      state.consecutiveFailures = 0
    }
    appendEvent(session, 'runtime/ledger', {
      turn: state.turn,
      toolFailures: failed ? 1 : 0,
      consecutiveFailures: state.consecutiveFailures,
    })
    if (/todo|goal|plan/iu.test(exec.name)) {
      const digest = sha256Hex(canonicalJson({ name: exec.name, arguments: exec.arguments }))
      if (/todo/iu.test(exec.name)) state.todoHash = digest
      else state.goalHash = digest
    }
    const resultText = blocksText(result.content)
    state.lastToolText = `${exec.name}: ${resultText.slice(0, 120)}`
    const toolDigest = sha256Hex(canonicalJson({
      name: exec.name,
      arguments: exec.arguments,
      result: resultText,
      goal: state.goalHash,
      todo: state.todoHash,
    }))
    if (state.lastProgressHash !== undefined && state.lastProgressHash === toolDigest) {
      state.repeatCount += 1
    } else {
      state.lastProgressHash = toolDigest
      state.repeatCount = 1
    }
    if (state.repeatCount >= settings.noProgressThreshold && settings.noProgressThreshold > 0) {
      markExceeded(state, {
        metric: 'noProgress',
        limit: settings.noProgressThreshold,
        observed: state.repeatCount,
        reason: 'no-progress loop detected (combined tool/result/goal/todo hash unchanged)',
      })
    }
    if (state.consecutiveFailures >= settings.maxConsecutiveFailures && settings.maxConsecutiveFailures > 0) {
      markExceeded(state, {
        metric: 'consecutiveFailures',
        limit: settings.maxConsecutiveFailures,
        observed: state.consecutiveFailures,
        reason: 'consecutive tool failures budget exceeded',
      })
    }
    return downstream
  })
}
