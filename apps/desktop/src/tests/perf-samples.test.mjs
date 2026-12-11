// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.8 performance sampling tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { PERF_LOAD_VERSION, median, createPerfCollector } from '../client-mode/perf-samples.ts'

function collector(lags) {
  let index = 0
  return createPerfCollector({
    loadVersion: PERF_LOAD_VERSION,
    machine: 'test-machine',
    now: () => index++,
    readLag: () => lags[Math.min(index, lags.length - 1)],
    readCpu: () => 12.5,
    readMemory: () => 512,
  })
}

test('median handles odd and even counts', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
  assert.equal(median([]), null)
})

test('without a baseline there is no percentage', () => {
  const c = collector([10, 12, 14])
  c.record(); c.record(); c.record()
  const report = c.summarize(null)
  assert.equal(report.ok, false)
  assert.equal(report.code, 'insufficient-baseline')
  assert.equal(report.percent, null)
  assert.equal(report.samples.length, 3)
})

test('a comparable baseline yields a median delta and percent', () => {
  const baseline = { loadVersion: PERF_LOAD_VERSION, machine: 'test-machine', repeats: 3, samples: [{ lagMs: 20 }, { lagMs: 20 }, { lagMs: 20 }] }
  const c = collector([10, 10, 10])
  c.record(); c.record(); c.record()
  const report = c.summarize(baseline)
  assert.equal(report.ok, true)
  assert.equal(report.baselineMedianMs, 20)
  assert.equal(report.currentMedianMs, 10)
  assert.equal(report.deltaMs, -10)
  assert.equal(report.percent, -50)
})

test('version, machine and repeat mismatches are refused', () => {
  const base = { loadVersion: PERF_LOAD_VERSION, machine: 'test-machine', repeats: 2, samples: [{ lagMs: 10 }, { lagMs: 10 }] }
  const c = collector([5, 5])
  c.record(); c.record()
  assert.equal(c.summarize({ ...base, loadVersion: 'old' }).code, 'baseline-version-mismatch')
  assert.equal(c.summarize({ ...base, machine: 'other' }).code, 'baseline-machine-mismatch')
  assert.equal(c.summarize({ ...base, repeats: 3 }).code, 'baseline-repeat-mismatch')
  assert.equal(c.summarize({ ...base, samples: [{ lagMs: 0 }, { lagMs: 0 }] }).code, 'baseline-unusable')
})

test('raw samples always retain context', () => {
  const c = collector([7, 8])
  c.record('warmup')
  const report = c.summarize(null)
  assert.equal(report.context.loadVersion, PERF_LOAD_VERSION)
  assert.equal(report.samples[0].workingSetMB, 512)
  assert.equal(report.samples[0].label, 'warmup')
})
