// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7 train hub wiring tests.
// 运行（cwd = E:\WB\FangPlus\worktrees\Weng）：
//   node --test --experimental-strip-types ci/tests/trains-v27.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV27Hub, V27_VERSIONS } from '../client-mode/trains/v27.ts'
import { createStageSampler } from '../client-mode/sampling.ts'
import { buildEvidenceBundle, verifyEvidenceBundle } from '../client-mode/evidence-bundle.ts'
import { compareRuns } from '../client-mode/compare-runs.ts'
import { analyzeSoak } from '../client-mode/soak-summary.ts'
import { evaluatePerformanceGate } from '../client-mode/perf-gate.ts'
import { labelEvidence, mergeEvidence } from '../client-mode/evidence-label.ts'

function makeCtx(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v27-'))
  return {
    dataDir,
    platform: process.platform,
    role: 'mother',
    mode: 'standard',
    phase: 'idle',
    helperPath: '',
    osBuild: 22000,
    journalEntries: 0,
    suspended: 0,
    now: Date.now(),
    modeConfigPath: path.join(dataDir, 'dsh-mode.json'),
    ...overrides,
  }
}

test('hub exposes the v2.7 train and all ten versions', () => {
  const hub = createV27Hub()
  assert.equal(hub.train, 'v2.7')
  assert.deepEqual([...hub.versions], [...V27_VERSIONS])
})

// ---------- v2.7.1 sampling ----------

test('v2.7.1 sampling reports a real measured window', () => {
  const hub = createV27Hub()
  const ctx = makeCtx({ now: 1_700_000_000_000 })
  const status = hub.status(ctx)
  const s = status.sampling
  assert.ok(Number.isFinite(s.elapsedMs) && s.elapsedMs >= 0)
  assert.ok(s.workingSetBytes > 0, 'working set bytes come from real rss')
  assert.ok(s.heapUsedBytes > 0, 'heap used bytes come from real v8 stats')
  assert.equal(s.batch.length, 3)
  assert.equal(s.dropped, 0)
  assert.equal(s.at, ctx.now)
})

test('v2.7.1 sampling: unknown and duplicate stages are dropped (反例)', () => {
  const sampler = createStageSampler(() => 1000)
  const rejected = sampler.mark('op-1', 'not-a-stage')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'unknown-stage')
  sampler.mark('op-1', 'accepted')
  const duplicate = sampler.mark('op-1', 'accepted')
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'duplicate-stage')
  assert.equal(sampler.droppedCount, 2)
})

test('v2.7.1 sampling: changing ctx.now changes the recorded sample (改输入→输出变)', () => {
  const hub = createV27Hub()
  const first = hub.status(makeCtx({ now: 1_700_000_000_000 })).sampling
  const second = hub.status(makeCtx({ now: 1_700_000_000_500 })).sampling
  assert.equal(first.at, 1_700_000_000_000)
  assert.equal(second.at, 1_700_000_000_500)
  assert.notEqual(first.operationId, second.operationId)
})

// ---------- v2.7.4 evidence bundle ----------

test('v2.7.4 evidence bundle writes real bytes under dataDir and verifies', () => {
  const hub = createV27Hub()
  const ctx = makeCtx({ journalEntries: 5 })
  const bundle = hub.status(ctx).bundle
  assert.equal(bundle.ok, true)
  assert.ok(bundle.path.startsWith(ctx.dataDir), 'bundle stays inside dataDir')
  assert.ok(bundle.bytes > 0)
  assert.equal(bundle.verified, true)
  assert.equal(bundle.entries, 3)
  assert.ok(bundle.manifestSha256.length === 64)
  const body = JSON.parse(fs.readFileSync(bundle.path, 'utf8'))
  assert.equal(body.platform, ctx.platform)
  assert.deepEqual(body.versions, [...V27_VERSIONS])
  assert.ok(body.commands.length >= 1)
})

test('v2.7.4 evidence bundle: missing commands and tampered manifest are refused (反例)', () => {
  const rejected = buildEvidenceBundle({ files: [], commands: [] })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'missing-commands')

  const bundle = buildEvidenceBundle({ files: [{ name: 'a.json', content: '{}' }], commands: ['node --test x'] })
  assert.equal(verifyEvidenceBundle({ ok: false, manifest: bundle.manifest, manifestSha256: 'x' }).code, 'invalid-bundle')
  const tampered = verifyEvidenceBundle({ ok: true, manifest: bundle.manifest, manifestSha256: 'deadbeef' })
  assert.equal(tampered.ok, false)
  assert.equal(tampered.code, 'manifest-hash-mismatch')
})

