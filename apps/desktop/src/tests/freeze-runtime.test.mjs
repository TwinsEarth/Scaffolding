import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createDshModeController } from '../client-mode/dsh-mode.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const helperPath = path.resolve(here, '..', 'client-mode', 'native', 'win32', 'weng-mode-helper.exe')

function pathHash(value) {
  const normalized = String(value).replace(/\\/g, '/').toLowerCase()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

const GAME = 'C:\\Games\\game.exe'
const OTHER = 'C:\\Games\\other.exe'
const SECURE = 'C:\\Games\\secure.exe'

function rows() {
  return [
    { pid: 500, ppid: 1, name: 'game.exe', executablePath: GAME, createdAt: '100', workingSetMB: 800, mainWindow: false, commandLine: '' },
    { pid: 501, ppid: 1, name: 'other.exe', executablePath: OTHER, createdAt: '101', workingSetMB: 900, mainWindow: false, commandLine: '' },
    { pid: 502, ppid: 1, name: 'secure.exe', executablePath: SECURE, createdAt: '102', workingSetMB: 700, mainWindow: false, commandLine: '' },
    { pid: 600, ppid: 1, name: 'node.exe', executablePath: 'C:\\Program Files\\Fang\\node.exe', createdAt: '103', workingSetMB: 100, mainWindow: false, commandLine: 'fang-job-host --profile test' },
  ]
}

function makeController() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weng-freeze-'))
  const suspends = []
  const resumes = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    readRows: async () => rows(),
    stopManagedWorkloads: async () => ({ ok: true, stopped: [], managedProfiles: ['test'] }),
    runHelper: async (command, args = []) => {
      if (command === 'status') return { ok: true, isAdministrator: true }
      if (command === 'inspect') {
        const row = rows().find((item) => Number(item.pid) === Number(args[0]))
        if (!row) throw Object.assign(/* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('process-not-found'), { code: 'process-not-found' })
        return { ok: true, pid: row.pid, startTicks: row.createdAt, image: row.name }
      }
      if (command === 'suspend') { suspends.push(Number(args[0])); return { ok: true } }
      if (command === 'resume') { resumes.push(Number(args[0])); return { ok: true } }
      if (command === 'responsive') return { ok: true, responding: true }
      return { ok: true }
    },
  })
  return { controller, suspends, resumes }
}

test('hibernate freezes only explicitly selected external apps plus managed workers', async () => {
  const { controller, suspends, resumes } = makeController()
  const selected = controller.setFreezeSelections([{ image: 'game.exe', pathHash: pathHash(GAME) }])
  assert.equal(selected.ok, true)
  assert.equal(selected.freeze.selections.length, 1)

  const result = await controller.setMode('hibernate')
  assert.equal(result.ok, true)
  assert.deepEqual(suspends.sort((a, b) => a - b), [500, 600])
  assert.equal(suspends.includes(501), false, 'unselected app must never be frozen')
  assert.equal(suspends.includes(502), false, 'unselected app must never be frozen')
  assert.equal(result.freeze.strategy.strategy, 'legacy-suspend')
  assert.equal(result.freeze.unselectedExecutions, 0)

  const restored = await controller.setMode('standard')
  assert.equal(restored.ok, true)
  assert.deepEqual(resumes.sort((a, b) => a - b), [500, 600])
  assert.equal(restored.freeze.closure.ok, true)
  assert.equal(restored.freeze.closure.totals.supported, 2)
  assert.equal(restored.freeze.closure.totals.recovered, 2)
})

test('neverFreeze selection is denied by the deny-first policy', async () => {
  const { controller, suspends } = makeController()
  const selected = controller.setFreezeSelections([{ image: 'secure.exe', pathHash: pathHash(SECURE), neverFreeze: true }])
  assert.equal(selected.ok, true)
  assert.equal(selected.freeze.policyDigest.length, 16)
  const result = await controller.setMode('hibernate')
  assert.equal(result.ok, true)
  assert.equal(suspends.includes(502), false)
  assert.equal(result.freeze.excluded.some((item) => item.reason === 'never-freeze'), true)
})

test('a recycled PID is recorded and skipped, not suspended', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weng-freeze-mismatch-'))
  const suspends = []
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    readRows: async () => rows(),
    stopManagedWorkloads: async () => ({ ok: true, stopped: [], managedProfiles: ['test'] }),
    runHelper: async (command, args = []) => {
      if (command === 'status') return { ok: true, isAdministrator: true }
      if (command === 'inspect') return { ok: true, pid: Number(args[0]), startTicks: '999', image: 'game.exe' }
      if (command === 'suspend') { suspends.push(Number(args[0])); return { ok: true } }
      return { ok: true }
    },
  })
  controller.setFreezeSelections([{ image: 'game.exe', pathHash: pathHash(GAME) }])
  const result = await controller.setMode('hibernate')
  assert.equal(result.ok, true)
  assert.equal(suspends.includes(500), false)
  assert.equal(result.applied.skipped.some((item) => item.code === 'pid-reused'), true)
})
