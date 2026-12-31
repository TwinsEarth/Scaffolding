import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, onTestFinished } from 'vitest'
import ModelRouterService, { type ModelRouterConfig } from '@deepseek-ai/dsh-model-router'

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'model-router-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

const successChunks = (text: string, inputTokens = 1_000_000, outputTokens = 1_000_000): StreamChunk[] => [
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens, outputTokens } },
  { type: 'finish', reason: { kind: 'stop' } },
]

const errorChunks = (code: string, message = 'provider failed'): StreamChunk[] => [
  { type: 'finish', reason: { kind: 'error', failure: { code, message } } },
]

class ScriptedAdapter extends LlmAdapter {
  calls: GenerateOptions[] = []
  constructor(private readonly handler: (options: GenerateOptions) => StreamChunk[]) { super() }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield* this.handler(options)
  }
}

async function mount(
  adapter: ScriptedAdapter,
  config: Partial<ModelRouterConfig> = {},
): Promise<{ ctx: Context; router: ModelRouterService; dataDir: string }> {
  const dataDir = tempDir()
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['primary', 'backup', 'explicit', 'cheap'], adapter)
  await ctx.plugin(ModelRouterService, {
    dataDir,
    routes: [
      { provider: 'primary', model: 'large', capabilities: ['tools', 'vision'], contextWindow: 128_000, inputUsdPerMillion: 5, outputUsdPerMillion: 15, latencyMs: 500 },
      { provider: 'backup', model: 'medium', capabilities: ['tools'], contextWindow: 64_000, inputUsdPerMillion: 1, outputUsdPerMillion: 2, latencyMs: 300 },
      { provider: 'cheap', model: 'small', capabilities: ['tools'], contextWindow: 32_000, inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2, latencyMs: 100 },
    ],
    fallbacks: [{ provider: 'backup', model: 'medium' }],
    ...config,
  })
  return { ctx, router: ctx.modelRouter, dataDir }
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

const baseOptions = (sessionId = 'session-1'): GenerateOptions => ({
  provider: 'primary', model: 'large', messages: [],
  sessionId: sessionId as NonNullable<GenerateOptions['sessionId']>,
})

