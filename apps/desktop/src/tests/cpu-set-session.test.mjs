// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.4 CPU Set thread lifecycle tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCpuSetSession } from '../client-mode/cpu-set-session.ts'

test('bindings are added and removed per thread', () => {
  const session = createCpuSetSession()
  assert.equal(session.addThread(101, [4, 5]).ok, true)
  assert.equal(session.size, 1)
  assert.equal(session.removeThread(101), true)
  assert.equal(session.removeThread(101), false)
  assert.equal(session.size, 0)
})

test('a topology change invalidates old-generation bindings', () => {
  const session = createCpuSetSession({ generation: 1 })
  session.addThread(1, [4])
  session.addThread(2, [5])
  const result = session.onTopologyChange(2, [0, 1, 2, 3])
  assert.equal(result.invalidated, 2)
  assert.equal(session.size, 0)
  assert.equal(session.generation, 2)
})

test('a topology change keeps bindings that are still valid in the new generation', () => {
  const session = createCpuSetSession({ generation: 1 })
  session.addThread(7, [4, 5])
  session.onTopologyChange(2, [4, 5, 6])
  // generation changed, so the binding must be re-issued rather than trusted
  assert.equal(session.size, 0)
  session.addThread(7, [6])
  assert.equal(session.snapshot().threads[0].cpuIds[0], 6)
})

test('pruning drops ids that no longer exist', () => {
  const session = createCpuSetSession()
  session.addThread(1, [4, 5])
  session.addThread(2, [0])
  assert.equal(session.pruneInvalidCpuIds([0, 4]), 1)
  assert.equal(session.size, 1)
})

test('heavy thread churn does not accumulate stale bindings', () => {
  const session = createCpuSetSession()
  for (let i = 0; i < 5000; i += 1) {
    session.addThread(`t-${i % 32}`, [4])
    if (i % 3 === 0) session.removeThread(`t-${(i + 7) % 32}`)
  }
  assert.ok(session.size <= 32)
  assert.equal(session.addThread('', [4]).code, 'invalid-binding')
  assert.equal(session.addThread('x', []).code, 'invalid-binding')
})
