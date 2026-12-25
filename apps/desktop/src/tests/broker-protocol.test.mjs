// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.3 broker protocol tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseBrokerFrame, checkPipeAcl, createConnectionGate, MAX_FRAME_BYTES } from '../client-mode/broker-protocol.ts'

test('a valid frame parses and reports its size', () => {
  const frame = JSON.stringify({ op: 'beginTransaction', txId: 'tx-1', requestId: 'req-1' })
  const result = parseBrokerFrame(frame)
  assert.equal(result.ok, true)
  assert.equal(result.message.txId, 'tx-1')
  assert.equal(result.bytes, Buffer.byteLength(frame))
})

test('oversized, malformed and unknown frames fail closed', () => {
  assert.equal(parseBrokerFrame('x'.repeat(MAX_FRAME_BYTES + 1)).code, 'frame-too-large')
  assert.equal(parseBrokerFrame('{nope').code, 'malformed-frame')
  assert.equal(parseBrokerFrame('[]').code, 'malformed-frame')
  assert.equal(parseBrokerFrame(JSON.stringify({ op: 'exec' })).code, 'unknown-op')
})

test('extra fields are refused rather than ignored', () => {
  const result = parseBrokerFrame(JSON.stringify({ op: 'ping', pid: 42 }))
  assert.equal(result.code, 'schema-extra-field')
  assert.deepEqual(result.fields, ['pid'])
})

test('evaluate requires a selection and an action', () => {
  assert.equal(parseBrokerFrame(JSON.stringify({ op: 'evaluate' })).code, 'schema-invalid')
  assert.equal(parseBrokerFrame(JSON.stringify({ op: 'evaluate', selection: { image: 'a.exe' }, action: 'freeze' })).ok, true)
})

test('ACL requires the same SID and session', () => {
  assert.equal(checkPipeAcl({ clientSid: 'S-1', brokerSid: 'S-1', clientSession: 1, brokerSession: 1 }).ok, true)
  assert.equal(checkPipeAcl({ clientSid: 'S-1', brokerSid: 'S-2', clientSession: 1, brokerSession: 1 }).code, 'acl-sid-mismatch')
  assert.equal(checkPipeAcl({ clientSid: 'S-1', brokerSid: 'S-1', clientSession: 1, brokerSession: 2 }).code, 'acl-session-mismatch')
  assert.equal(checkPipeAcl({}).code, 'acl-unknown-sid')
})

test('one connection, one transaction at a time', () => {
  const gate = createConnectionGate()
  assert.equal(gate.begin('tx').code, 'connection-closed')
  gate.open()
  assert.equal(gate.open().code, 'single-connection-only')
  assert.equal(gate.begin('tx-1').ok, true)
  assert.equal(gate.begin('tx-2').code, 'transaction-in-progress')
  assert.equal(gate.end('tx-2').code, 'transaction-mismatch')
  assert.equal(gate.end('tx-1').ok, true)
  assert.equal(gate.end('tx-1').code, 'no-transaction')
})
