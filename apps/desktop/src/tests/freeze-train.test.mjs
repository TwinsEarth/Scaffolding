// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.6–v2.3.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { recheckTarget, classifyMismatch } from '../client-mode/freeze-identity.ts'
import { planAppThrottle, applyThrottle, restoreThrottle, recordThrottleFailure } from '../client-mode/app-throttle.ts'
import { selectFreezeStrategy, describeFreezeStrategy, WIN11_MIN_BUILD } from '../client-mode/freeze-strategy.ts'
import { evaluateFreezeClosure, renderFreezeClosure } from '../client-mode/freeze-closure.ts'

const ENTRY = { pid: 500, startTicks: '2026-12-09T10:00:00Z', image: 'C:\\Games\\game.exe' }

test('identity recheck distinguishes gone, reused, replaced and intact', () => {
  assert.equal(recheckTarget({ entry: ENTRY, live: null }).code, 'process-gone')
  assert.equal(recheckTarget({ entry: ENTRY, live: { ...ENTRY, startTicks: 'other' }, platform: 'win32' }).code, 'pid-reused')
  assert.equal(recheckTarget({ entry: ENTRY, live: { ...ENTRY, image: 'C:\\evil.exe' }, platform: 'win32' }).code, 'path-replaced')
  assert.equal(recheckTarget({ entry: ENTRY, live: ENTRY, platform: 'win32' }).ok, true)
  assert.equal(classifyMismatch('pid-reused').action, 'record-and-skip')
})

test('throttling refuses neverFreeze and non-selected apps', () => {
  assert.equal(planAppThrottle({ pathHash: 'abcdef0123456789', neverFreeze: true }).code, 'never-freeze')
  assert.equal(planAppThrottle({}).code, 'invalid-selection')
  assert.equal(planAppThrottle({ pathHash: 'abcdef0123456789' }, { critical: true }).code, 'system-critical')
  assert.equal(planAppThrottle({ pathHash: 'abcdef0123456789', image: 'game.exe' }).plan.target, 'idle')
})

test('throttle apply and restore verify their readback', async () => {
  const values = new Map([['abcdef0123456789', 'normal']])
  const io = { read: (key) => values.get(key), write: (key, value) => values.set(key, value) }
  const plan = planAppThrottle({ pathHash: 'abcdef0123456789', image: 'game.exe' }, { original: 'normal' }).plan
  assert.equal((await applyThrottle(plan, io)).ok, true)
  assert.equal(values.get('abcdef0123456789'), 'idle')
  assert.equal((await restoreThrottle(plan, io)).ok, true)
  assert.equal(values.get('abcdef0123456789'), 'normal')
  const bad = { read: () => 'normal', write: () => {} }
  assert.equal((await applyThrottle(plan, bad)).code, 'throttle-readback-mismatch')
})

test('a failed throttle degrades once, then skips', () => {
  assert.equal(recordThrottleFailure(0).action, 'degrade-idle')
  assert.equal(recordThrottleFailure(1).code, 'no-retry-storm')
})

test('Win11 with state objects uses the holder; legacy needs WAL and Watchdog', () => {
  assert.equal(selectFreezeStrategy({ build: WIN11_MIN_BUILD, stateObjectSupported: true }).strategy, 'state-object')
  assert.equal(selectFreezeStrategy({ build: 19_045, walReady: true, watchdogReady: true }).strategy, 'legacy-suspend')
  assert.equal(selectFreezeStrategy({ build: 19_045, walReady: true }).code, 'legacy-requires-wal-and-watchdog')
  assert.equal(selectFreezeStrategy({ build: WIN11_MIN_BUILD, stateObjectSupported: false, walReady: true, watchdogReady: true }).code, 'state-object-unavailable-fallback')
  assert.equal(selectFreezeStrategy({ build: WIN11_MIN_BUILD, critical: true }).code, 'critical-or-lock-sharing')
  assert.match(describeFreezeStrategy({ ok: false, code: 'x' }), /拒绝/)
})

test('closure fails on unselected execution, forged accept or unrecovered item', () => {
  const pass = evaluateFreezeClosure({ supportedFreezes: 3, recovered: 3, forgedRequests: 2, forgedRejected: 2 })
  assert.equal(pass.ok, true)
  assert.equal(pass.recoveryRate, 1)
  assert.match(renderFreezeClosure(pass), /结论：通过/)

  const fail = evaluateFreezeClosure({ unselectedExecutions: 1, supportedFreezes: 3, recovered: 2, forgedRequests: 2, forgedRejected: 1, unrecovered: [{ pid: 1 }] })
  assert.equal(fail.ok, false)
  assert.deepEqual(fail.failures.sort(), ['forged-request-accepted', 'recovery-incomplete', 'unrecovered-items', 'unselected-executions'].sort())
  assert.equal(fail.degraded, true)
})
