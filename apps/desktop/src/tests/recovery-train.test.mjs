// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.6–v2.4.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyStale, nameOnlyTarget } from '../client-mode/stale-entry.ts'
import { simulateFault, describeFaultMatrix, FAULT_SCENARIOS } from '../client-mode/fault-injection.ts'
import { createDegradedWorkbench, MAX_WORKBENCH_ATTEMPTS } from '../client-mode/degraded-workbench.ts'
import { evaluateRecoveryMatrix, renderRecoveryMatrix, REQUIRED_RECOVERY_SCENARIOS } from '../client-mode/recovery-matrix.ts'

const ENTRY = { pid: 500, startTicks: '2026-12-09T10:00:00Z', image: 'C:\\Games\\game.exe', suspendedAt: '2026-12-09T10:00:00Z' }

test('stale classification covers gone, reused, replaced, stale and fresh', () => {
  const now = Date.parse('2026-12-09T11:00:00Z')
  assert.equal(classifyStale({ entry: ENTRY, live: null, now }).kind, 'gone')
  assert.equal(classifyStale({ entry: ENTRY, live: { ...ENTRY, startTicks: 'x' }, now, platform: 'win32' }).kind, 'reused')
  assert.equal(classifyStale({ entry: ENTRY, live: { ...ENTRY, image: 'C:\\evil.exe' }, now, platform: 'win32' }).kind, 'replaced')
  assert.equal(classifyStale({ entry: ENTRY, live: ENTRY, now, maxAgeMs: 1000, platform: 'win32' }).kind, 'stale')
  assert.equal(classifyStale({ entry: ENTRY, live: ENTRY, now, platform: 'win32' }).kind, 'fresh')
})

test('a name alone can never be a recovery target', () => {
  const result = nameOnlyTarget('game.exe')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'name-only-not-recoverable')
})

test('fault simulations match their expected outcomes and are labelled simulated', async () => {
  const outcomes = {
    'vm-power-loss': async () => ({ phase: 'standard' }),
    'force-kill': async () => ({ phase: 'standard' }),
    'torn-write': async () => ({ phase: 'standard' }),
    'journal-corrupt': async () => ({ phase: 'degraded' }),
  }
  const results = []
  for (const fault of FAULT_SCENARIOS) results.push(await simulateFault(fault, outcomes))
  assert.equal(results.every((result) => result.ok && result.simulated), true)
  assert.match(describeFaultMatrix(results), /模拟，非真实断电/)
})

test('a wrong fault outcome is reported, not normalized', async () => {
  const result = await simulateFault('vm-power-loss', { 'vm-power-loss': async () => ({ phase: 'degraded' }) })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unexpected-outcome')
  assert.equal(await simulateFault('nope', {}).then((r) => r.code), 'unknown-fault')
})

test('workbench retries are keyed and bounded', async () => {
  const workbench = createDegradedWorkbench({ now: () => 0 })
  workbench.setItems([{ id: 'a', reason: 'suspend-failed' }])
  let calls = 0
  const first = await workbench.retry('a', async () => { calls += 1 })
  assert.equal(first.ok, true)
  const second = await workbench.retry('a', async () => { calls += 1 })
  assert.equal(second.cached, true)
  assert.equal(calls, 1)

  workbench.setItems([{ id: 'b', reason: 'x', attempts: MAX_WORKBENCH_ATTEMPTS }])
  assert.equal((await workbench.retry('b', async () => {})).code, 'manual-intervention')
  assert.equal(workbench.list().find((item) => item.id === 'b').status, 'manual-intervention')
})

test('workbench evidence keeps reason and attempts', () => {
  const workbench = createDegradedWorkbench()
  workbench.setItems([{ id: 'a', reason: 'readback-mismatch', attempts: 2 }])
  const evidence = workbench.exportEvidence()
  assert.equal(evidence.items[0].reason, 'readback-mismatch')
  assert.equal(evidence.items[0].attempts, 2)
})

test('recovery matrix lists every required scenario and its gaps', () => {
  const all = REQUIRED_RECOVERY_SCENARIOS.map((id) => ({ id, status: 'pass', evidence: 'sim' }))
  assert.equal(evaluateRecoveryMatrix(all).ok, true)
  const partial = evaluateRecoveryMatrix([{ id: 'X-01', status: 'pass' }])
  assert.equal(partial.ok, false)
  assert.equal(partial.gaps.length, REQUIRED_RECOVERY_SCENARIOS.length - 1)
  assert.match(renderRecoveryMatrix(partial), /NOT_RUN/)
})
