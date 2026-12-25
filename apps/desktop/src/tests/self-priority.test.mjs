// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.1 self-priority policy tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SELF_PRIORITY_LEVELS,
  resolveSelfPriority,
  assertSelfTarget,
  verifySelfPriority,
  describeSelfPriorityPlan,
} from '../client-mode/self-priority.ts'

test('each mode has a concrete default priority', () => {
  assert.equal(resolveSelfPriority({ mode: 'performance' }).priority, 'above-normal')
  assert.equal(resolveSelfPriority({ mode: 'standard' }).priority, 'normal')
  assert.equal(resolveSelfPriority({ mode: 'hibernate' }).priority, 'normal')
})

test('REALTIME is refused in every spelling', () => {
  for (const request of ['realtime', 'REALTIME', 'RealTime']) {
    const result = resolveSelfPriority({ mode: 'performance', request })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'realtime-forbidden')
  }
})

test('HIGH requires an explicit policy grant', () => {
  assert.equal(resolveSelfPriority({ mode: 'performance', request: 'high' }).code, 'high-requires-policy')
  const granted = resolveSelfPriority({ mode: 'performance', request: 'high', allowHigh: true })
  assert.equal(granted.ok, true)
  assert.equal(granted.priority, 'high')
})

test('unknown priorities and modes fail closed', () => {
  assert.equal(resolveSelfPriority({ mode: 'performance', request: 'turbo' }).code, 'invalid-priority')
  assert.equal(resolveSelfPriority({ mode: 'turbo' }).code, 'invalid-mode')
})

test('a request can only target the calling instance itself', () => {
  assert.equal(assertSelfTarget({ targetPid: 10, selfPid: 10 }).ok, true)
  assert.equal(assertSelfTarget({ targetPid: 11, selfPid: 10 }).code, 'foreign-process-target')
  assert.equal(assertSelfTarget({ targetPid: 0, selfPid: 0 }).code, 'invalid-pid')
})

test('readback must equal the requested level', () => {
  assert.equal(verifySelfPriority({ expected: 'above-normal', readback: 'above-normal' }).ok, true)
  assert.equal(verifySelfPriority({ expected: 'above-normal', readback: 'AboveNormal' }).ok, true)
  const mismatch = verifySelfPriority({ expected: 'above-normal', readback: 'normal' })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'priority-mismatch')
  assert.equal(verifySelfPriority({ expected: 'above-normal' }).code, 'priority-unverified')
})

test('every plan names a readback, no plan claims success', () => {
  assert.equal(describeSelfPriorityPlan('performance'), 'performance → above-normal（回读 GetPriorityClass）')
  assert.equal(describeSelfPriorityPlan('performance', { request: 'high' }), '不允许：high-requires-policy')
  assert.deepEqual(SELF_PRIORITY_LEVELS.includes('realtime'), false)
})
