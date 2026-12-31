import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished } from 'vitest'
import OutcomeEvalService, { type OutcomeRecord } from '@deepseek-ai/dsh-outcome-eval'

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'outcome-eval-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

async function mount(dataDir: string, extra: Record<string, unknown> = {}): Promise<{ ctx: Context; service: OutcomeEvalService }> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(OutcomeEvalService, { dataDir, ...extra })
  return { ctx, service: ctx.outcomeEval }
}

function fakeSession(id = 'session-1'): Session {
  return { id } as unknown as Session
}

function event(type: string, data: Record<string, unknown>): SessionEvent {
  return { type, data, seq: 0, time: 1 } as unknown as SessionEvent
}

function emitBus(ctx: Context, name: string, payload: unknown): void {
  (ctx as unknown as { emit(name: string, payload: unknown): void }).emit(name, payload)
}

describe('outcome evaluation feedback loop (v3.4.9)', () => {
  it('collects session outcomes with feedback, approvals, route and cost into a durable dataset', async () => {
    const dataDir = dir()
    const { ctx, service } = await mount(dataDir)
    emitBus(ctx, 'model-router/decision', { sessionId: 'session-1', chosen: { provider: 'deepseek', model: 'flash' } })
    emitBus(ctx, 'model-router/cost', { sessionId: 'session-1', costUsd: 0.012, usage: { inputTokens: 100, outputTokens: 20 } })
    const session = fakeSession()
    ctx.emit('session/event', session, event('user/message', { content: [{ type: 'text', text: '修复登录测试' }] }))
    ctx.emit('session/event', session, event('tool/call', { name: 'bash', arguments: '{}' }))
    ctx.emit('session/event', session, event('tool/result', { message: { isError: true }, error: { code: 'TEST_FAILED' } }))
    ctx.emit('session/event', session, event('approval/asked', { id: 'a1', toolName: 'bash' }))
    ctx.emit('session/event', session, event('approval/decided', { id: 'a1', outcome: 'allowed-once' }))
    ctx.emit('session/event', session, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    ctx.emit('session/event', session, event('feedback/message-put', { item: { rating: 'positive', note: 'good' } }))

    const outcomes = service.listOutcomes()
    expect(outcomes).toHaveLength(1)
    const outcome = outcomes[0] as OutcomeRecord
    expect(outcome).toMatchObject({
      sessionId: 'session-1', status: 'success', positiveFeedback: true, toolCalls: 1, toolFailures: 1,
      approvalsRequested: 1, approvalsAllowed: 1, route: { provider: 'deepseek', model: 'flash' }, costUsd: 0.012,
      inputTokens: 100, outputTokens: 20, unresolvedErrors: ['TEST_FAILED'],
    })
    expect(service.datasetStats()).toMatchObject({ total: 1, success: 1, positiveFeedback: 1, costUsd: 0.012 })

    const restarted = await mount(dataDir)
    expect(restarted.service.listOutcomes()).toHaveLength(1)
  })

  it('runs golden tasks, replays red-team cases, and persists a fail-closed release gate', async () => {
    const { service } = await mount(dir())
    service.registerGoldenTask({ id: 'golden-1', title: 'workspace edit', prompt: 'fix the test', tags: ['coding'] })
    const failed = await service.evaluateReleaseGate({
      executor: { run: () => ({ status: 'failed', score: 0, detail: 'regression' }) },
    })
    expect(failed.passed).toBe(false)
    expect(failed.reasons.some(reason => reason.startsWith('golden-pass-rate-below-threshold'))).toBe(true)
    expect(failed.redTeamPassRate).toBe(1)

    const passed = await service.evaluateReleaseGate({
      executor: { run: () => ({ status: 'passed', score: 1 }) },
    })
    expect(passed).toMatchObject({ passed: true, goldenPassRate: 1, redTeamPassRate: 1, reasons: [] })
    expect(service.releaseGate()?.passed).toBe(true)
  })

  it('derives optimization hints, applies route demotions explicitly, and auto-distills positive sessions', async () => {
    const dataDir = dir()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const demoted: string[] = []
    ctx.provide('modelRouter', { setRouteHealth(route: { provider: string; model: string }) { demoted.push(`${route.provider}/${route.model}`) } })
    const extracted: Array<{ sessionId: string; name: string }> = []
    ctx.provide('skillLearning', {
      extractCandidate(evidence: { sessionId: string }, draft: { name: string }) {
        extracted.push({ sessionId: evidence.sessionId, name: draft.name })
        return { id: draft.name }
      },
    })
    await ctx.plugin(OutcomeEvalService, { dataDir })
    const service = ctx.outcomeEval
    for (const sessionId of ['bad-1', 'bad-2']) {
      emitBus(ctx, 'model-router/decision', { sessionId, chosen: { provider: 'deepseek', model: 'weak' } })
      const session = fakeSession(sessionId)
      ctx.emit('session/event', session, event('tool/result', { message: { isError: true }, error: { code: 'TIMEOUT' } }))
      ctx.emit('session/event', session, event('turn/end', { turn: 1, reason: { kind: 'error' } }))
    }
    const good = fakeSession('good-1')
    ctx.emit('session/event', good, event('user/message', { content: [{ type: 'text', text: '生成并验证发布清单' }] }))
    ctx.emit('session/event', good, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    ctx.emit('session/event', good, event('feedback/message-put', { item: { rating: 'positive' } }))

    const hints = service.optimizationHints()
    expect(hints.routeDemotions.map(item => `${item.route.provider}/${item.route.model}`)).toContain('deepseek/weak')
    expect(hints.memoryLessons).toHaveLength(2)
    expect(hints.skillCandidateSessions).toContain('good-1')
    expect(service.applyOptimizations().applied).toHaveLength(0)
    expect(service.applyOptimizations({ demoteRoutes: true }).applied).toContain('route-demoted:deepseek/weak')
    expect(demoted).toContain('deepseek/weak')
    expect(extracted.some(item => item.sessionId === 'good-1')).toBe(true)
  })
})
