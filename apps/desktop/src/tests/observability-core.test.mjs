// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.0–v2.7.4 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateMetricSample, describeMetricDictionary, METRIC_DEFINITIONS } from '../client-mode/metric-dictionary.ts'
import { createStageSampler, STAGE_BOUNDARIES } from '../client-mode/sampling.ts'
import { redactLogRecord, scanLogRecord } from '../client-mode/log-redaction.ts'
import { createTraceRegistry } from '../client-mode/trace-correlation.ts'
import { buildEvidenceBundle, verifyEvidenceBundle } from '../client-mode/evidence-bundle.ts'

test('only registered metrics with exact labels pass', () => {
  assert.equal(validateMetricSample({ name: 'invented_count', value: 1 }).code, 'unregistered-metric')
  assert.equal(validateMetricSample({ name: 'mode_begin_ms', value: 10, labels: { mode: 'standard' } }).ok, true)
  assert.equal(validateMetricSample({ name: 'mode_begin_ms', value: 10 }).code, 'missing-label')
  assert.equal(validateMetricSample({ name: 'mode_begin_ms', value: 10, labels: { mode: 'x', pid: 1 } }).code, 'unknown-label')
  assert.equal(validateMetricSample({ name: 'execution_ms', value: -1, labels: { mode: 'x', result: 'ok' } }).code, 'negative-value')
  assert.match(describeMetricDictionary(), /queue_depth \(count, gauge\)/)
  assert.equal(Object.keys(METRIC_DEFINITIONS).length, 8)
})

test('stage sampling uses fixed boundaries and counts drops', () => {
  let clock = 0
  const sampler = createStageSampler(() => clock)
  assert.equal(sampler.mark('op1', 'preflight').ok, true)
  clock = 100
  sampler.mark('op1', 'scan')
  clock = 250
  sampler.mark('op1', 'apply')
  assert.equal(sampler.mark('op1', 'invented-stage').code, 'unknown-stage')
  assert.equal(sampler.mark('op1', 'scan').code, 'duplicate-stage')
  clock = 260
  sampler.mark('op1', 'journal')
  clock = 300
  sampler.mark('op1', 'done')
  const closed = sampler.close('op1')
  assert.equal(closed.spans.length, 4)
  assert.equal(closed.spans[1].ms, 150)
  assert.equal(sampler.droppedCount, 2)
  assert.equal(STAGE_BOUNDARIES.includes('done'), true)
})

test('logs keep allowlisted fields and redact secrets and paths', () => {
  const { record, removed } = redactLogRecord({
    event: 'mode-begin',
    mode: 'performance',
    token: 'abc',
    detail: 'C:\\Users\\fangw\\secret.txt',
    note: 'token=abcdef',
  })
  assert.deepEqual(record, { event: 'mode-begin', mode: 'performance' })
  assert.equal(removed.includes('token'), true)
  assert.equal(scanLogRecord({ event: 'ok' }).ok, true)
  assert.equal(scanLogRecord({ event: 'x', path: '/Users/fang/x' }).ok, false)
})

test('trace events without a trace are orphans', () => {
  const registry = createTraceRegistry()
  assert.equal(registry.record('ghost', 'accepted').code, 'orphan-event')
  registry.open('op1', 'standard')
  assert.equal(registry.open('op1', 'standard').code, 'duplicate-trace')
  registry.record('op1', 'accepted')
  registry.record('op1', 'executing')
  const closed = registry.close('op1', { state: 'done' })
  assert.equal(closed.trace.events.length, 2)
  assert.equal(registry.record('op1', 'journal').code, 'closed-trace')
  assert.equal(registry.orphans.length, 2)
})

test('an evidence bundle needs commands and a matching hash', () => {
  assert.equal(buildEvidenceBundle({ files: [{ name: 'a.txt', content: 'x' }] }).code, 'missing-commands')
  const bundle = buildEvidenceBundle({
    files: [{ name: 'a.txt', content: 'hello' }],
    commands: ['node --test ci/tests/x.test.mjs'],
    notRun: ['真机安装'],
  })
  assert.equal(bundle.ok, true)
  assert.equal(bundle.manifest.entries[0].bytes, 5)
  assert.equal(verifyEvidenceBundle(bundle).ok, true)
  bundle.manifest.notRun.push('tampered')
  assert.equal(verifyEvidenceBundle(bundle).code, 'manifest-hash-mismatch')
})
