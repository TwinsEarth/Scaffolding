// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.1 accept/execute split tests. No real process is touched: rows and
// helper responses are injected.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeController(overrides = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-mode-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const calls = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir: path.join(root, 'data'),
    helperPath,
    readRows: async () => [],
    runHelper: async (action, args) => {
      calls.push([action, args])
      return { ok: true, isAdministrator: true }
    },
    audit: () => {},
    ...overrides,
  })
  return { controller, calls, root }
}

test('beginMode rejects malformed and smuggled payloads before any state change', async () => {
  const { controller } = makeController()
  const before = controller.status()

  for (const payload of [
    null,
    { mode: 'turbo', requestId: 'r1' },
    { mode: 'performance' },
    { mode: 'performance', requestId: 'r1', pid: 4242 },
    { mode: 'performance', requestId: 'bad id' },
  ]) {
    const result = await controller.beginMode(payload)
    assert.equal(result.ok, false)
    assert.equal(result.accepted, false)
    assert.ok(['invalid-mode', 'invalid-request'].includes(result.error))
  }

  const after = controller.status()
  assert.equal(after.mode, before.mode)
  assert.equal(after.phase, 'idle')
})

test('beginMode returns accepted with an operationId well under one second', async () => {
  const { controller } = makeController()
  const started = Date.now()
  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-accept-1' })
  const elapsed = Date.now() - started

  assert.equal(accepted.ok, true)
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.phase, 'applying')
  assert.equal(accepted.mode, 'performance')
  assert.equal(accepted.requestId, 'req-accept-1')
  assert.equal(accepted.contractVersion, '2.1.0')
  assert.match(accepted.operationId, /^[0-9a-f-]{36}$/)
  assert.ok(elapsed < 1000, `accept took ${elapsed}ms`)

  // accepted is not a success claim: the operation still has to finish.
  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  const final = controller.status()
  assert.equal(final.phase, 'idle')
  assert.equal(final.mode, 'performance')
  assert.equal(final.pendingMode, null)
  assert.equal(final.lastError, null)
})

test('a second request joins the batch queue and runs after the first', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let firstRead = true
  const { controller } = makeController({
    readRows: async () => {
      if (firstRead) {
        firstRead = false
        await gate
      }
      return []
    },
  })

  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-a' })
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.queued, undefined)

  const queued = await controller.beginMode({ mode: 'standard', requestId: 'req-b' })
  assert.equal(queued.ok, true)
  assert.equal(queued.accepted, true)
  assert.equal(queued.queued, true)
  assert.equal(queued.position, 1)
  assert.equal(controller.status().queueDepth, 1)

  release()
  for (let i = 0; i < 150 && controller.status().queueDepth > 0; i += 1) await sleep(20)
  for (let i = 0; i < 150 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  const final = controller.status()
  assert.equal(final.queueDepth, 0)
  assert.equal(final.mode, 'standard', 'the queued intent runs last and wins')
  assert.equal(final.phase, 'idle')
})

test('the batch queue is bounded instead of growing without limit', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let firstRead = true
  const { controller } = makeController({
    readRows: async () => {
      if (firstRead) {
        firstRead = false
        await gate
      }
      return []
    },
  })

  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-active' })
  assert.equal(accepted.accepted, true)

  for (let i = 0; i < 4; i += 1) {
    const queued = await controller.beginMode({ mode: 'standard', requestId: `req-q${i}` })
    assert.equal(queued.queued, true)
    assert.equal(queued.position, i + 1)
  }
  const overflow = await controller.beginMode({ mode: 'hibernate', requestId: 'req-overflow' })
  assert.equal(overflow.ok, false)
  assert.equal(overflow.accepted, false)
  assert.equal(overflow.error, 'queue-full')

  release()
  for (let i = 0; i < 200 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  for (let i = 0; i < 200 && controller.status().queueDepth > 0; i += 1) await sleep(20)
  assert.equal(controller.status().queueDepth, 0)
})

test('legacy setMode still blocks and returns the terminal status', async () => {
  const { controller } = makeController()
  const result = await controller.setMode('performance')
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'performance')
  assert.equal(result.phase, 'idle')
  assert.equal(controller.status().phase, 'idle')
})

test('beginMode refuses administrator-required work without mutating state', async () => {
  const { controller } = makeController({
    runHelper: async () => ({ ok: true, isAdministrator: false }),
  })
  const result = await controller.beginMode({ mode: 'hibernate', requestId: 'req-uac' })
  assert.equal(result.ok, false)
  assert.equal(result.accepted, false)
  assert.equal(result.error, 'administrator-required')
  assert.equal(controller.status().mode, 'standard')
  assert.equal(controller.status().phase, 'idle')
})

test('standard mode needs no elevation and still accepts', async () => {
  const { controller } = makeController({
    runHelper: async () => ({ ok: true, isAdministrator: false }),
  })
  const result = await controller.beginMode({ mode: 'standard', requestId: 'req-std' })
  assert.equal(result.accepted, true)
  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  assert.equal(controller.status().mode, 'standard')
})
