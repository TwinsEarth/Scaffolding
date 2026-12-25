import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDshModeController } from '../client-mode/dsh-mode.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const helperPath = path.resolve(here, '..', 'client-mode', 'native', 'win32', 'weng-mode-helper.exe')

function makeController(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weng-self-'))
  const calls = []
  const selfCalls = []
  let original = null
  const selfOptimizer = {
    apply: async (mode) => {
      selfCalls.push(mode)
      if (mode === 'performance') {
        original = { priority: 32, ecoqos: { controlMask: 1, stateMask: 1 } }
        return { ok: true, action: 'optimize', priority: 'above-normal', ecoqos: 'disabled', externalSuspendCount: 0 }
      }
      if (!original) return { ok: false, code: 'self-restore-original-unknown' }
      original = null
      return { ok: true, action: 'restore', priority: 32, externalSuspendCount: 0 }
    },
    get original() { return original },
  }
  const controller = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    selfOptimizer,
    readRows: async () => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('performance must not scan external rows') },
    stopManagedWorkloads: async () => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('performance must not stop workloads') },
    runHelper: async (command, args) => {
      calls.push([command, ...(args ?? [])])
      if (command === 'status') return { ok: true, isAdministrator: false }
      if (command === 'inspect') return { ok: true, createdAt: '1', name: 'node.exe' }
      if (command === 'suspend' || command === 'resume') throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('external suspend is forbidden in Phase 0 performance')
      return { ok: true }
    },
    ...overrides,
  })
  return { controller, calls, selfCalls }
}

test('performance uses only the self optimizer and never scans or suspends', async () => {
  const { controller, calls, selfCalls } = makeController()
  const result = await controller.setMode('performance')
  assert.equal(result.ok, true)
  assert.deepEqual(selfCalls, ['performance'])
  assert.equal(calls.some(([command]) => command === 'suspend'), false)
  assert.equal(calls.some(([command]) => command === 'list'), false)
  assert.equal(result.applied.suspended, 0)
})

test('non-administrator performance is accepted (no UAC preflight)', async () => {
  const { controller } = makeController()
  const accepted = await controller.beginMode({ mode: 'performance', requestId: 'phase0-no-uac' })
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.contractVersion, '2.1.0')
})

test('standard restores the recorded self optimization', async () => {
  const { controller, selfCalls } = makeController()
  await controller.setMode('performance')
  const restored = await controller.setMode('standard')
  assert.equal(restored.ok, true)
  assert.deepEqual(selfCalls, ['performance', 'standard'])
})

test('hibernate still requires an administrator on Windows', async () => {
  const { controller } = makeController()
  const result = await controller.setMode('hibernate')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'administrator-required')
  assert.equal(result.mode, 'standard')
})
