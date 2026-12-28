// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.3 progress event and journal-derived snapshot tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const DSH_HOST_ROW = {
  pid: 4100,
  ppid: 1,
  name: 'node.exe',
  createdAt: '2026-12-09T10:00:00.000Z',
  commandLine: 'node fang-job-host.js --profile C:\\Users\\fangw\\.dsh',
  workingSetMB: 220,
  executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  mainWindow: false,
}

function makeController(rows = []) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-progress-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const audit = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir: path.join(root, 'data'),
    helperPath,
    readRows: async () => rows,
    runHelper: async () => ({ ok: true, isAdministrator: true, originalPriority: 32 }),
    audit: (event, detail) => audit.push([event, detail]),
  })
  return { controller, root, audit }
}

test('subscribers see an applying event and exactly one terminal event', async () => {
  const { controller } = makeController([DSH_HOST_ROW])
  const events = []
  const unsubscribe = controller.subscribeProgress((event) => events.push(event))

  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-progress' })
  assert.equal(accepted.accepted, true)

  for (let i = 0; i < 150 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  unsubscribe()

  const applying = events.find((event) => event.phase === 'applying' && event.operationId === accepted.operationId)
  assert.ok(applying, 'an applying event must be emitted')
  const terminal = events.filter((event) => event.phase === 'idle' && event.operationId === accepted.operationId)
  assert.equal(terminal.length, 1, 'exactly one terminal event per operation')
  assert.equal(terminal[0].done, terminal[0].total)
})

test('journal snapshot counts what actually happened, independent of the UI counter', async () => {
  const { controller } = makeController([DSH_HOST_ROW])
  const result = await controller.setMode('performance')
  assert.equal(result.ok, true)

  const snapshot = controller.status().progress
  assert.equal(snapshot.journal.total, 1)
  assert.equal(snapshot.journal.applied, 1)
  assert.equal(snapshot.journal.failed, 0)
  assert.equal(snapshot.journal.reverted, 0)
  assert.equal(snapshot.journal.done, 1)
  // The journal is authoritative: it must never claim more done than planned.
  assert.ok(snapshot.journal.done <= snapshot.journal.total)
})

test('a throwing subscriber cannot break the mode change', async () => {
  const { controller } = makeController([DSH_HOST_ROW])
  controller.subscribeProgress(() => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('observer exploded') })
  controller.subscribeProgress(() => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('second observer exploded') })

  const result = await controller.setMode('performance')
  assert.equal(result.ok, true)
  assert.equal(controller.status().mode, 'performance')
  assert.equal(controller.status().phase, 'idle')
})

test('unsubscribe stops delivery and leaves other subscribers intact', async () => {
  const { controller } = makeController([])
  const first = []
  const second = []
  const offFirst = controller.subscribeProgress((event) => first.push(event))
  controller.subscribeProgress((event) => second.push(event))
  offFirst()

  const result = await controller.beginMode({ mode: 'standard', requestId: 'req-unsub' })
  assert.equal(result.accepted, true)
  for (let i = 0; i < 100 && controller.status().phase !== 'idle'; i += 1) await sleep(20)

  assert.equal(first.length, 0)
  assert.ok(second.length >= 1)
})

test('no false 100 percent while the operation is still running', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-progress-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir: path.join(root, 'data'),
    helperPath,
    readRows: async () => { await gate; return [DSH_HOST_ROW] },
    runHelper: async () => ({ ok: true, isAdministrator: true, originalPriority: 32 }),
    audit: () => {},
  })

  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'req-running' })
  assert.equal(accepted.accepted, true)
  await sleep(60)
  const running = controller.status()
  assert.equal(running.phase, 'applying')
  assert.ok(running.progress.done <= running.progress.total)
  assert.notEqual(running.progress.done, 100)

  release()
  for (let i = 0; i < 150 && controller.status().phase !== 'idle'; i += 1) await sleep(20)
  assert.equal(controller.status().phase, 'idle')
})
