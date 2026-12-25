// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.5 power advisor tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { POWER_SCHEMES, advisePowerScheme, describePowerAdvice, mayReuseEvidence } from '../client-mode/power-advisor.ts'

test('the high-performance scheme is reported as already optimal', () => {
  const advice = advisePowerScheme(POWER_SCHEMES.highPerformance.toUpperCase())
  assert.equal(advice.reason, 'already-optimal')
  assert.equal(advice.elevationRequired, false)
})

test('a different scheme is never changed by the advisor', () => {
  const advice = advisePowerScheme(POWER_SCHEMES.balanced)
  assert.equal(advice.action, 'none')
  assert.equal(advice.reason, 'different-scheme-not-changed')
  assert.equal(advice.elevationRequired, true)
  assert.equal(advice.suggested, POWER_SCHEMES.highPerformance)
})

test('an unreadable GUID is unknown and modifies nothing', () => {
  assert.equal(advisePowerScheme('nonsense').code, 'power-scheme-unknown')
  assert.equal(advisePowerScheme(null).action, 'none')
  assert.match(describePowerAdvice(advisePowerScheme(null)), /未做任何修改/)
})

test('same-scheme evidence cannot be reused for a different scheme', () => {
  const same = { guid: POWER_SCHEMES.highPerformance, elevationRequired: false }
  assert.equal(mayReuseEvidence(same, POWER_SCHEMES.highPerformance), true)
  assert.equal(mayReuseEvidence(same, POWER_SCHEMES.balanced), false)
  assert.equal(mayReuseEvidence(null, POWER_SCHEMES.highPerformance), false)
})
