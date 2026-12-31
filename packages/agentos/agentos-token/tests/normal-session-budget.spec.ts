import { describe, expect, it } from 'vitest'
import { DEFAULT_NORMAL_SESSION_TOKEN_BUDGET, NormalSessionTokenBudget } from '@deepseek-ai/dsh-agentos-token'

describe('NormalSessionTokenBudget', () => {
  it('defaults mirror the AgentOS token policy (1M task / 10M daily)', () => {
    expect(DEFAULT_NORMAL_SESSION_TOKEN_BUDGET.taskLimit).toBe(1_000_000)
    expect(DEFAULT_NORMAL_SESSION_TOKEN_BUDGET.dailyLimit).toBe(10_000_000)
    expect(DEFAULT_NORMAL_SESSION_TOKEN_BUDGET.warnThresholds).toEqual([0.7, 0.9])
  })

  it('allows, warns and blocks per-session task budget and rolls daily counters by UTC day', () => {
    let now = Date.UTC(2026, 11, 31, 12, 0, 0)
    const budget = new NormalSessionTokenBudget({ taskLimit: 100, dailyLimit: 150 }, () => now)
    expect(budget.check('s1').kind).toBe('allow')
    budget.settle('s1', { inputTokens: 50, outputTokens: 20 }) // 70 task / 70 daily
    expect(budget.check('s1').kind).toBe('warn')
    expect(budget.check('s2').kind).toBe('allow') // daily 70/150 = 47%

    budget.settle('s2', { inputTokens: 25, outputTokens: 15 }) // s2=40, daily=110/150 = 73%
    expect(budget.check('s2').kind).toBe('warn')
    budget.settle('s1', { inputTokens: 20, outputTokens: 20, totalTokens: 40 }) // s1=110, daily=150/150
    const blocked = budget.check('s1')
    expect(blocked.kind).toBe('block')
    expect(blocked.code).toBe('AGENTOS_TOKEN_BUDGET_EXCEEDED')
    expect(blocked.taskUsed).toBe(110)
    expect(budget.snapshot('s1')).toMatchObject({ taskUsed: 110, dailyUsed: 150 })

    // Sessions share the daily allowance; one more estimated token blocks even a session below its task cap.
    const dailyBlocked = budget.check('s2', 1)
    expect(dailyBlocked.kind).toBe('block')
    expect(dailyBlocked.reason).toContain('daily limit')

    // Next UTC day rolls the daily counter but keeps per-session task usage until resetSession.
    now += 24 * 60 * 60 * 1000
    expect(budget.snapshot('s2').dailyUsed).toBe(0)
    expect(budget.snapshot('s2').taskUsed).toBe(40)
    expect(budget.snapshot('s1').taskUsed).toBe(110)
    expect(budget.check('s2', 60).kind).toBe('warn')
    budget.resetSession('s1')
    expect(budget.snapshot('s1').taskUsed).toBe(0)
  })
})