test('v2.7.4 evidence bundle: journalEntries input changes the bundle payload (改输入→输出变)', () => {
  const a = createV27Hub().status(makeCtx({ journalEntries: 0 })).bundle
  const b = createV27Hub().status(makeCtx({ journalEntries: 7 })).bundle
  assert.notEqual(a.manifestSha256, b.manifestSha256)
  const aCtx = JSON.parse(fs.readFileSync(a.path, 'utf8')).entries.find((entry) => entry.name === 'runtime-context.json')
  const bCtx = JSON.parse(fs.readFileSync(b.path, 'utf8')).entries.find((entry) => entry.name === 'runtime-context.json')
  assert.notEqual(aCtx.sha256, bCtx.sha256)
})

// ---------- v2.7.5 compare runs ----------

test('v2.7.5 compare runs two real batches; the first call has no baseline', () => {
  const hub = createV27Hub()
  const ctx = makeCtx()
  const first = hub.status(ctx).compare
  assert.equal(first.ok, false)
  assert.equal(first.code, 'no-baseline')
  const second = hub.status(ctx).compare
  assert.equal(second.ok, true)
  assert.ok(Number.isFinite(second.beforeMedian))
  assert.ok(Number.isFinite(second.afterMedian))
  assert.ok(['within-noise', 'slower', 'faster'].includes(second.verdict))
})

test('v2.7.5 compare runs: empty baseline and machine mismatch are refused (反例)', () => {
  assert.equal(compareRuns([], [1, 2, 3]).code, 'no-baseline')
  assert.equal(compareRuns([1, 2], []).code, 'no-current-samples')
  const mismatch = compareRuns([1, 2, 3], [1, 2, 3], { beforeMachine: 'win32:mother:22000', afterMachine: 'darwin:mother:22000' })
  assert.equal(mismatch.code, 'machine-mismatch')
  const short = compareRuns([1, 2], [1, 2, 3], { requiredRepeats: 3 })
  assert.equal(short.code, 'insufficient-repeats')
})

test('v2.7.5 compare runs: slower vs faster inputs change the verdict (改输入→输出变)', () => {
  const slower = compareRuns([10, 10, 10], [20, 20, 20], { requiredRepeats: 3 })
  assert.equal(slower.verdict, 'slower')
  assert.equal(slower.ratio, 1)
  const faster = compareRuns([10, 10, 10], [5, 5, 5], { requiredRepeats: 3 })
  assert.equal(faster.verdict, 'faster')
  assert.equal(faster.ratio, -0.5)
})

// ---------- v2.7.6 soak summary ----------

test('v2.7.6 soak summarizes a real spaced sample sequence', () => {
  const hub = createV27Hub()
  const base = 1_700_000_000_000
  for (let i = 0; i < 4; i += 1) {
    hub.status(makeCtx({ now: base + i * 61_000 }))
  }
  const soak = hub.status(makeCtx({ now: base + 4 * 61_000 })).soak
  assert.equal(soak.ok, true)
  assert.equal(soak.samples, 5)
  assert.ok(soak.durationMs >= 60_000)
  assert.ok(['stable', 'growth-trend-requires-review'].includes(soak.verdict))
  assert.equal(soak.leakProven, false)
})

test('v2.7.6 soak: too few samples and too short a duration are refused (反例)', () => {
  const few = analyzeSoak([{ at: 0, workingSetBytes: 1000 }, { at: 61_000, workingSetBytes: 1000 }], { minSamples: 3 })
  assert.equal(few.ok, false)
  assert.equal(few.code, 'insufficient-samples')
  const short = analyzeSoak(
    [{ at: 0, workingSetBytes: 1000 }, { at: 1000, workingSetBytes: 1000 }, { at: 2000, workingSetBytes: 1000 }],
    { minSamples: 3, minDurationMs: 0 },
  )
  assert.equal(short.ok, false)
  assert.equal(short.code, 'insufficient-duration')
})

test('v2.7.6 soak: rising working set flips the verdict to review (改输入→输出变)', () => {
  const flat = analyzeSoak(
    [{ at: 0, workingSetBytes: 1000 }, { at: 61_000, workingSetBytes: 1000 }, { at: 122_000, workingSetBytes: 1000 }],
    { minSamples: 3, minDurationMs: 0, thresholdBytesPerHour: 32 * 1024 * 1024 },
  )
  assert.equal(flat.verdict, 'stable')
  const rising = analyzeSoak(
    [{ at: 0, workingSetBytes: 1000 }, { at: 61_000, workingSetBytes: 2000 }, { at: 122_000, workingSetBytes: 3000 }],
    { minSamples: 3, minDurationMs: 0, thresholdBytesPerHour: 1 },
  )
  assert.equal(rising.verdict, 'growth-trend-requires-review')
  assert.ok(rising.bytesPerHour > 0)
})

