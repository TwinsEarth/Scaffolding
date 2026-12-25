// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5 runtime contract: memory status is collected from the real helper,
// missing metrics remain unknown, and the heap plan uses the launcher request
// plus the runtime's measured heap limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

const GIB = 1024 ** 3

test('dsh-mode.memory exposes real system metrics, top processes and heap plan', async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-memory-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  const rows = [
    { pid: 11, name: 'small.exe', workingSetMB: 10 },
    { pid: 12, name: 'large.exe', workingSetMB: 300 },
    { pid: 13, name: 'medium.exe', workingSetMB: 100 },
  ]
  try {
    const controller = createDshModeController({
      platform: 'win32',
      role: 'mother',
      dataDir: path.join(root, 'data'),
      helperPath,
      selfOptimize: false,
      readRows: async () => rows,
      runHelper: async (command) => {
        if (command === 'memory') {
          return {
            ok: true,
            memoryLoadPercent: 50,
            totalPhysBytes: 32 * GIB,
            availPhysBytes: 16 * GIB,
            totalPageFileBytes: 48 * GIB,
            availPageFileBytes: 40 * GIB,
            totalVirtualBytes: 128 * GIB,
            availVirtualBytes: 120 * GIB,
          }
        }
        if (command === 'status') return { ok: true, isAdministrator: false }
        return { ok: true }
      },
      audit: () => {},
    })
    await controller.initialize()
    let memory = controller.status().memory
    // The process panel is intentionally refreshed in the background so a slow
    // process enumeration can never block a mode change. Wait for that refresh.
    for (let i = 0; i < 50 && !(memory.processes?.length > 0); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      memory = controller.status().memory
    }
    assert.equal(memory.ok, true)
    assert.equal(memory.system.metrics.workingSetBytes, 16 * GIB)
    assert.equal(memory.system.metrics.commitBytes, 8 * GIB)
    assert.equal(memory.system.metrics.pageFileBytes, 16 * GIB)
    assert.equal(memory.system.metrics.osReserveBytes, null)
    assert.equal(memory.system.unknown.includes('osReserveBytes'), true)
    assert.deepEqual(memory.processes.map((row) => row.pid), [12, 13, 11])
    assert.equal(memory.panel.rows[0].pid, 12)
    assert.equal(memory.preflight.level, 'allow')
    assert.equal(memory.budget.known, true)
    assert.equal(memory.heap.requestedGB, 8)
    assert.equal(memory.heap.runtimeLimitGB > 0, true)
    controller.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
