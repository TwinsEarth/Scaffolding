// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.0 contract tests. Run with:
//   node --test --experimental-strip-types ci/tests/mode-contract.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MODE_CONTRACT_VERSION,
  MODE_IDS,
  MODE_PHASES,
  MODE_ERRORS,
  FORBIDDEN_INTENT_FIELDS,
  MODE_INTENT_SCHEMA,
  advancePhase,
  isModeId,
  isSettledPhase,
  toLegacyPhase,
  describeModeError,
  validateAgainstSchema,
  parseModeIntent,
  forbiddenIntentFields,
  acceptedEnvelope,
  progressEnvelope,
  resultEnvelope,
} from '../client-mode/mode-contract.ts'

import { DSH_MODES as LEGACY_MODES } from '../client-mode/dsh-mode.ts'

test('contract exposes 2.1.0 and the three modes', () => {
  assert.equal(MODE_CONTRACT_VERSION, '2.1.0')
  assert.deepEqual([...MODE_IDS], ['standard', 'performance', 'hibernate'])
  assert.ok(Object.isFrozen(MODE_IDS))
  assert.equal(MODE_IDS.includes('deep-freeze'), false)
})

test('contract mode list matches the shipped controller (no drift)', () => {
  assert.deepEqual([...MODE_IDS], [...LEGACY_MODES])
})

test('all six phases are declared once', () => {
  assert.deepEqual([...MODE_PHASES], ['idle', 'accepted', 'applying', 'active', 'rolling_back', 'degraded'])
  assert.equal(new Set(MODE_PHASES).size, MODE_PHASES.length)
})

test('happy path: idle -> accepted -> applying -> active', () => {
  const accepted = advancePhase('idle', 'accept')
  assert.equal(accepted.ok, true)
  assert.equal(accepted.phase, 'accepted')

  const applying = advancePhase(accepted.phase, 'start')
  assert.equal(applying.ok, true)
  assert.equal(applying.phase, 'applying')

  const active = advancePhase(applying.phase, 'commit')
  assert.equal(active.ok, true)
  assert.equal(active.phase, 'active')
  assert.equal(isSettledPhase(active.phase), true)
})

test('rollback path: applying -> rolling_back -> degraded -> idle', () => {
  assert.equal(advancePhase('applying', 'fail').phase, 'rolling_back')
  assert.equal(advancePhase('rolling_back', 'residual').phase, 'degraded')
  assert.equal(advancePhase('degraded', 'recover').phase, 'idle')
})

test('cancel before execution returns to idle without side effects', () => {
  assert.equal(advancePhase('accepted', 'cancel').phase, 'idle')
})

test('illegal transitions are rejected with a stable code', () => {
  const cases = [
    ['idle', 'start'],
    ['idle', 'commit'],
    ['accepted', 'commit'],
    ['active', 'applying'],
    ['active', 'accept'],
    ['degraded', 'active'],
    ['degraded', 'accept'],
    ['rolling_back', 'commit'],
    ['rolling_back', 'accept'],
  ]
  for (const [phase, event] of cases) {
    const result = advancePhase(phase, event)
    assert.equal(result.ok, false, `${phase} + ${event} must be illegal`)
    assert.equal(result.code, 'illegal-transition')
    assert.equal(result.from, phase)
    assert.equal(result.event, event)
  }
})

test('every declared phase and event is accepted by the reducer signature', () => {
  for (const phase of MODE_PHASES) {
    for (const event of ['accept', 'start', 'commit', 'fail', 'cancel', 'compensated', 'residual', 'recover', 'reset']) {
      const result = advancePhase(phase, event)
      assert.equal(typeof result.ok, 'boolean')
      if (result.ok) assert.ok(MODE_PHASES.includes(result.phase))
    }
  }
})

test('mode guard accepts only the three enums', () => {
  for (const mode of MODE_IDS) assert.equal(isModeId(mode), true)
  for (const value of ['turbo', 'PERFORMANCE', '', null, undefined, 3, {}]) assert.equal(isModeId(value), false)
})