describe('model router 2.0 and cost ledger', () => {
  it('always prefers explicit user selection and filters by capability/context/cost/latency otherwise', async () => {
    const adapter = new ScriptedAdapter(() => successChunks('ok'))
    const { router } = await mount(adapter)
    const explicit = router.resolveRoute({ provider: 'explicit', model: 'huge', constraints: { maxInputUsdPerMillion: 0.001, capabilities: ['vision'] }, purpose: 'chat' })
    expect(explicit.route).toEqual({ provider: 'explicit', model: 'huge' })
    expect(explicit.decision.explicit).toBe(true)
    expect(explicit.decision.reason).toBe('explicit-user-selection')
    const selected = router.resolveRoute({ primary: { provider: 'primary', model: 'large' }, constraints: { capabilities: ['tools'], minContextTokens: 100_000 } })
    expect(selected.route).toEqual({ provider: 'primary', model: 'large' })
    expect(selected.decision.explicit).toBe(false)
    expect(selected.decision.candidates).toHaveLength(1)
    expect(() => router.resolveRoute({ primary: { provider: 'primary', model: 'large' }, constraints: { capabilities: ['tools'], minContextTokens: 1_000_000 } })).toThrow(/No configured route/u)
    const aux = router.selectAuxiliary('memory-extraction', { provider: 'primary', model: 'large' })
    expect(aux).toEqual({ provider: 'cheap', model: 'small' })
    expect(router.decisions().at(-1)?.reason).toBe('auxiliary-cheapest-eligible-route')
  })

  it('falls back on primary 429/quota/5xx failure and records explainable decisions', async () => {
    const adapter = new ScriptedAdapter(options => options.provider === 'primary' ? errorChunks('HTTP_429', 'rate limited') : successChunks('from-backup'))
    const { ctx, router } = await mount(adapter)
    const events: string[] = []
    router.resolveRoute({ purpose: 'x' })
    const chunks = await collect(ctx.llm.stream(baseOptions('s-429')))
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'from-backup')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error')).toBe(false)
    expect(adapter.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['primary/large', 'backup/medium'])
    const decisions = router.decisions()
    const fallbackDecision = decisions.find(decision => decision.kind === 'fallback')!
    expect(fallbackDecision.chosen).toEqual({ provider: 'backup', model: 'medium' })
    expect(fallbackDecision.failureCode).toBe('HTTP_429')
    expect(fallbackDecision.reason).toContain('HTTP_429')
    expect(fallbackDecision.sessionId).toBe('s-429')
    // a quota failure with no remaining fallback yields a terminal error chunk
    const quotaAdapter = new ScriptedAdapter(() => errorChunks('QUOTA', 'quota exhausted'))
    const { ctx: quotaCtx } = await mount(quotaAdapter, { fallbacks: [] })
    const quotaChunks = await collect(quotaCtx.llm.stream(baseOptions('s-quota')))
    expect(quotaChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    void events
  })

  it('opens a circuit after repeated retryable failures and health-check failures route to fallback', async () => {
    const adapter = new ScriptedAdapter(options => options.provider === 'primary' ? errorChunks('SERVER', 'boom') : successChunks('healthy'))
    const { ctx, router } = await mount(adapter, { failureThreshold: 2, cooldownMs: 60_000 })
    await collect(ctx.llm.stream(baseOptions('s-1')))
    await collect(ctx.llm.stream(baseOptions('s-2')))
    const primaryCallsBefore = adapter.calls.filter(call => call.provider === 'primary').length
    expect(primaryCallsBefore).toBe(2)
    const chunks = await collect(ctx.llm.stream(baseOptions('s-3')))
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'healthy')).toBe(true)
    // circuit-open path skips primary entirely
    expect(adapter.calls.filter(call => call.provider === 'primary').length).toBe(2)
    expect(router.decisions().some(decision => decision.kind === 'circuit-open' && decision.failureCode === 'CIRCUIT_OPEN')).toBe(true)
    // explicit health failure also routes to fallback
    adapter.calls = []
    router.setRouteHealth({ provider: 'primary', model: 'large' }, false)
    await collect(ctx.llm.stream(baseOptions('s-4')))
    expect(adapter.calls.some(call => call.provider === 'primary')).toBe(false)
  })

  it('does not fallback on non-retryable failures or after visible output', async () => {
    const adapter = new ScriptedAdapter(() => errorChunks('INVALID_REQUEST', 'bad request'))
    const { ctx, router } = await mount(adapter)
    const chunks = await collect(ctx.llm.stream(baseOptions('s-bad')))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(adapter.calls).toHaveLength(1)
    expect(router.decisions().some(decision => decision.kind === 'fallback')).toBe(false)
    const partial = new ScriptedAdapter(options => options.provider === 'primary'
      ? [{ type: 'text-delta', index: 0, text: 'partial' }, ...errorChunks('SERVER', 'boom')]
      : successChunks('should-not-happen'))
    const { ctx: secondCtx } = await mount(partial)
    const partialChunks = await collect(secondCtx.llm.stream(baseOptions('s-partial')))
    expect(partialChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'partial')).toBe(true)
    expect(partialChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(partial.calls).toHaveLength(1)
  })

  it('records cost ledger for all sessions and reloads durable decisions after restart', async () => {
    const adapter = new ScriptedAdapter(() => successChunks('ok', 1_000_000, 1_000_000))
    const { ctx, router, dataDir } = await mount(adapter)
    await collect(ctx.llm.stream(baseOptions('session-a')))
    await collect(ctx.llm.stream({ ...baseOptions('session-b'), provider: 'backup', model: 'medium' }))
    expect(router.ledger()).toHaveLength(2)
    expect(router.ledger('session-a')).toHaveLength(1)
    expect(router.ledger('session-b')).toHaveLength(1)
    // primary/large: input 5, output 15 => 20 USD per 1M+1M; backup/medium: 1 + 2 => 3 USD
    expect(router.ledger('session-a')[0]!.costUsd).toBe(20)
    expect(router.ledger('session-b')[0]!.costUsd).toBe(3)
    const summary = router.costSummary()
    expect(summary.calls).toBe(2)
    expect(summary.sessions).toBe(2)
    expect(summary.costUsd).toBe(23)
    expect(summary.inputTokens).toBe(2_000_000)
    expect(summary.outputTokens).toBe(2_000_000)
    expect(readFileSync(join(dataDir, 'decisions.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2)
    expect(readFileSync(join(dataDir, 'costs.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2)
    // New router instance loads durable ledger/decisions from the same directory.
    const restarted = new Context()
    onTestFinished(async () => { await restarted.fiber.dispose() })
    await restarted.plugin(LlmRuntime)
    restarted.llm.registerAdapter(['primary', 'backup'], adapter)
    await restarted.plugin(ModelRouterService, { dataDir, routes: [], fallbacks: [] })
    expect(restarted.modelRouter.decisions()).toHaveLength(2)
    expect(restarted.modelRouter.ledger()).toHaveLength(2)
    expect(restarted.modelRouter.costSummary().costUsd).toBe(23)
  })
})
