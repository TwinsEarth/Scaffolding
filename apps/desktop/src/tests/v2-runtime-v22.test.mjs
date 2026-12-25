// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.9 runtime facade contract: the train modules are imported by
// dsh-mode.status() through describeV22Runtime, and every not-run matrix cell
// stays NOT_RUN instead of being read as a pass.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV22Runtime, describeV22Runtime, V22_RUNTIME_VERSION } from '../client-mode/v2-runtime-v22.ts'
import { createDshModeController } from '../client-mode/dsh-mode.ts'

test('the v2.2 facade reports its version and imports the priority ladder', () => {
  const runtime = describeV22Runtime({ platform: 'win32' })
  assert.equal(runtime.version, V22_RUNTIME_VERSION)
  assert.match(runtime.priorityLadder, /above-normal/)
  assert.match(runtime.selfPriority, /above-normal/)
})

test('the platform matrix keeps every cell NOT_RUN without evidence', () => {
  const runtime = describeV22Runtime({ platform: 'win32' })
  assert.equal(runtime.platformMatrix.total, 8)
  assert.equal(runtime.platformMatrix.passed, 0)
  assert.equal(runtime.platformMatrix.missing.length, 8)
  assert.equal(runtime.platformMatrix.ok, false)
  assert.match(runtime.platformMatrix.render, /NOT_RUN/)
})

test('CPU Set is reported unsupported rather than inventing a topology win', () => {
  const runtime = describeV22Runtime({ platform: 'win32', cpuTopology: [] })
  assert.match(runtime.cpuSet.plan, /no-topology|cpu-set-unsupported/)
  assert.equal(runtime.cpuSet.workerAffinity.ok, false)
})

test('macOS reports only its real capabilities', () => {
  const runtime = describeV22Runtime({ platform: 'darwin' })
  assert.ok(runtime.darwin)
  assert.match(runtime.darwin.capabilities, /ecoQos: unsupported/)
  assert.equal(runtime.darwin.priority.nice, -5)
})

test('createV22Runtime probes real capabilities and self CPU Set state', async () => {
  const calls = []
  const runtime = createV22Runtime({
    pid: 4242,
    platform: 'win32',
    runHelper: async (command) => {
      calls.push(command)
      if (command === 'capabilities') {
        return {
          ok: true,
          osBuild: 22631,
          capabilities: {
            priority: { supported: true },
            ecoQos: { supported: true },
            cpuSets: { supported: true },
            powerScheme: { supported: true },
          },
          cpuTopology: [
            { id: 0, efficiencyClass: 0 },
            { id: 1, efficiencyClass: 0 },
          ],
        }
      }
      if (command === 'self-status') return { ok: true, ecoqos: { state: 'disabled', controlMask: 1, stateMask: 0 }, cpuSet: [0] }
      throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
    },
  })
  const snapshot = await runtime.probe(true)
  assert.deepEqual(calls, ['capabilities', 'self-status'])
  assert.equal(snapshot.osBuild, 22631)
  assert.equal(snapshot.cpuTopology.length, 2)
  assert.deepEqual(snapshot.cpuSet, [0])
  const described = runtime.describe()
  assert.ok(described.probe)
  assert.equal(described.capabilities.every((row) => row.label === '支持'), true)
  assert.equal(described.cpuSet.planReason, 'homogeneous-topology')
})

test('real capabilities produce one real matrix cell, not eight fake passes', async () => {
  const runtime = createV22Runtime({
    pid: 4242,
    platform: 'win32',
    runHelper: async (command) => {
      if (command === 'capabilities') {
        return {
          ok: true,
          osBuild: 22631,
          isAdministrator: false,
          capabilities: {
            priority: { supported: true },
            ecoQos: { supported: true, controlMask: 0, stateMask: 0 },
            cpuSets: { supported: true },
            powerScheme: { supported: true, activeGuid: 'c2397478-1ea9-466b-8341-bb44bfcb9897' },
          },
          cpuTopology: [
            { id: 0, efficiencyClass: 0 },
            { id: 1, efficiencyClass: 0 },
          ],
        }
      }
      if (command === 'self-status') {
        return { ok: true, isAdministrator: false, ecoqos: { state: 'unknown', controlMask: 0, stateMask: 0 }, cpuSet: [] }
      }
      throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
    },
  })
  await runtime.probe(true)
  const described = runtime.describe()
  assert.equal(described.platformMatrix.total, 8)
  assert.equal(described.platformMatrix.passed, 1)
  assert.equal(described.platformMatrix.missing.length, 7)
  assert.match(described.platformMatrix.render, /win11 \| homogeneous \| 非管理员 \| PASS/)
  assert.match(described.platformMatrix.render, /osBuild=22631/)
})