test('legacy phase mapping never reports active work as settled', () => {
  const expected = {
    idle: 'idle',
    accepted: 'applying',
    applying: 'applying',
    active: 'idle',
    rolling_back: 'applying',
    degraded: 'degraded',
  }
  for (const phase of MODE_PHASES) assert.equal(toLegacyPhase(phase), expected[phase])
})

test('parseModeIntent accepts every mode with a legal request id', () => {
  for (const mode of MODE_IDS) {
    const parsed = parseModeIntent({ mode, requestId: `req-${mode}-42` })
    assert.equal(parsed.ok, true)
    assert.equal(parsed.intent.mode, mode)
    assert.equal(parsed.intent.requestId, `req-${mode}-42`)
    assert.ok(Object.isFrozen(parsed.intent))
  }
})

test('parseModeIntent rejects malformed payloads', () => {
  const badPayloads = [
    null,
    undefined,
    [],
    'performance',
    42,
    {},
    { mode: 'performance' },
    { requestId: 'abc' },
    { mode: 'turbo', requestId: 'abc' },
    { mode: 'PERFORMANCE', requestId: 'abc' },
    { mode: 'performance', requestId: '' },
    { mode: 'performance', requestId: 'a'.repeat(129) },
    { mode: 'performance', requestId: 'has space' },
    { mode: 'performance', requestId: 'bad/slash' },
  ]
  for (const payload of badPayloads) {
    const parsed = parseModeIntent(payload)
    assert.equal(parsed.ok, false, `must reject ${JSON.stringify(payload)}`)
    assert.ok(['invalid-mode', 'invalid-request'].includes(parsed.code))
    assert.ok(parsed.issues.length > 0)
  }
})

test('invalid mode is distinguished from a generic bad request', () => {
  const parsed = parseModeIntent({ mode: 'turbo', requestId: 'abc' })
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, 'invalid-mode')
})

test('renderer cannot smuggle process identity through the intent', () => {
  for (const field of FORBIDDEN_INTENT_FIELDS) {
    const payload = { mode: 'performance', requestId: 'abc', [field]: field === 'pids' ? [1, 2] : 'x' }
    const parsed = parseModeIntent(payload)
    assert.equal(parsed.ok, false, `field ${field} must be rejected`)
    assert.equal(parsed.code, 'invalid-request')
    assert.ok(parsed.issues.some((issue) => issue.field === `$.${field}`))
    assert.deepEqual([...forbiddenIntentFields(payload)], [field])
  }
})

test('unknown extra fields are rejected even when harmless-looking', () => {
  const parsed = parseModeIntent({ mode: 'performance', requestId: 'abc', priority: 'high' })
  assert.equal(parsed.ok, false)
  assert.ok(parsed.issues.some((issue) => issue.rule === 'additionalProperties'))
})

test('schema is the executable source of truth', () => {
  assert.equal(MODE_INTENT_SCHEMA.additionalProperties, false)
  assert.deepEqual([...MODE_INTENT_SCHEMA.required], ['mode', 'requestId'])
  assert.deepEqual([...MODE_INTENT_SCHEMA.properties.mode.enum], [...MODE_IDS])

  const direct = validateAgainstSchema(MODE_INTENT_SCHEMA, { mode: 'hibernate', requestId: 'ok-1' })
  assert.equal(direct.ok, true)

  const wrongType = validateAgainstSchema(MODE_INTENT_SCHEMA, { mode: 'hibernate', requestId: 7 })
  assert.equal(wrongType.ok, false)
  assert.ok(wrongType.issues.some((issue) => issue.field === '$.requestId' && issue.rule === 'type:string'))
})

