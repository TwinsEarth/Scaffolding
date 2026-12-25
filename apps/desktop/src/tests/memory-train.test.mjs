// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.5–v2.5.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateStartupPreflight, describePreflight, PREFLIGHT_ACTIONS } from '../client-mode/startup-preflight.ts'
import { createPressureMonitor } from '../client-mode/pressure-monitor.ts'
import { buildResourcePanel, renderResourcePanel } from '../client-mode/resource-panel.ts'
import { planWorkspaceTrim, recordTrimResult } from '../client-mode/workspace-trim.ts'
import { evaluateSimulatedVectors, buildMemoryReport } from '../client-mode/memory-matrix.ts'

test('preflight never performs a remedy', () => {
  const reject = evaluateStartupPreflight({ requestedGB: 80, physicalGB: 64, pageFileGB: 16 })
  assert.equal(reject.level, 'hard-reject')
  assert.equal(reject.autoRemedy, false)
  assert.deepEqual(reject.actions, [...PREFLIGHT_ACTIONS])
  assert.match(describePreflight(reject), /不自动切模式/)
  assert.equal(evaluateStartupPreflight({ requestedGB: 8, physicalGB: 64, pageFileGB: 16 }).level, 'allow')
  assert.equal(evaluateStartupPreflight({ requestedGB: 48, physicalGB: 64, pageFileGB: 16 }).level, 'soft-warn')
})

test('pressure monitor has hysteresis and a cooldown', () => {
  let clock = 0
  const monitor = createPressureMonitor({ now: () => clock, cooldownMs: 30_000 })
  assert.equal(monitor.sample({ commitRatio: 0.95 }).alarms.length, 1)
  clock += 1_000
  assert.equal(monitor.sample({ commitRatio: 0.95 }).alarms.length, 0)
  // falling just below critical is not enough; hysteresis keeps it critical
  clock += 40_000
  assert.equal(monitor.sample({ commitRatio: 0.88 }).metrics.commit, 'critical')
  assert.equal(monitor.sample({ commitRatio: 0.8 }).metrics.commit, 'elevated')
  assert.equal(monitor.sample({ commitRatio: 0.5 }).metrics.commit, 'normal')
})

test('the panel ranks one snapshot and marks exited processes unknown', () => {
  const panel = buildResourcePanel({
    at: 10,
    processes: [
      { pid: 1, image: 'a.exe', workingSetBytes: 100 },
      { pid: 2, image: 'b.exe', workingSetBytes: 300 },
      { pid: 3, image: 'gone.exe', workingSetBytes: null, running: false },
    ],
  })
  assert.deepEqual(panel.rows.map((row) => row.pid), [2, 1, 3])
  assert.equal(panel.unknownCount, 1)
  const text = renderResourcePanel(panel)
  assert.match(text, /工作集减少不代表可用物理内存增加/)
  assert.match(text, /gone.exe.*unknown/)
})

test('workspace trimming is off by default and needs an explicit risk acknowledgement', () => {
  const selected = [{ image: 'game.exe', pathHash: 'abcdef0123456789' }]
  assert.equal(planWorkspaceTrim({ selected }).code, 'disabled-by-default')
  assert.equal(planWorkspaceTrim({ selected, enabled: true }).code, 'risk-acknowledgement-required')
  const plan = planWorkspaceTrim({ selected, enabled: true, acknowledgedRisk: true })
  assert.equal(plan.ok, true)
  assert.match(plan.warnings[0], /page fault/)
  const result = recordTrimResult(plan, { after: { workingSetBytes: 10 }, executed: [{ image: 'other.exe', pathHash: 'abcd' }] })
  assert.equal(result.unselectedExecutions, 1)
})

test('memory report keeps simulated and real evidence separate', () => {
  const simulated = evaluateSimulatedVectors([32])
  assert.equal(simulated[0].simulated, true)
  assert.equal(simulated[0].results.find((row) => row.requestedGB === 64).level, 'reject')
  const report = buildMemoryReport({ vectors: [16, 32, 64, 128], realHardware: [{ physicalGB: 32, note: 'laptop' }] })
  assert.equal(report.simulated.length, 4)
  assert.equal(report.real[0].simulated, false)
  assert.equal(report.hasRealEvidence, true)
  assert.match(report.note, /模拟结果只证明预算逻辑/)
})
