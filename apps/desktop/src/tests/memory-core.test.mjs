// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.0–v2.5.4 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createMemorySnapshot, formatGiB, scanMemoryCopy, assertMemoryCopy } from '../client-mode/memory-metrics.ts'
import { collectMemory, reconcileWithReference, budgetInputs } from '../client-mode/memory-collect.ts'
import { evaluateHostHeapRequest, describeHostHeapDecision } from '../client-mode/heap-contract.ts'
import { evaluateForkHeapRequest } from '../client-mode/fork-budget.ts'
import { computeMemoryBudget, evaluateBudgetRequest } from '../client-mode/budget-formula.ts'

const GB = 1024 ** 3

test('unknown metrics are null, never zero', () => {
  const snapshot = createMemorySnapshot({ workingSetBytes: GB, privateBytes: -1 })
  assert.equal(snapshot.metrics.workingSetBytes, GB)
  assert.equal(snapshot.metrics.privateBytes, null)
  assert.equal(snapshot.unknown.includes('privateBytes'), true)
  assert.equal(snapshot.complete, false)
  const missing = createMemorySnapshot({ workingSetBytes: null, osReserveBytes: undefined })
  assert.equal(missing.metrics.workingSetBytes, null)
  assert.equal(missing.metrics.osReserveBytes, null)
  assert.equal(missing.unknown.includes('workingSetBytes'), true)
})

test('GiB formatting and misleading copy rejection', () => {
  assert.equal(formatGiB(GB), '1.0 GiB')
  assert.equal(formatGiB(null), 'unknown')
  assert.equal(scanMemoryCopy('工作集减少 2 GiB').ok, true)
  assert.equal(scanMemoryCopy('释放物理内存 4 GiB').ok, false)
  assert.throws(() => assertMemoryCopy('freed RAM'), /misleading/)
})

test('a failed collector reports unknown and keeps failures', async () => {
  const result = await collectMemory({
    readSystem: async () => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('wmi down') },
    readProcesses: async () => [{ pid: 1, image: 'a.exe', workingSetBytes: GB }],
    now: () => 42,
  })
  assert.equal(result.ok, false)
  assert.equal(result.system.complete, false)
  assert.equal(result.at, 42)
  assert.equal(result.processes[0].workingSetBytes, GB)
  assert.equal(result.failures[0].code, 'query-failed')
})

test('reconciliation tolerates small differences and flags big ones', () => {
  const sample = { metrics: { workingSetBytes: 100, commitBytes: 200, pageFileBytes: null } }
  assert.equal(reconcileWithReference(sample, { workingSetBytes: 102, commitBytes: 200 }).ok, true)
  assert.equal(reconcileWithReference(sample, { workingSetBytes: 200 }).ok, false)
  assert.equal(budgetInputs({ metrics: { commitBytes: null, pageFileBytes: 5 } }).commitBytes, null)
})

test('Host heap keeps 1–16 GiB and exposes clamps', () => {
  assert.equal(evaluateHostHeapRequest(8).effective, 8)
  assert.equal(evaluateHostHeapRequest(0).code, 'below-min')
  assert.equal(evaluateHostHeapRequest(32).code, 'above-max')
  const clamped = evaluateHostHeapRequest(32, { clamp: true })
  assert.equal(clamped.effective, 16)
  assert.match(describeHostHeapDecision(clamped), /请求 32 GiB → 生效 16 GiB/)
})

test('32 GiB physical rejects a 64 GiB fork heap', () => {
  const result = evaluateForkHeapRequest({ requestedGB: 64, physicalGB: 32, pageFileGB: 8 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'exceeds-available-budget')
  assert.match(result.message, /64 GiB/)
  assert.equal(evaluateForkHeapRequest({ requestedGB: 64, physicalGB: 128, pageFileGB: 32 }).ok, true)
  assert.equal(evaluateForkHeapRequest({ requestedGB: 513, physicalGB: 128 }).code, 'above-max')
})

test('the budget formula keeps page-file unknown visible', () => {
  assert.equal(computeMemoryBudget({ physicalGB: 32 }).code, 'pagefile-unknown')
  const budget = computeMemoryBudget({ physicalGB: 64, pageFileGB: 16 })
  assert.equal(budget.known, true)
  assert.equal(budget.availableGB, 78)
})

test('48 GiB on 64 GiB physical warns, 80 GiB rejects', () => {
  const budget = computeMemoryBudget({ physicalGB: 64, pageFileGB: 16 })
  assert.equal(evaluateBudgetRequest(48, budget).level, 'warn')
  assert.equal(evaluateBudgetRequest(80, budget).level, 'reject')
  assert.equal(evaluateBudgetRequest(16, budget).level, 'ok')
  assert.equal(evaluateBudgetRequest(8, computeMemoryBudget({ physicalGB: 32 })).level, 'warn')
})
