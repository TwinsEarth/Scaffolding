// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.2 EcoQoS tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { readEcoQos, planEcoQosDisable, planEcoQosRestore, verifyEcoQos } from '../client-mode/eco-qos.ts'

test('enabled and disabled are read from the execution-speed bit', () => {
  assert.equal(readEcoQos({ controlMask: 1, stateMask: 1 }).state, 'enabled')
  assert.equal(readEcoQos({ controlMask: 1, stateMask: 0 }).state, 'disabled')
})

test('an unreadable mask is unknown, not "disabled"', () => {
  assert.equal(readEcoQos(null).state, 'unknown')
  assert.equal(readEcoQos({ controlMask: 1 }).state, 'unknown')
  assert.equal(readEcoQos({ controlMask: 0, stateMask: 0 }).reason, 'execution-speed-not-controlled')
})

test('disable records the original masks and refuses unknown input', () => {
  const reading = readEcoQos({ controlMask: 1, stateMask: 1 })
  const plan = planEcoQosDisable(reading)
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.expected, { controlMask: 1, stateMask: 0 })
  assert.deepEqual(plan.original, { controlMask: 1, stateMask: 1 })

  const refused = planEcoQosDisable({ state: 'unknown', reason: 'no-masks' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'ecoqos-unknown')
})

test('restore without an original is refused, never guessed', () => {
  assert.equal(planEcoQosRestore(null).code, 'original-unknown')
  assert.equal(planEcoQosRestore({ controlMask: 1 }).code, 'original-unknown')
  assert.deepEqual(planEcoQosRestore({ controlMask: 1, stateMask: 1 }).expected, { controlMask: 1, stateMask: 1 })
})

test('verification compares the throttled bit, not formatting', () => {
  const expected = { controlMask: 1, stateMask: 0 }
  assert.equal(verifyEcoQos({ expected, readback: readEcoQos({ controlMask: 1, stateMask: 0 }) }).ok, true)
  assert.equal(verifyEcoQos({ expected, readback: readEcoQos({ controlMask: 1, stateMask: 1 }) }).code, 'ecoqos-mismatch')
  assert.equal(verifyEcoQos({ expected, readback: { state: 'unknown' } }).code, 'ecoqos-unverified')
})
