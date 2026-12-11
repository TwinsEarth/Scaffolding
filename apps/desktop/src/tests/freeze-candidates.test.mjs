// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.1 candidate enumeration tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyCandidate, enumerateCandidates, unselectedExecutions, EXCLUSION_REASONS } from '../client-mode/freeze-candidates.ts'

const HASH = 'abcdef0123456789'
const row = (over = {}) => ({ pid: 500, image: 'game.exe', pathHash: HASH, ...over })
const context = (over = {}) => ({ selfPids: [1], selectedKeys: [`game.exe|${HASH}`], securityImages: ['defender.exe'], ...over })

test('a checked, ordinary application is selectable', () => {
  assert.equal(classifyCandidate(row(), context()).selectable, true)
})

test('system, service, foreground, security and self are excluded with reasons', () => {
  assert.equal(classifyCandidate(row({ isCritical: true }), context()).reason, EXCLUSION_REASONS.system)
  assert.equal(classifyCandidate(row({ isService: true }), context()).reason, EXCLUSION_REASONS.service)
  assert.equal(classifyCandidate(row(), context({ foregroundPid: 500 })).reason, EXCLUSION_REASONS.foreground)
  assert.equal(classifyCandidate(row({ image: 'Defender.exe' }), context()).reason, EXCLUSION_REASONS.security)
  assert.equal(classifyCandidate(row({ pid: 1 }), context()).reason, EXCLUSION_REASONS.self)
})

test('an unchecked application is not selectable', () => {
  assert.equal(classifyCandidate(row(), context({ selectedKeys: [] })).reason, EXCLUSION_REASONS.unselected)
})

test('neverFreeze always wins', () => {
  const key = `game.exe|${HASH}`
  assert.equal(classifyCandidate(row(), context({ neverFreezeKeys: [key] })).reason, EXCLUSION_REASONS.neverFreeze)
})

test('invalid identity is rejected before any policy', () => {
  assert.equal(classifyCandidate(row({ pid: 0 }), context()).reason, EXCLUSION_REASONS.invalid)
  assert.equal(classifyCandidate(row({ pathHash: 'nope' }), context()).reason, EXCLUSION_REASONS.invalid)
})

test('enumeration separates selectable from excluded', () => {
  const result = enumerateCandidates([row(), row({ pid: 600, image: 'svc.exe', isService: true }), row({ pid: 700, image: 'other.exe' })], context())
  assert.equal(result.selectedCount, 1)
  assert.equal(result.excludedCount, 2)
  assert.equal(result.excluded[0].reason, EXCLUSION_REASONS.service)
})

test('unselected executions are counted, and must be zero', () => {
  assert.equal(unselectedExecutions([`game.exe|${HASH}`], [{ image: 'game.exe', pathHash: HASH }]), 0)
  assert.equal(unselectedExecutions([`game.exe|${HASH}`], [{ image: 'evil.exe', pathHash: HASH }]), 1)
})
