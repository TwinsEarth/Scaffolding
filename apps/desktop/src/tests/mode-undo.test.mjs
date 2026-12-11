// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.5 cancel-before-execution and 10 second undo tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeController(overrides = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-undo-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const audit = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir: path.join(root, 'data'),
    helperPath,
    readRows: async () => [],
    runHelper: async () => ({ ok: true, isAdministrator: true, originalPriority: 32 }),
    audit: (event, detail) => audit.push([event, detail]),
    ...overrides,
  })
  return { controller, audit }
}

test('a committed mode exposes an undo window and reverts to standard', async () => {
  const { controller } = makeController()
  const result = await controller.setMode('performance')
  assert.equal(result.ok, true)

  const undo = controller.status().undo
  assert.equal(undo.available, true)
  assert.equal(undo.mode, 'performance')
  assert.ok(undo.remainingMs > 0 && undo.remainingMs <= 10000)

  const accepted = await controller.undoLast()
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.undoOf, result.operationId)
  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  assert.equal(controller.status().mode, 'standard')
  assert.equal(controller.status().undo.available, false)
})

test('undo cannot be used twice', async () => {
  const { controller } = makeController()
  await controller.setMode('performance')
  await controller.undoLast()
  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)

  const second = await controller.undoLast()
  assert.equal(second.ok, false)
  assert.equal(second.error, 'nothing-to-undo')
})

test('undo expires after its window and clears the offer', async () => {
  const { controller } = makeController({ undoWindowMs: 600 })
  await controller.setMode('performance')
  assert.equal(controller.status().undo.available, true)
  await sleep(700)

  const expired = await controller.undoLast()
  assert.equal(expired.ok, false)
  assert.equal(expired.error, 'undo-expired')
  assert.equal(controller.status().undo.available, false)
})

test('standard mode never creates an undo offer', async () => {
  const { controller } = makeController()
  await controller.setMode('standard')
  assert.equal(controller.status().undo.available, false)
  const result = await controller.undoLast()
  assert.equal(result.error, 'nothing-to-undo')
})

test('cancel drops queued intents instead of running them after the cancel', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let firstRead = true
  const { controller, audit } = makeController({
    readRows: async () => {
      if (firstRead) {
        firstRead = false
        await gate
      }
      return []
    },
  })

  const active = await controller.beginMode({ mode: 'performance', requestId: 'req-cancel-active' })
  assert.equal(active.accepted, true)
  const queued = await controller.beginMode({ mode: 'hibernate', requestId: 'req-cancel-queued' })
  assert.equal(queued.queued, true)

  const cancelled = await controller.cancel()
  assert.equal(cancelled.ok, true)
  assert.equal(controller.status().queueDepth, 0)
  assert.ok(audit.some(([event]) => event === 'dsh-mode-queue-cleared'))

  release()
  for (let i = 0; i < 150 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  // The active operation rolled back; the queued hibernate must never run.
  assert.equal(controller.status().mode, 'standard')
  assert.equal(controller.status().phase, 'idle')
})

test('cancel without a running operation reports no-operation', async () => {
  const { controller } = makeController()
  const result = await controller.cancel()
  assert.equal(result.ok, false)
  assert.equal(result.error, 'no-operation')
})
