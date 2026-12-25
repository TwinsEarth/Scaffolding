// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.5–v2.7.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { median, compareRuns } from '../client-mode/compare-runs.ts'
import { analyzeSoak, renderSoak } from '../client-mode/soak-summary.ts'
import { evaluatePerformanceGate } from '../client-mode/perf-gate.ts'
import { labelEvidence, mergeEvidence, renderEvidenceMatrix } from '../client-mode/evidence-label.ts'
import { createObservabilityClosure } from '../client-mode/observability-closure.ts'

test('comparisons refuse on missing baseline, machine mismatch and few repeats', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([1, 2]), 1.5)
  assert.equal(compareRuns([], [1, 2, 3]).code, 'no-baseline')
  assert.equal(compareRuns([1, 2, 3], [1, 2, 3], { requiredRepeats: 4 }).code, 'insufficient-repeats')
  assert.equal(compareRuns([1, 2, 3], [1, 2, 3], { beforeMachine: 'a', afterMachine: 'b' }).code, 'machine-mismatch')
  const small = compareRuns([100, 100, 100], [102, 102, 102])
  assert.equal(small.verdict, 'within-noise')
  const slower = compareRuns([100, 100, 100], [130, 130, 130])
  assert.equal(slower.verdict, 'slower')
  assert.equal(Math.round(slower.ratio * 100), 30)
})

test('soak reports a trend, never a proven leak', () => {
  assert.equal(analyzeSoak([{ at: 0, workingSetBytes: 1 }]).code, 'insufficient-samples')
  const samples = Array.from({ length: 12 }, (_, index) => ({ at: index * 300_000, workingSetBytes: 100 * 1024 ** 2 + index * 20 * 1024 ** 2 }))
  const result = analyzeSoak(samples, { minDurationMs: 60_000 })
  assert.equal(result.ok, true)
  assert.equal(result.verdict, 'growth-trend-requires-review')
  assert.equal(result.leakProven, false)
  assert.match(renderSoak(result), /不据此判定内存泄漏/)
})

test('the performance gate fails closed on missing baselines', () => {
  assert.equal(evaluatePerformanceGate([{ metric: 'mode_begin_ms', baseline: 0, current: 10 }]).pass, false)
  assert.equal(evaluatePerformanceGate([{ metric: 'unknown_ms', baseline: 1, current: 1 }]).rows[0].code, 'unregistered-metric')
  const gate = evaluatePerformanceGate([
    { metric: 'mode_begin_ms', baseline: 50, current: 52 },
    { metric: 'execution_ms', baseline: 100, current: 130 },
  ])
  assert.equal(gate.pass, false)
  assert.deepEqual(gate.failed, ['execution_ms'])
})

test('evidence labels block simulated or NOT_RUN rows from posing as real', () => {
  assert.equal(labelEvidence({ source: 'real-run' }).ok, true)
  assert.equal(labelEvidence({ source: 'guess' }).code, 'missing-source-label')
  assert.equal(labelEvidence({ source: 'simulation', presentedAs: 'real-run' }).code, 'simulation-mislabeled')
  assert.equal(labelEvidence({ source: 'NOT_RUN', claimed: true }).code, 'not-run-claimed-as-done')
  const merged = mergeEvidence([
    { rows: [{ source: 'real-run', check: 'win' }, { source: 'simulation', check: 'vector' }] },
    { rows: [{ source: 'NOT_RUN', check: 'mac' }] },
  ])
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.bySource, { 'real-run': 1, 'static-check': 0, simulation: 1, NOT_RUN: 1 })
  assert.match(renderEvidenceMatrix(merged), /NOT_RUN: 1/)
})

test('the observability closure lists every missing field', () => {
  const closure = createObservabilityClosure(['mode_begin_ms', 'queue_depth'])
  closure.record('mode_begin_ms', 'definition')
  closure.record('mode_begin_ms', 'sample')
  closure.record('mode_begin_ms', 'assertion')
  closure.record('mode_begin_ms', 'evidence', 'ci-run')
  const partial = closure.closure()
  assert.equal(partial.closed, false)
  assert.equal(partial.gaps.length, 4)
  for (const metric of ['queue_depth']) {
    closure.record(metric, 'definition')
    closure.record(metric, 'sample')
    closure.record(metric, 'assertion')
    closure.record(metric, 'evidence', 'ci-run')
  }
  assert.equal(closure.closure().closed, true)
  assert.equal(closure.record('ghost', 'definition').code, 'unknown-metric')
})