// ---------- v2.7.7 performance gate ----------

test('v2.7.7 gate fails closed without a baseline and fails a real regression', () => {
  const hub = createV27Hub()
  const ctx = makeCtx()
  const first = hub.status(ctx).gate
  assert.equal(first.pass, false)
  assert.ok(first.failed.includes('working_set_bytes'))
  const wsFirst = first.rows.find((row) => row.metric === 'working_set_bytes')
  assert.equal(wsFirst.code, 'missing-baseline')

  // 真实磁盘基线：极小工作集 vs 当前真实 rss → 必须超阈值回归失败。
  fs.writeFileSync(path.join(ctx.dataDir, 'v27-perf-baseline.json'), JSON.stringify({ executionMs: 1, workingSetBytes: 1 }))
  const second = hub.status(ctx).gate
  assert.equal(second.pass, false)
  const ws = second.rows.find((row) => row.metric === 'working_set_bytes')
  assert.equal(ws.status, 'fail')
  assert.equal(ws.code, 'regression')
  assert.ok(ws.ratio > 0.1)
})

test('v2.7.7 gate: unknown metric and missing current are refused (反例)', () => {
  const unknown = evaluatePerformanceGate([{ metric: 'queue_depth', baseline: 10, current: 11 }])
  assert.equal(unknown.rows[0].status, 'fail')
  assert.equal(unknown.rows[0].code, 'unregistered-metric')
  const missingCurrent = evaluatePerformanceGate([{ metric: 'execution_ms', baseline: 100, current: NaN }])
  assert.equal(missingCurrent.rows[0].code, 'missing-current')
  const missingBaseline = evaluatePerformanceGate([{ metric: 'execution_ms', baseline: NaN, current: 100 }])
  assert.equal(missingBaseline.rows[0].code, 'missing-baseline')
})

test('v2.7.7 gate: within-budget current passes, over-budget current fails (改输入→输出变)', () => {
  const pass = evaluatePerformanceGate([{ metric: 'working_set_bytes', baseline: 1000, current: 1030 }])
  assert.equal(pass.pass, true)
  assert.equal(pass.rows[0].status, 'pass')
  const fail = evaluatePerformanceGate([{ metric: 'working_set_bytes', baseline: 1000, current: 1300 }])
  assert.equal(fail.pass, false)
  assert.equal(fail.rows[0].code, 'regression')
})

// ---------- v2.7.8 evidence label ----------

test('v2.7.8 labels real-run evidence rows with platform and osBuild', () => {
  const hub = createV27Hub()
  const ctx = makeCtx({ osBuild: 22621 })
  const labels = hub.status(ctx).labels
  assert.equal(labels.ok, true)
  assert.equal(labels.bySource['real-run'], 3)
  assert.equal(labels.bySource['NOT_RUN'], 0)
  const row = labels.rows.find((item) => item.kind === 'sampling-window')
  assert.equal(row.platform, ctx.platform)
  assert.equal(row.osBuild, 22621)
  assert.equal(row.simulated, false)
})

test('v2.7.8 label: mislabeled simulation and claimed NOT_RUN are refused (反例)', () => {
  assert.equal(labelEvidence({ source: 'simulation', presentedAs: 'real-run' }).code, 'simulation-mislabeled')
  assert.equal(labelEvidence({ source: 'NOT_RUN', claimed: true }).code, 'not-run-claimed-as-done')
  assert.equal(labelEvidence({ source: 'ghost' }).code, 'missing-source-label')
  const merged = mergeEvidence([{ rows: [{ source: 'simulation', presentedAs: 'real-run' }] }])
  assert.equal(merged.ok, false)
  assert.equal(merged.code, 'simulation-mislabeled')
})

test('v2.7.8 label: adding NOT_RUN and simulation rows changes the matrix (改输入→输出变)', () => {
  const result = mergeEvidence([{
    rows: [
      { source: 'real-run', kind: 'a' },
      { source: 'NOT_RUN', kind: 'b' },
      { source: 'simulation', kind: 'c' },
    ],
  }])
  assert.equal(result.ok, true)
  assert.equal(result.bySource['real-run'], 1)
  assert.equal(result.bySource['NOT_RUN'], 1)
  assert.equal(result.bySource['simulation'], 1)
  const sim = result.rows.find((row) => row.kind === 'c')
  assert.equal(sim.simulated, true)
})
