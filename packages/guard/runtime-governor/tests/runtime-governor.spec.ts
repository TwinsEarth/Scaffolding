import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as RuntimeGovernor from '@deepseek-ai/dsh-runtime-governor'
import type { Config } from '@deepseek-ai/dsh-runtime-governor'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: statusAgent, status }) => {
      if (statusAgent === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function harness(config: Config, script: ConstructorParameters<typeof MockAdapter>[0]): Promise<{ ctx: Context; agent: Agent; adapter: MockAdapter; directory: string; governor: Awaited<ReturnType<Context['plugin']>> }> {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-governor-'))
  onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  const governor = await ctx.plugin(RuntimeGovernor, config)
  ctx.tools.register(defineContentToolFixture({
    name: 'probe',
    description: 'succeeds',
    parameters: {},
    async execute() { return [{ type: 'text', text: 'ok' }] },
  }))
  ctx.tools.register(defineContentToolFixture({
    name: 'failing_probe',
    description: 'always fails',
    parameters: {},
    async execute() { throw new Error('boom') },
  }))
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await createTestAgent(ctx, brandString<SessionId>('governor-session'), { provider: 'mock', model: 'mock' })
  return { ctx, agent, adapter, directory, governor }
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function usageResponse(text: string, inputTokens: number, outputTokens: number): ConstructorParameters<typeof MockAdapter>[0][number] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] as ConstructorParameters<typeof MockAdapter>[0][number]
}

describe('runtime-governor budgets and graceful stop', () => {
  it('injects runtime-warning at 70% and 90% thresholds (model-visible + telemetry)', async () => {
    const steps = 11
    const script = [
      ...Array.from({ length: steps - 1 }, (_, i) => toolCallResponse(`c${i}`, 'probe', { q: i })),
      textResponse('done'),
    ]
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 12,
      maxToolCallsPerTurn: 30,
      noProgressThreshold: 20,
      maxConsecutiveFailures: 10,
    }, script)
    send(agent, 'do work')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const warnings = events.filter((event): event is SessionEvent<'runtime/budget-warning'> => event.type === 'runtime/budget-warning')
    expect(warnings.map(event => event.data.threshold)).toEqual([0.7, 0.9])
    const modelWarnings = events.filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message' && event.data.source.kind === 'runtime-warning')
    expect(modelWarnings.length).toBeGreaterThanOrEqual(2)
    expect(modelWarnings[0]!.data.content.map(block => block.type === 'text' ? block.text : '').join('')).toContain('[runtime-warning] 运行时预算提醒')
    expect(events.some(event => event.type === 'runtime/budget-exceeded')).toBe(false)
  })

  it('stops an infinite tool loop within the step budget and persists a summary', async () => {
    const script = Array.from({ length: 30 }, (_, i) => toolCallResponse(`c${i}`, 'probe', { q: i }))
    const { ctx, agent, adapter } = await harness({
      maxStepsPerTurn: 4,
      maxToolCallsPerTurn: 30,
      noProgressThreshold: 20,
      maxConsecutiveFailures: 10,
    }, script)
    send(agent, 'loop forever')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded).toBeDefined()
    expect(exceeded?.data.metric).toBe('steps')
    expect(exceeded?.data.limit).toBe(4)
    expect(exceeded?.data.summary).toContain('steps=')
    expect(adapter.requests.length).toBeLessThanOrEqual(5)
    const summary = events.find((event): event is SessionEvent<'runtime/turn-summary'> => event.type === 'runtime/turn-summary')
    expect(summary).toBeDefined()
    // The rejected 5th attempt is recorded, but no 5th model request is issued.
    expect(summary?.data.steps).toBeLessThanOrEqual(5)
    expect(adapter.requests.length).toBeLessThanOrEqual(4)
  })

  it('stops repeated tool failures on consecutive-failure budget and emits a summary', async () => {
    const script = Array.from({ length: 10 }, (_, i) => toolCallResponse(`f${i}`, 'failing_probe', { q: i }))
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 20,
      maxToolCallsPerTurn: 30,
      noProgressThreshold: 20,
      maxConsecutiveFailures: 2,
    }, script)
    send(agent, 'keep failing')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded).toBeDefined()
    expect(exceeded?.data.metric).toBe('consecutiveFailures')
    expect(exceeded?.data.summary).toContain('consecutiveFailures=2')
    expect(events.some(event => event.type === 'runtime/turn-summary')).toBe(true)
  })

  it('detects no-progress via the combined tool/result/state hash', async () => {
    const script = Array.from({ length: 20 }, (_, i) => toolCallResponse(`n${i}`, 'probe', {}))
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 20,
      maxToolCallsPerTurn: 40,
      noProgressThreshold: 3,
      maxConsecutiveFailures: 10,
    }, script)
    send(agent, 'spin')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded).toBeDefined()
    expect(exceeded?.data.metric).toBe('noProgress')
    expect(exceeded?.data.summary).toContain('noProgressRepeats=3')
  })

  it('does not flag no-progress when arguments change each step', async () => {
    const script = [
      toolCallResponse('p1', 'probe', { q: 1 }),
      toolCallResponse('p2', 'probe', { q: 2 }),
      toolCallResponse('p3', 'probe', { q: 3 }),
      textResponse('done'),
    ]
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 10,
      maxToolCallsPerTurn: 20,
      noProgressThreshold: 2,
      maxConsecutiveFailures: 10,
    }, script)
    send(agent, 'vary')
    await waitForIdle(ctx, agent)
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'runtime/budget-exceeded')).toBe(false)
  })

  it('accounts ledger tokens exactly against adapter usage (no drift, no cross-turn double charge)', async () => {
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 10,
      maxTokensPerTurn: 100000,
      maxTokensPerSession: 100000,
    }, [
      usageResponse('one', 100, 20),
      usageResponse('two', 200, 40),
    ])
    send(agent, 'first')
    await waitForIdle(ctx, agent)
    send(agent, 'second')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const ledger = events.filter((event): event is SessionEvent<'runtime/ledger'> => event.type === 'runtime/ledger')
    const tokenDeltas = ledger.map(event => event.data.tokens ?? 0)
    expect(tokenDeltas.reduce((sum, value) => sum + value, 0)).toBe(360)
    // Injected usage is only counted once per request attempt.
    const requestTokens = ledger.filter(event => (event.data.tokens ?? 0) > 0).map(event => event.data.tokens)
    expect(requestTokens).toEqual([120, 240])
  })

  it('gracefully cancels a hung turn on the wall-clock budget and persists a summary', async () => {
    const { ctx, agent } = await harness({
      maxStepsPerTurn: 10,
      maxWallClockMsPerTurn: 60,
      maxWallClockMsPerSession: 1000,
      maxTokensPerTurn: 100000,
      maxTokensPerSession: 100000,
    }, ['hang', textResponse('never')])
    send(agent, 'hang forever')
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded).toBeDefined()
    expect(exceeded?.data.metric).toBe('wallClockMs')
    expect(exceeded?.data.summary).toContain('wallMs=')
    expect(events.some(event => event.type === 'runtime/turn-summary')).toBe(true)
  })

  it('extends per-task and per-day token budgets to ordinary sessions via agentosTokenBudget', async () => {
    const { ctx, agent, adapter } = await harness({
      maxTokensPerTurn: 100000,
      maxTokensPerSession: 100000,
      agentosTokenBudget: true,
      agentosTokenTaskLimit: 100,
      agentosTokenDailyLimit: 10000,
    }, [
      usageResponse('one', 40, 20), // 60
      usageResponse('two', 40, 20), // 120 total
      usageResponse('three', 10, 10),
    ])
    send(agent, 'first')
    await waitForIdle(ctx, agent)
    send(agent, 'second')
    await waitForIdle(ctx, agent)
    send(agent, 'third')
    await waitForIdle(ctx, agent)

    // Third turn is blocked before issuing a model call because the ordinary-session task budget is exhausted.
    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded).toBeDefined()
    expect(exceeded?.data.metric).toBe('agentosToken')
    expect(exceeded?.data.limit).toBe(100)
    expect(exceeded?.data.observed).toBe(120)
  })


  it('restores persisted ledger on governor remount/continuation and does not double-charge prior turns', async () => {
    const config = { maxStepsPerTurn: 10, maxTokensPerTurn: 100000, maxTokensPerSession: 110 }
    const { ctx, agent, adapter, governor } = await harness(config, [
      usageResponse('one', 80, 20), // 100 tokens
      toolCallResponse('c2', 'probe', { q: 2 }), // 15 tokens, then a step that must observe restored 100 + 15
      textResponse('never'),
    ])
    send(agent, 'first')
    await waitForIdle(ctx, agent)
    const before = agent.session.snapshotEvents()
      .filter((event): event is SessionEvent<'runtime/ledger'> => event.type === 'runtime/ledger')
      .map(event => event.data.tokens ?? 0).reduce((sum, value) => sum + value, 0)
    expect(before).toBe(100)

    // Simulate process restart / governor reload over the same persisted session log.
    await governor.dispose()
    await ctx.plugin(RuntimeGovernor, config)

    send(agent, 'second')
    await waitForIdle(ctx, agent)
    const events = agent.session.snapshotEvents()
    const tokenLedger = events
      .filter((event): event is SessionEvent<'runtime/ledger'> => event.type === 'runtime/ledger')
      .filter(event => (event.data.tokens ?? 0) > 0)
      .map(event => event.data.tokens)
    expect(tokenLedger).toEqual([100, 15])
    const exceeded = events.find((event): event is SessionEvent<'runtime/budget-exceeded'> => event.type === 'runtime/budget-exceeded')
    expect(exceeded?.data.metric).toBe('tokens')
    expect(exceeded?.data.limit).toBe(110)
    expect(exceeded?.data.observed).toBe(115)
    // The second model request was not issued: the restored 100 + new 15 exhausted the session budget.
    expect(adapter.requests).toHaveLength(2)
  })

})
