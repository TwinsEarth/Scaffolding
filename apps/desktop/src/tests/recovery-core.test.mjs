// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.2–v2.4.5 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { planManagerLossRecovery, describeRecoveryPlan } from '../client-mode/recovery-scope.ts'
import { planHolderRecovery, HOLDER_RECOVERY_BUDGET_MS } from '../client-mode/holder-recovery.ts'
import { classifyCrash, describeCrashPolicy } from '../client-mode/crash-policy.ts'
import { replayJournal, isReplayIdempotent } from '../client-mode/journal-replay.ts'

test('manager loss restores external items and keeps self optimization', () => {
  const plan = planManagerLossRecovery({
    externalThrottles: [{ pid: 1 }],
    externalFreezes: [{ pid: 2 }],
    selfOptimizations: [{ key: 'priority' }],
    session: { inputActive: true },
  })
  assert.equal(plan.restoreExternal.length, 2)
  assert.equal(plan.restoreExternal[0].action, 'restore-priority')
  assert.equal(plan.restoreExternal[1].action, 'resume')
  assert.equal(plan.keepSelf[0].action, 'keep')
  assert.equal(plan.restoreSelf, false)
  assert.deepEqual(plan.deferred, ['input-active'])
  assert.match(describeRecoveryPlan(plan), /保留自身优化 1 个/)
})

test('holder recovery prefers an auto-restore, then watchdog, then journal', () => {
  assert.equal(planHolderRecovery({ osBuild: 22_000, handlesClosed: true }).plan, 'auto-restore')
  assert.equal(planHolderRecovery({ osBuild: 19_000, watchdogAvailable: true }).plan, 'watchdog-compensation')
  assert.equal(planHolderRecovery({ osBuild: 19_000, journalEntries: 2 }).plan, 'journal-replay')
  assert.equal(planHolderRecovery({ osBuild: 19_000 }).code, 'no-recovery-path')
})

test('holder recovery over the 10s budget is degraded', () => {
  const result = planHolderRecovery({ osBuild: 22_000, handlesClosed: true, startedAt: 0, now: HOLDER_RECOVERY_BUDGET_MS + 1 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'recovery-budget-exceeded')
})

test('a renderer crash never becomes a systemic recovery', () => {
  const renderer = classifyCrash({ kind: 'renderer' })
  assert.equal(renderer.systemic, false)
  assert.equal(renderer.restoreExternal, false)
  const main = classifyCrash({ kind: 'main' })
  assert.equal(main.systemic, true)
  assert.equal(main.restoreExternal, true)
  assert.match(describeCrashPolicy(main), /Watchdog/)
  assert.equal(classifyCrash({}).code, 'unknown-crash-kind')
})

test('journal replay is reverse-order and boots to standard', () => {
  const entries = [
    { pid: 1, startTicks: 'a', action: 'suspend', phase: 'suspended' },
    { pid: 2, startTicks: 'b', action: 'priority', phase: 'applied' },
    { pid: 3, startTicks: 'c', action: 'suspend', phase: 'completed' },
  ]
  const result = replayJournal(entries)
  assert.deepEqual(result.order, [2, 1])
  assert.equal(result.bootMode, 'standard')
  assert.equal(result.replayed.length, 2)
  assert.equal(result.completed[0].phase, 'completed')
})

test('replaying the same journal twice is idempotent', () => {
  const entries = [{ pid: 1, startTicks: 'a', action: 'suspend' }]
  const first = replayJournal(entries)
  const second = replayJournal(entries)
  assert.equal(isReplayIdempotent(first.replayed, second.replayed), true)
  assert.equal(isReplayIdempotent(first.replayed, [{ pid: 9 }]), false)
})
