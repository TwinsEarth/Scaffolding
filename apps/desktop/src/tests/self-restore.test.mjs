// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.6 self restorer tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createSelfRestore } from '../client-mode/self-restore.ts'

function memoryIo(initial) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    read: (key) => values.get(key),
    write: (key, value) => { values.set(key, value) },
  }
}

test('only the recorded original values are restored', async () => {
  const restore = createSelfRestore()
  restore.record({ key: 'priority', kind: 'priority', original: 'normal', applied: 'above-normal' })
  const io = memoryIo({ priority: 'above-normal' })
  const result = await restore.restore(io)
  assert.equal(result.ok, true)
  assert.equal(io.values.get('priority'), 'normal')
  assert.equal(result.pending, 0)
})

test('an external change during Turbo is preserved and reported', async () => {
  const restore = createSelfRestore()
  restore.record({ key: 'ecoqos', kind: 'ecoQos', original: { controlMask: 1, stateMask: 1 }, applied: { controlMask: 1, stateMask: 0 } })
  const io = memoryIo({ ecoqos: { controlMask: 1, stateMask: 1 } })
  const result = await restore.restore(io)
  assert.equal(result.ok, true)
  assert.equal(result.skipped[0].reason, 'external-change')
  assert.deepEqual(io.values.get('ecoqos'), { controlMask: 1, stateMask: 1 })
})

test('restore is idempotent', async () => {
  const restore = createSelfRestore()
  restore.record({ key: 'cpu', kind: 'cpuSet', original: [0], applied: [4] })
  const io = memoryIo({ cpu: [4] })
  assert.equal((await restore.restore(io)).restored.length, 1)
  const second = await restore.restore(io)
  assert.equal(second.restored.length, 0)
  assert.equal(second.pending, 0)
})

test('a readback mismatch keeps the item pending and marks degraded', async () => {
  const restore = createSelfRestore()
  restore.record({ key: 'priority', kind: 'priority', original: 'normal', applied: 'above-normal' })
  const io = {
    read: () => 'above-normal',
    write: () => {},
  }
  const result = await restore.restore(io)
  assert.equal(result.ok, false)
  assert.equal(result.failed[0].reason, 'readback-mismatch')
  assert.equal(result.pending, 1)
  assert.equal(result.degraded, true)
})

test('a write that throws is reported, not swallowed', async () => {
  const restore = createSelfRestore()
  restore.record({ key: 'priority', kind: 'priority', original: 'normal', applied: 'above-normal' })
  const result = await restore.restore({
    read: () => 'above-normal',
    write: () => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('access denied') },
  })
  assert.equal(result.failed[0].reason, 'access denied')
  assert.equal(result.pending, 1)
})
