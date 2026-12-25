// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.3 CPU Set selection tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { selectPerformanceCpuSets, verifyCpuSets, describeCpuSetPlan } from '../client-mode/cpu-set.ts'

const HYBRID = {
  cpus: [
    { id: 0, efficiencyClass: 0 },
    { id: 1, efficiencyClass: 0 },
    { id: 2, efficiencyClass: 0 },
    { id: 3, efficiencyClass: 0 },
    { id: 4, efficiencyClass: 1 },
    { id: 5, efficiencyClass: 1 },
  ],
}

test('the fastest efficiency class is selected without hardcoded ids', () => {
  const plan = selectPerformanceCpuSets(HYBRID)
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.cpuIds, [4, 5])
  assert.equal(plan.efficiencyClass, 1)
  assert.equal(plan.skipped, 4)
})

test('a homogeneous topology is skipped, not faked', () => {
  const plan = selectPerformanceCpuSets({ cpus: [{ id: 0, efficiencyClass: 0 }, { id: 1, efficiencyClass: 0 }] })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'homogeneous-topology')
  assert.match(describeCpuSetPlan(plan), /homogeneous-topology/)
})

test('missing efficiency data and empty topology are unsupported', () => {
  assert.equal(selectPerformanceCpuSets({ cpus: [] }).reason, 'no-topology')
  assert.equal(selectPerformanceCpuSets({ cpus: [{ id: 0 }] }).reason, 'no-efficiency-data')
})

test('all cores in the top class is a homogeneous topology and is skipped', () => {
  const plan = selectPerformanceCpuSets({ cpus: [{ id: 0, efficiencyClass: 1 }, { id: 1, efficiencyClass: 1 }, { id: 2, efficiencyClass: 1 }] })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'homogeneous-topology')
})

test('readback must match the selected set exactly (order-insensitive)', () => {
  assert.equal(verifyCpuSets({ expected: [4, 5], readback: [5, 4] }).ok, true)
  assert.equal(verifyCpuSets({ expected: [4, 5], readback: [4] }).code, 'cpu-set-mismatch')
  assert.equal(verifyCpuSets({ expected: [4], readback: null }).code, 'cpu-set-unverified')
})

test('the plan text never claims a measured speedup', () => {
  const text = describeCpuSetPlan(selectPerformanceCpuSets(HYBRID))
  assert.match(text, /EfficiencyClass=1/)
  assert.doesNotMatch(text, /提升|%/ )
})
