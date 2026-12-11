// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.2 deny-first policy tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createDenyFirstPolicy, policyDigest, POLICY_VERSION } from '../client-mode/freeze-policy.ts'

const SELECTION = { image: 'game.exe', pathHash: 'abcdef0123456789' }

test('no rule means deny', () => {
  const policy = createDenyFirstPolicy()
  const verdict = policy.evaluate({ action: 'freeze', selection: SELECTION })
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.reason, 'default-deny')
})

test('an explicit allow permits exactly that action', () => {
  const policy = createDenyFirstPolicy({ rules: [{ effect: 'allow', action: 'freeze', image: 'game.exe', pathHash: SELECTION.pathHash }] })
  assert.equal(policy.evaluate({ action: 'freeze', selection: SELECTION }).allowed, true)
  assert.equal(policy.evaluate({ action: 'throttle', selection: SELECTION }).allowed, false)
})

test('deny always wins over allow', () => {
  const policy = createDenyFirstPolicy({
    rules: [
      { effect: 'allow', action: 'freeze', image: 'game.exe', pathHash: SELECTION.pathHash },
      { effect: 'deny', action: 'freeze', image: 'game.exe', pathHash: SELECTION.pathHash },
    ],
  })
  assert.equal(policy.evaluate({ action: 'freeze', selection: SELECTION }).reason, 'denied-by-rule')
})

test('a different path is a different application', () => {
  const policy = createDenyFirstPolicy({ rules: [{ effect: 'allow', action: 'freeze', image: 'game.exe', pathHash: 'ffffffffffffffff' }] })
  assert.equal(policy.evaluate({ action: 'freeze', selection: SELECTION }).allowed, false)
})

test('the digest is stable and changes with the rules', () => {
  const rules = [{ effect: 'allow', action: 'freeze', image: 'game.exe', pathHash: SELECTION.pathHash }]
  assert.equal(policyDigest(rules), policyDigest([...rules]))
  assert.notEqual(policyDigest(rules), policyDigest([]))
})

test('bypassing the UI does not help: the broker evaluation still denies', () => {
  const policy = createDenyFirstPolicy()
  const broker = policy.evaluate({ action: 'freeze', selection: SELECTION, caller: 'broker' })
  assert.equal(broker.allowed, false)
  assert.equal(broker.policyVersion, POLICY_VERSION)
  assert.equal(broker.policyDigest.length, 16)
  assert.equal(broker.caller, 'broker')
})

test('malformed requests fail closed', () => {
  const policy = createDenyFirstPolicy()
  assert.equal(policy.evaluate({ action: 'rm', selection: SELECTION }).reason, 'invalid-action')
  assert.equal(policy.evaluate({ action: 'freeze', selection: { image: 'game.exe' } }).reason, 'invalid-selection')
})
