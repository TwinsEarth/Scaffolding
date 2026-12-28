import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TOKEN_POLICY_CONFIG,
  TokenIntelligence,
  TokenLedger,
  TokenPolicyStore,
} from '../src/index.ts'

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function catchSyncCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof AgentOsError ? error.code : 'UNKNOWN'
  }
  return undefined
}

async function catchAsyncCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn()
  } catch (error) {
    return error instanceof AgentOsError ? error.code : 'UNKNOWN'
  }
  return undefined
}

describe('Token intelligence policy & budgets (Decision 1)', () => {
  it('Decision 1 defaults are 10M daily / 1M task / Flash-only / outputReserve 8192 / upgrade disabled, and unconfirmed blocks calls', async () => {
    expect(DEFAULT_TOKEN_POLICY_CONFIG).toMatchObject({
      mode: 'balanced',
      dailyLimit: 10_000_000,
      taskLimit: 1_000_000,
      outputReserve: 8_192,
      allowModelUpgrade: false,
      defaultProvider: 'deepseek-official',
      defaultModel: 'deepseek-flash',
    })
    const store = new TokenPolicyStore({ filePath: join(tempDir('tok-pol-'), 'policy.json') })
    expect(store.isConfirmed()).toBe(false)
    expect(store.snapshot.state).toBe('unconfigured')
    expect(catchSyncCode(() => store.requireConfirmed())).toBe('AGENTOS_TOKEN_UNCONFIGURED')

    const intel = new TokenIntelligence({ policyStore: store })
    expect(await catchAsyncCode(() => Promise.resolve().then(() => intel.authorizeCall({
      budgetId: 'task:t1',
      messages: [{ role: 'user', content: 'hello' }],
    })))).toBe('AGENTOS_TOKEN_UNCONFIGURED')
    expect(catchSyncCode(() => intel.openTaskBudget('t1'))).toBe('AGENTOS_TOKEN_UNCONFIGURED')
  })

  it('relaxing limits or enabling model upgrade reverts confirmed config to unconfigured; tightening stays confirmed; disk round-trips', () => {
    const file = join(tempDir('tok-pol-re-'), 'policy.json')
    const store = new TokenPolicyStore({ filePath: file })
    store.confirm()
    expect(store.isConfirmed()).toBe(true)
    expect(store.snapshot.state).toBe('confirmed')

    // Tightening dailyLimit keeps confirmed state and updates hash.
    const beforeHash = store.snapshot.configHash
    store.updateSettings({ dailyLimit: 5_000_000 })
    expect(store.isConfirmed()).toBe(true)
    expect(store.snapshot.configHash).not.toBe(beforeHash)

    // Increasing dailyLimit above current requires reconfirmation and writes pendingDraft.
    store.updateSettings({ dailyLimit: 20_000_000 })
    expect(store.isConfirmed()).toBe(false)
    expect(store.snapshot.state).toBe('unconfigured')
    expect(store.snapshot.pendingDraft?.dailyLimit).toBe(20_000_000)

    // confirm() applies pendingDraft.
    store.confirm()
    expect(store.snapshot.config.dailyLimit).toBe(20_000_000)
    expect(store.isConfirmed()).toBe(true)

    // Enabling model upgrade from false -> true also requires reconfirmation.
    store.updateSettings({ allowModelUpgrade: true })
    expect(store.isConfirmed()).toBe(false)
    store.confirm({ allowModelUpgrade: true })
    expect(store.isConfirmed()).toBe(true)
    expect(store.snapshot.config.allowModelUpgrade).toBe(true)

    // Reopen from disk preserves confirmation and config hash.
    const reopened = new TokenPolicyStore({ filePath: file })
    expect(reopened.isConfirmed()).toBe(true)
    expect(reopened.snapshot.configHash).toBe(store.snapshot.configHash)
  })

  it('model router stays on Flash by default and refuses stronger-model escalation when allowModelUpgrade is false', () => {
    const store = new TokenPolicyStore()
    store.confirm()
    const intel = new TokenIntelligence({ policyStore: store })
    const req = intel.authorizeCall({
      budgetId: 'task:r1',
      messages: [{ role: 'user', content: 'hi' }],
      requestedProvider: 'deepseek-official',
      requestedModel: 'deepseek-pro',
      benefitScore: 100,
    })
    expect(req.decision.model).toBe('deepseek-flash')
    expect(req.decision.provider).toBe('deepseek-official')
    expect(req.decision.upgraded).toBe(false)
    intel.releaseReservation(req.reservationId)
  })

  it('TokenLedger enforces reservations, settlement idempotency, and daily hard-stop', () => {
    const ledger = new TokenLedger(1_000)
    expect(catchSyncCode(() => ledger.reserve('task:x', 10))).toBe('AGENTOS_BUDGET_NOT_FOUND')
    ledger.openBudget('task:x', 600, 'task')
    const r1 = ledger.reserve('task:x', 200, 'res-1')
    expect(r1.amount).toBe(200)
    expect(ledger.getBudget('task:x')?.reserved).toBe(200)
    // Exceeding remaining task budget fails.
    expect(catchSyncCode(() => ledger.reserve('task:x', 500))).toBe('AGENTOS_BUDGET_EXHAUSTED')

    const s1 = ledger.settle('res-1', 180)
    expect(s1.settledTokens).toBe(180)
    expect(s1.source).toBe('provider')
    // Double settlement rejected.
    expect(catchSyncCode(() => ledger.settle('res-1', 180))).toBe('AGENTOS_OPERATION_CONFLICT')
    expect(ledger.getBudget('task:x')?.used).toBe(180)

    // Release returns reservation back to available budget.
    const r2 = ledger.reserve('task:x', 300)
    ledger.release(r2.reservationId)
    expect(ledger.getBudget('task:x')?.reserved).toBe(0)
    expect(ledger.status().dailyUsed).toBe(180)
  })

  it('evaluate returns compact/checkpoint or block-ask-user at task limit and hard-stop when daily limit exhausted', () => {
    const store = new TokenPolicyStore()
    store.confirm({ dailyLimit: 20_000, taskLimit: 10_000, outputReserve: 1_000 })
    const intel = new TokenIntelligence({ policyStore: store, stateDirectory: join(tempDir('tok-intel-'), 'state') })

    // Open a task budget capped at 4_000 so task hard limit triggers cleanly.
    intel.openTaskBudget('small', 4_000)
    const longMsgs = [{ role: 'user', content: 'word '.repeat(40_000) }]
    const nearLimit = intel.evaluate({
      budgetId: 'task:small',
      messages: longMsgs,
      preserve: { constraints: ['c1'], acceptanceCriteria: ['a1'], pendingSteps: ['s1'] },
    })
    expect(['compact-checkpoint', 'block-ask-user', 'hard-stop']).toContain(nearLimit.kind)
    expect(nearLimit.allowed).toBe(false)
    expect(intel.getCheckpoint('task:small')).toBeDefined()

    // Exhaust daily budget via real ledger reserve + settle on a separate budget, then evaluate.
    const ledger = intel.ledger
    ledger.openBudget('task:daily-seed', 20_000, 'task')
    const seedRes = ledger.reserve('task:daily-seed', 19_000)
    ledger.settle(seedRes.reservationId, 20_000)
    expect(ledger.status().dailyUsed).toBe(20_000)

    const dailyHit = intel.evaluate({
      budgetId: 'task:small',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(dailyHit.allowed).toBe(false)
    expect(dailyHit.kind).toBe('hard-stop')
  })
})
