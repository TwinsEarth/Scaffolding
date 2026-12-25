// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.4 broker auth tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createBrokerAuth, redactAuthError } from '../client-mode/broker-auth.ts'

const TOKEN = '0123456789abcdef'

function makeAuth(over = {}) {
  let clock = 1000
  const auth = createBrokerAuth({ token: TOKEN, now: () => clock, ...over })
  return { auth, advance: (ms) => { clock += ms } }
}

test('a correct token and fresh nonce are accepted', () => {
  const { auth } = makeAuth()
  const result = auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001', caller: 'main' })
  assert.equal(result.ok, true)
  assert.equal(result.caller, 'main')
})

test('a wrong token is rejected without echoing it', () => {
  const { auth } = makeAuth()
  const result = auth.authorize({ token: 'wrong-token-0000', nonce: 'nonce-0000000001' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'invalid-token')
  assert.equal(JSON.stringify(result).includes('wrong-token'), false)
})

test('replaying the same nonce is rejected the second time', () => {
  const { auth } = makeAuth()
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001' }).ok, true)
  const second = auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001' })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'replay-detected')
})

test('a nonce becomes reusable only after the TTL', () => {
  const { auth, advance } = makeAuth({ nonceTtlMs: 500 })
  auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001' })
  advance(400)
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001' }).code, 'replay-detected')
  advance(200)
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'nonce-0000000001' }).ok, true)
})

test('the rate limit trips inside one window and recovers after it', () => {
  const { auth, advance } = makeAuth({ maxRequestsPerWindow: 3, windowMs: 1000 })
  for (let i = 0; i < 3; i += 1) assert.equal(auth.authorize({ token: TOKEN, nonce: `nonce-000000000${i}` }).ok, true)
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'nonce-0000000009' }).code, 'rate-limited')
  advance(1001)
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'nonce-0000000010' }).ok, true)
})

test('malformed nonces fail closed and errors stay redacted', () => {
  const { auth } = makeAuth()
  assert.equal(auth.authorize({ token: TOKEN, nonce: 'short' }).code, 'invalid-nonce')
  assert.deepEqual(redactAuthError({ code: 'replay-detected', token: TOKEN }), { ok: false, code: 'replay-detected' })
})
