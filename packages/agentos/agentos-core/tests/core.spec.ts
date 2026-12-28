import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGENT_UNIVERSE_PRESET,
  AgentOsError,
  AuditLedger,
  DEFAULT_DAILY_TOKEN_LIMIT,
  DEFAULT_MODEL_NAME,
  DEFAULT_MODEL_PROVIDER,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  DEFAULT_TASK_TOKEN_LIMIT,
  FANG_PLUGIN_NAME,
  FANG_PLUGIN_VERSION,
  FORBIDDEN_DEFAULT_PLUGIN_NAMES,
  LOOP_LIMIT_CEILINGS,
  W2M_PLUGIN_NAME,
  W2M_PLUGIN_VERSION,
  canonicalJson,
  effectiveStageFlags,
  isAgentOsError,
  normalizeLoopLimits,
  parseFeatureFlags,
  redactSecrets,
  sha256Hex,
  stageEnabled,
} from '../src/index.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'agentos-core-'))
}

describe('AgentOS core primitives (Decisions 1, 2, 8, 9)', () => {
  it('pins Decision 1 Token defaults and Decision 2/8 bundle constants', () => {
    expect(DEFAULT_DAILY_TOKEN_LIMIT).toBe(10_000_000)
    expect(DEFAULT_TASK_TOKEN_LIMIT).toBe(1_000_000)
    expect(DEFAULT_OUTPUT_RESERVE_TOKENS).toBe(8_192)
    expect(DEFAULT_MODEL_PROVIDER).toBe('deepseek-official')
    expect(DEFAULT_MODEL_NAME).toBe('deepseek-flash')
    expect(AGENT_UNIVERSE_PRESET).toBe('agent-universe')
    expect(FANG_PLUGIN_NAME).toBe('@twinsearth/fang-dsh-plugin')
    expect(FANG_PLUGIN_VERSION).toBe('3.13.5')
    expect(W2M_PLUGIN_NAME).toBe('@twinsearth/w2m-dsh-plugin')
    expect(W2M_PLUGIN_VERSION).toBe('3.10.1')
    expect(FORBIDDEN_DEFAULT_PLUGIN_NAMES).toContain('@twinsearth/timemachine-dsh-plugin')
    expect(FORBIDDEN_DEFAULT_PLUGIN_NAMES).toContain('@twinsearth/ai-prison-dsh-plugin')
    expect(FORBIDDEN_DEFAULT_PLUGIN_NAMES).toContain('@twinsearth/dsh-2xray')
    expect(FORBIDDEN_DEFAULT_PLUGIN_NAMES).toContain('dshmarket')
    expect(FORBIDDEN_DEFAULT_PLUGIN_NAMES).toContain('@twinsearth/dsh-im')
  })

  it('computes cumulative G0 -> G1 -> G2 -> G3 feature flags (Decision 9)', () => {
    expect(effectiveStageFlags({ master: false, G0: true, G1: true, G2: true, G3: true })).toEqual({
      G0: false, G1: false, G2: false, G3: false,
    })
    expect(effectiveStageFlags({ master: true, G0: true, G1: true, G2: true, G3: true })).toEqual({
      G0: true, G1: true, G2: true, G3: true,
    })
    expect(effectiveStageFlags({ master: true, G0: true, G1: false, G2: true, G3: true })).toEqual({
      G0: true, G1: false, G2: false, G3: false,
    })
    expect(effectiveStageFlags({ master: true, G0: false, G1: true, G2: true, G3: true })).toEqual({
      G0: false, G1: false, G2: false, G3: false,
    })
    const stageTwo = { master: true, G0: true, G1: true, G2: true, G3: false }
    expect(stageEnabled(stageTwo, 'G1')).toBe(true)
    expect(stageEnabled(stageTwo, 'G3')).toBe(false)
  })

  it('parses feature flags fail-closed on non-record input', () => {
    expect(parseFeatureFlags('nope').master).toBe(false)
    const parsed = parseFeatureFlags({ master: true, G0: true })
    expect(parsed.master).toBe(true)
    expect(parsed.G0).toBe(true)
    // Omitted stage flags fall back to DEFAULT_FEATURE_FLAGS (true); cumulative stageEnabled still honors G0=false.
    expect(parsed.G1).toBe(true)
    expect(parsed.G3).toBe(true)
    expect(stageEnabled(parseFeatureFlags({ master: true, G0: false, G1: true }), 'G1')).toBe(false)
  })

  it('normalizes loop limits within fixed ceilings and never widens them', () => {
    expect(normalizeLoopLimits({ maxSubtaskDepth: 99 }).maxSubtaskDepth).toBe(LOOP_LIMIT_CEILINGS.maxSubtaskDepth)
    expect(normalizeLoopLimits({ maxTaskSteps: 10 }).maxTaskSteps).toBe(10)
    expect(normalizeLoopLimits({ maxTaskSteps: 0 }).maxTaskSteps).toBe(1)
  })

  it('uses canonical hashing independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }))
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}')
    expect(sha256Hex('abc')).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('redacts credentials, tokens, inline sk- keys, and prompt bodies', () => {
    const redacted = redactSecrets({
      apiKey: 'sk-abcdefghijklmnop123456',
      nested: { authorization: 'Bearer very-secret-token-1234' },
      text: 'call with sk-abcdefghijklmnop123456',
      prompt: 'private user prompt body',
      inputTokens: 120,
    }) as Record<string, unknown>
    const serialized = JSON.stringify(redacted)
    expect(serialized).not.toContain('sk-abcdefghijklmnop123456')
    expect(serialized).not.toContain('very-secret-token-1234')
    expect(serialized).not.toContain('private user prompt body')
    expect(redacted['apiKey']).toBe('[REDACTED]')
    expect(redacted['inputTokens']).toBe(120)
  })

  it('maintains a tamper-evident append-only audit hash chain and rejects tampered files', () => {
    const dir = join(tempDir(), 'audit')
    const audit = new AuditLedger({ directory: dir })
    const a = audit.append('universe.enter', { sessionId: 's1', apiKey: 'sk-secret-token-value-1234' }, 'host')
    const b = audit.append('universe.leave', { sessionId: 's1' }, 'host')
    expect(a.seq).toBe(1)
    expect(b.seq).toBe(2)
    expect(b.prevHash).toBe(a.hash)
    expect(JSON.stringify(a.payload)).not.toContain('sk-secret-token-value-1234')
    expect(audit.verifyChain().ok).toBe(true)
    expect(audit.list({ kindPrefix: 'universe.enter' })).toHaveLength(1)

    const reopened = new AuditLedger({ directory: dir })
    expect(reopened.verifyChain().ok).toBe(true)
    expect(reopened.list({ limit: 10 })).toHaveLength(2)

    const filePath = join(dir, 'audit.jsonl')
    const raw = readFileSync(filePath, 'utf8')
    writeFileSync(filePath, raw.replace('"universe.leave"', '"universe.enter"'), 'utf8')
    expect(isAgentOsError(catchThrown(() => new AuditLedger({ directory: dir })), 'AGENTOS_AUDIT_CHAIN_BROKEN')).toBe(true)
  })

  it('serializes interleaved writes from two ledger instances into one valid hash chain', () => {
    const dir = join(tempDir(), 'audit-concurrent')
    const first = new AuditLedger({ directory: dir })
    const second = new AuditLedger({ directory: dir })

    expect(first.append('first.a', { sessionId: 's1' }, 'host').seq).toBe(1)
    expect(second.append('second.a', { sessionId: 's1' }, 'host').seq).toBe(2)
    expect(first.append('first.b', { sessionId: 's1' }, 'host').seq).toBe(3)

    const reopened = new AuditLedger({ directory: dir })
    expect(reopened.verifyChain()).toEqual({ ok: true, count: 3 })
    expect(reopened.list().map(entry => [entry.seq, entry.kind])).toEqual([
      [1, 'first.a'],
      [2, 'second.a'],
      [3, 'first.b'],
    ])
  })

  it('constructs typed AgentOsError with code and details', () => {
    const err = new AgentOsError('AGENTOS_POLICY_DENIED', 'denied', { ruleId: 'x' })
    expect(err.code).toBe('AGENTOS_POLICY_DENIED')
    expect(err.details['ruleId']).toBe('x')
    expect(isAgentOsError(err, 'AGENTOS_POLICY_DENIED')).toBe(true)
    expect(isAgentOsError(err, 'AGENTOS_TOKEN_UNCONFIGURED')).toBe(false)
  })
})

function catchThrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}
