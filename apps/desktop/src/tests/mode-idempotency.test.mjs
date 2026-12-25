// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.6 requestId idempotency and mode-conflict tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeController(overrides = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-idem-'))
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

test('the same requestId returns the same operationId without re-executing', async () => {
  const { controller, audit } = makeController()
  const first = await controller.beginMode({ mode: 'performance', requestId: 'same-1' })
  const second = await controller.beginMode({ mode: 'performance', requestId: 'same-1' })

  assert.equal(first.operationId, second.operationId)
  assert.equal(second.duplicate, true)
  assert.equal(audit.filter(([event]) => event === 'dsh-mode-queue-start' || event === 'dsh-mode-change').length <= 2, true)

  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  const after = await controller.beginMode({ mode: 'performance', requestId: 'same-1' })
  assert.equal(after.operationId, first.operationId)
  assert.equal(after.duplicate, true)
  assert.equal(after.phase, 'idle', 'duplicate reports the real phase, not a fake applying')
})

test('reusing a requestId for another mode is a conflict, not a second switch', async () => {
  const { controller } = makeController()
  const first = await controller.beginMode({ mode: 'performance', requestId: 'conflict-1' })
  assert.equal(first.accepted, true)

  const conflict = await controller.beginMode({ mode: 'hibernate', requestId: 'conflict-1' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.accepted, false)
  assert.equal(conflict.error, 'request-conflict')
  assert.equal(controller.status().queueDepth, 0)

  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  assert.equal(controller.status().mode, 'performance')
})

test('different requestIds create independent operations', async () => {
  const { controller } = makeController()
  const a = await controller.beginMode({ mode: 'performance', requestId: 'distinct-a' })
  const b = await controller.beginMode({ mode: 'standard', requestId: 'distinct-b' })
  assert.notEqual(a.operationId, b.operationId)
  assert.equal(b.queued, true)
  assert.equal(b.position, 1)

  for (let i = 0; i < 150 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  for (let i = 0; i < 150 && controller.status().queueDepth > 0; i += 1) await sleep(20)
  assert.equal(controller.status().mode, 'standard')
})

test('invalid requests are never remembered', async () => {
  const { controller } = makeController()
  const bad = await controller.beginMode({ mode: 'turbo', requestId: 'bad-1' })
  assert.equal(bad.error, 'invalid-mode')

  const good = await controller.beginMode({ mode: 'performance', requestId: 'bad-1' })
  assert.equal(good.accepted, true)
  assert.equal(good.duplicate, undefined)

  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
})
