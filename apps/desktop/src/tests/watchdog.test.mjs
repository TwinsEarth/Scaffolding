// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.0/v2.4.1 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createWatchdog, WATCHDOG_HEARTBEAT_MS, WATCHDOG_TIMEOUT_MS } from '../client-mode/watchdog.ts'
import { createWatchdogOwnership } from '../client-mode/watchdog-owner.ts'

test('v2.4 semantics are explicitly in-process, not an external supervisor', () => {
  const { dog } = makeWatchdog()
  assert.equal(dog.scope, 'in-process')
  assert.equal(dog.externalSupervisor, 'not-implemented')
  assert.equal(dog.recoveryOnMainCrash, false)
  const ownership = createWatchdogOwnership()
  assert.equal(ownership.scope, 'in-process-ownership')
  assert.equal(ownership.survivesMainExit, false)
})

function makeWatchdog() {
  let clock = 0
  const dog = createWatchdog({ secret: 'secret-123', now: () => clock })
  return { dog, advance: (ms) => { clock += ms } }
}

test('heartbeat defaults are 2s/10s', () => {
  const { dog } = makeWatchdog()
  assert.equal(dog.heartbeatMs, WATCHDOG_HEARTBEAT_MS)
  assert.equal(dog.timeoutMs, WATCHDOG_TIMEOUT_MS)
})

test('a forged heartbeat is rejected', () => {
  const { dog } = makeWatchdog()
  assert.equal(dog.beat({ token: 'wrong' }).code, 'forged-heartbeat')
  assert.equal(dog.check().code, 'no-heartbeat')
})

test('a valid heartbeat keeps the watchdog alive until the timeout', () => {
  const { dog, advance } = makeWatchdog()
  assert.equal(dog.beat({ token: 'secret-123' }).ok, true)
  advance(9_000)
  assert.equal(dog.check().alive, true)
  advance(2_000)
  assert.equal(dog.check().code, 'timeout')
})

test('the watchdog refuses Explorer and DSH as targets', () => {
  const { dog } = makeWatchdog()
  assert.equal(dog.assertSafeTarget({ image: 'C:\\Windows\\explorer.exe' }).code, 'watchdog-forbidden-target')
  assert.equal(dog.assertSafeTarget({ image: 'DeepSeek Harness.exe' }).code, 'watchdog-forbidden-target')
  assert.equal(dog.assertSafeTarget({ image: 'game.exe' }).ok, true)
})

test('a second owner cannot start a second watchdog', () => {
  const ownership = createWatchdogOwnership()
  assert.equal(ownership.acquire('w-1').ok, true)
  assert.equal(ownership.acquire('w-2').code, 'already-owned')
  assert.equal(ownership.touch('w-2').code, 'not-owner')
  assert.equal(ownership.release('w-2').code, 'not-owner')
})

test('main restart reuses a live watchdog instead of duplicating it', () => {
  const ownership = createWatchdogOwnership()
  ownership.acquire('w-1')
  const restart = ownership.onMainRestart('w-1')
  assert.equal(restart.reused, true)
  assert.equal(ownership.currentOwner, 'w-1')
})

test('an orphaned watchdog is detectable and can release itself', () => {
  let clock = 0
  const ownership = createWatchdogOwnership({ now: () => clock })
  ownership.acquire('w-1')
  clock += 30_001
  assert.equal(ownership.orphaned().orphaned, true)
  assert.equal(ownership.release('w-1').ok, true)
  assert.equal(ownership.orphaned().reason, 'no-owner')
})