test('error catalogue is complete and stable', () => {
  const required = [
    'invalid-mode',
    'invalid-request',
    'unsupported-platform',
    'mother-only',
    'helper-unavailable',
    'operation-in-progress',
    'administrator-required',
    'uac-cancelled',
    'broker-unavailable',
    'broker-protocol-rejected',
    'policy-rejected',
    'journal-unreadable',
    'state-unreadable',
    'accepted-timeout',
    'execution-timeout',
    'cancelled',
    'compensation-incomplete',
    'internal-error',
    'illegal-transition',
    'request-conflict',
    'queue-full',
  ]
  for (const code of required) {
    const spec = describeModeError(code)
    assert.ok(spec, `${code} must exist`)
    assert.ok(spec.message.length > 0)
    assert.equal(typeof spec.retryable, 'boolean')
  }
  assert.equal(describeModeError('not-a-code'), null)
  assert.equal(Object.keys(MODE_ERRORS).length, required.length)
})

test('error retryability matches the security model', () => {
  assert.equal(describeModeError('administrator-required').retryable, false)
  assert.equal(describeModeError('uac-cancelled').retryable, true)
  assert.equal(describeModeError('operation-in-progress').retryable, true)
  assert.equal(describeModeError('broker-protocol-rejected').retryable, false)
  assert.equal(describeModeError('compensation-incomplete').retryable, false)
})

test('accepted envelope carries operationId but never claims success', () => {
  const envelope = acceptedEnvelope({ operationId: 'op-1', requestId: 'req-1', mode: 'performance' })
  assert.equal(envelope.ok, true)
  assert.equal(envelope.accepted, true)
  assert.equal(envelope.phase, 'applying')
  assert.equal(envelope.operationId, 'op-1')
  assert.equal(envelope.requestId, 'req-1')
  assert.equal(envelope.contractVersion, '2.1.0')
  assert.ok(Object.isFrozen(envelope))
  assert.throws(() => acceptedEnvelope({ operationId: '', requestId: 'r', mode: 'performance' }), /operationId-required/)
  assert.throws(() => acceptedEnvelope({ operationId: 'op', requestId: '', mode: 'performance' }), /requestId-required/)
  assert.throws(() => acceptedEnvelope({ operationId: 'op', requestId: 'r', mode: 'turbo' }), /invalid-mode/)
})

test('progress envelope clamps and never exceeds total', () => {
  assert.deepEqual(
    { ...progressEnvelope({ operationId: 'op', phase: 'applying', done: 12, total: 5 }) },
    { contractVersion: '2.1.0', operationId: 'op', phase: 'applying', done: 5, total: 5, cancelled: false },
  )
  assert.equal(progressEnvelope({ operationId: 'op', phase: 'applying', done: -3, total: 5 }).done, 0)
  assert.equal(progressEnvelope({ operationId: 'op', phase: 'applying', done: 1, total: -9 }).total, 0)
  assert.equal(progressEnvelope({ operationId: 'op', phase: 'applying', done: 1, total: 2, cancelled: true }).cancelled, true)
})

test('result envelope fails closed on unknown codes', () => {
  const ok = resultEnvelope({ operationId: 'op', ok: true, mode: 'performance', phase: 'active' })
  assert.equal(ok.ok, true)
  assert.equal(ok.code, null)

  const failed = resultEnvelope({ operationId: 'op', ok: false, mode: 'standard', phase: 'degraded', code: 'compensation-incomplete' })
  assert.equal(failed.ok, false)
  assert.equal(failed.message, '部分设置未能恢复')
  assert.equal(failed.retryable, false)

  const unknown = resultEnvelope({ operationId: 'op', ok: false, mode: 'standard', phase: 'degraded', code: 'made-up' })
  assert.equal(unknown.code, 'internal-error')
  assert.equal(unknown.ok, false)

  const lying = resultEnvelope({ operationId: 'op', ok: true, mode: 'standard', phase: 'degraded', code: 'cancelled' })
  assert.equal(lying.ok, false, 'a code must always win over a claimed ok')
})
