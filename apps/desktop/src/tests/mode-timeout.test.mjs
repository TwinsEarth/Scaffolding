// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.7 staged timeout, stage visibility and degraded checklist tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeController(overrides = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-timeout-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  return createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir: path.join(root, 'data'),
    helperPath,
    readRows: async () => [],
    runHelper: async () => ({ ok: true, isAdministrator: true, originalPriority: 32 }),
    audit: () => {},
    ...overrides,
  })
}

test('a hung administrator probe times out instead of accepting forever', async () => {
  const controller = makeController({
    preflightTimeoutMs: 100,
    runHelper: async () => { await sleep(200); return { ok: true, isAdministrator: true } },
  })
  const started = Date.now()
  const result = await controller.beginMode({ mode: 'hibernate', requestId: 'req-slow-admin' })
  const elapsed = Date.now() - started

  assert.equal(result.ok, false)
  assert.equal(result.accepted, false)
  assert.equal(result.error, 'accepted-timeout')
  assert.ok(elapsed < 1200, `preflight must give up early, took ${elapsed}ms`)
  assert.equal(controller.status().mode, 'standard')
  assert.equal(controller.status().phase, 'idle')
})

test('a hung scan times out and degrades with a checklist', async () => {
  const controller = makeController({
    executionTimeoutMs: 30,
    readRows: async () => { await sleep(300); return [] },
  })
  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-slow-scan' })
  assert.equal(accepted.accepted, true)

  for (let i = 0; i < 150 && controller.status().phase === 'applying'; i += 1) await sleep(20)
  const status = controller.status()
  assert.equal(status.phase, 'degraded')
  assert.equal(status.degraded.active, true)
  assert.equal(status.degraded.items[0].code, 'execution-timeout')
  assert.equal(status.degraded.items[0].message, '执行超时，已尝试恢复')
  assert.equal(status.stage, 'degraded')
})

test('stage is visible while scanning and returns to idle after success', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const controller = makeController({
    readRows: async () => { await gate; return [] },
  })

  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-stage' })
  assert.equal(accepted.accepted, true)
  await sleep(40)
  assert.equal(controller.status().stage, 'scanning')

  release()
  for (let i = 0; i < 120 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  assert.equal(controller.status().stage, 'idle')
  assert.equal(controller.status().degraded.active, false)
})

test('a successful operation never shows a degraded checklist', async () => {
  const controller = makeController()
  const result = await controller.setMode('standard')
  assert.equal(result.ok, true)
  assert.deepEqual(controller.status().degraded, { active: false, items: [] })
})
