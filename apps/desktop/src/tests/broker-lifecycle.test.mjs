// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.5 broker lifecycle tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createBrokerLifecycle } from '../client-mode/broker-lifecycle.ts'

function makeLifecycle(over = {}) {
  let clock = 0
  const broker = createBrokerLifecycle({ idleExitMs: 60_000, now: () => clock, ...over })
  return { broker, advance: (ms) => { clock += ms } }
}

test('an idle broker exits only after the idle window', () => {
  const { broker, advance } = makeLifecycle()
  assert.equal(broker.canExitIdle().reason, 'idle-window-not-elapsed')
  advance(60_001)
  assert.equal(broker.canExitIdle().canExit, true)
})

test('a transaction or active freeze blocks idle exit', () => {
  const { broker, advance } = makeLifecycle()
  advance(120_000)
  broker.beginTransaction()
  assert.equal(broker.canExitIdle().reason, 'active-transaction')
  broker.endTransaction()
  broker.addFreeze(2)
  assert.equal(broker.canExitIdle().reason, 'active-freeze')
  broker.removeFreeze(2)
  advance(60_001)
  assert.equal(broker.canExitIdle().canExit, true)
})

test('degraded or pending journal blocks idle exit', () => {
  const { broker, advance } = makeLifecycle()
  advance(120_000)
  broker.setDegraded(true)
  assert.equal(broker.canExitIdle().reason, 'degraded')
  broker.setDegraded(false)
  broker.setPendingJournal(true)
  assert.equal(broker.canExitIdle().reason, 'pending-journal')
  broker.setPendingJournal(false)
  assert.equal(broker.canExitIdle().canExit, true)
})

test('activity resets the idle clock', () => {
  const { broker, advance } = makeLifecycle()
  advance(59_000)
  broker.endTransaction()
  advance(2_000)
  assert.equal(broker.canExitIdle().reason, 'idle-window-not-elapsed')
})

test('a cancelled UAC leaves zero side effects', () => {
  const { broker } = makeLifecycle()
  broker.beginTransaction()
  const before = broker.snapshot()
  const result = broker.onUacCancelled()
  assert.equal(result.changed, false)
  assert.equal(broker.snapshot().transactions, before.transactions)
  assert.equal(broker.snapshot().activeFreezes, before.activeFreezes)
})
