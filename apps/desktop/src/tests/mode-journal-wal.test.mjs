// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.8 journal WAL and on-disk migration behaviour.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

function makeController(overrides = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-journal-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const calls = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    readRows: async () => [],
    runHelper: async (action, args = []) => {
      calls.push([action, args])
      return { ok: true, isAdministrator: true, originalPriority: 32 }
    },
    audit: () => {},
    ...overrides,
  })
  return { controller, dataDir, calls }
}

test('a switch never leaves a stale WAL behind', async () => {
  const { controller, dataDir } = makeController()
  const result = await controller.setMode('standard')
  assert.equal(result.ok, true)

  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  assert.equal(fs.existsSync(`${journalPath}.wal`), false)
  if (fs.existsSync(journalPath)) {
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
    assert.equal(journal.version, 2)
  }
})

test('a v1 journal is migrated and its suspended process is resumed', async () => {
  const { controller, dataDir, calls } = makeController()
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  fs.writeFileSync(journalPath, JSON.stringify({
    version: 1,
    entries: [{
      pid: 4242,
      startTicks: '2026-12-09T10:00:00.000Z',
      image: 'legacy-game.exe',
      phase: 'suspended',
      operationId: 'op-legacy',
      suspendedAt: '2026-12-09T10:00:01.000Z',
      reason: 'performance',
      action: 'suspend',
      originalPriority: null,
    }],
  }))

  const result = await controller.setMode('standard')
  assert.equal(result.ok, true)
  assert.ok(calls.some(([action, args]) => action === 'resume' && args[0] === 4242))

  const migrated = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
  assert.equal(migrated.version, 2)
  assert.equal(migrated.entries.length, 0)
})

test('a torn main journal falls back to the WAL', async () => {
  const { dataDir } = makeController()
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  const walPath = `${journalPath}.wal`
  fs.writeFileSync(journalPath, '{"version":2,"entries":[')
  fs.writeFileSync(walPath, JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), entries: [] }))

  // A fresh controller must adopt the WAL instead of reporting corruption.
  const fresh = makeController({ dataDir })
  const result = await fresh.controller.setMode('standard')
  assert.equal(result.ok, true)
  assert.notEqual(fresh.controller.status().phase, 'degraded')
})

test('a fully torn v2 journal without a WAL degrades instead of silently continuing', async () => {
  const { dataDir } = makeController()
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  fs.writeFileSync(journalPath, JSON.stringify({ version: 2, entries: [{ pid: 1, checksum: 'nope' }] }))

  const { controller } = makeController({ dataDir })
  const result = await controller.beginMode({ mode: 'performance', requestId: 'torn-1' })
  for (let i = 0; i < 100 && controller.status().phase === 'applying'; i += 1) await new Promise((r) => setTimeout(r, 20))
  assert.equal(result.accepted, true)
  assert.equal(controller.status().phase, 'degraded')
})