test('createV22Runtime applies a CPU Set, verifies readback and restores it', async () => {
  const calls = []
  const runtime = createV22Runtime({
    pid: 4242,
    platform: 'win32',
    runHelper: async (command, args) => {
      calls.push([command, ...args])
      if (command === 'inspect') return { ok: true, image: 'node.exe', startTicks: '123' }
      if (command === 'cpu-set-apply') {
        const ids = String(args[3]).split(',').map(Number)
        return { ok: true, readback: ids, verified: true }
      }
      if (command === 'cpu-set-restore') return { ok: true, readback: [], verified: true }
      throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
    },
  })
  const applied = await runtime.applyCpuSet([0, 1])
  assert.equal(applied.ok, true)
  assert.equal(applied.verified, true)
  assert.deepEqual(applied.readback, [0, 1])
  assert.deepEqual(calls[0], ['inspect', '4242'])
  assert.deepEqual(calls[1], ['cpu-set-apply', '4242', '123', 'node.exe', '0,1'])
  const restored = await runtime.restoreCpuSet()
  assert.equal(restored.ok, true)
  assert.equal(restored.verified, true)
  assert.deepEqual(restored.readback, [])
})

test('createV22Runtime refuses to call a CPU Set write verified when readback differs', async () => {
  const runtime = createV22Runtime({
    pid: 4242,
    platform: 'win32',
    runHelper: async (command) => {
      if (command === 'inspect') return { ok: true, image: 'node.exe', startTicks: '123' }
      if (command === 'cpu-set-apply') return { ok: true, readback: [1], verified: true }
      throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
    },
  })
  const applied = await runtime.applyCpuSet([0, 1])
  assert.equal(applied.ok, true)
  assert.equal(applied.verified, false)
  assert.deepEqual(applied.readback, [1])
})

test('dsh-mode initializes the real v2.2 probe instead of the empty facade', async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v22-probe-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const calls = []
  try {
    const controller = createDshModeController({
      platform: 'win32',
      role: 'mother',
      dataDir: path.join(root, 'data'),
      helperPath,
      enableV22Probe: true,
      readRows: async () => [],
      runHelper: async (command, args = []) => {
        calls.push([command, ...args])
        if (command === 'capabilities') {
          return {
            ok: true,
            osBuild: 22631,
            capabilities: {
              priority: { supported: true },
              ecoQos: { supported: true },
              cpuSets: { supported: true },
              powerScheme: { supported: true },
            },
            cpuTopology: [
              { id: 0, efficiencyClass: 0 },
              { id: 1, efficiencyClass: 0 },
            ],
          }
        }
        if (command === 'self-status') return { ok: true, ecoqos: { state: 'disabled' }, cpuSet: [] }
        return { ok: true, isAdministrator: false, originalPriority: 32 }
      },
      audit: () => {},
    })
    await controller.initialize()
    const status = controller.status()
    assert.ok(status.v22.probe, 'expected a real capability snapshot')
    assert.equal(status.v22.probe.osBuild, 22631)
    assert.equal(status.v22.capabilities.every((row) => row.label === '支持'), true)
    assert.equal(status.v22.cpuSet.planReason, 'homogeneous-topology')
    assert.ok(calls.some((call) => call[0] === 'capabilities'))
    controller.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dsh-mode.status() exposes the v2.2 facade through the real controller', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v22-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  try {
    const controller = createDshModeController({
      platform: 'win32',
      role: 'mother',
      dataDir: path.join(root, 'data'),
      helperPath,
      readRows: async () => [],
      runHelper: async () => ({ ok: true, isAdministrator: true, originalPriority: 32 }),
      audit: () => {},
    })
    const status = controller.status()
    assert.equal(status.v22.version, V22_RUNTIME_VERSION)
    assert.equal(status.v22.platformMatrix.total, 8)
    assert.equal(status.v22.platformMatrix.ok, false)
    controller.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
