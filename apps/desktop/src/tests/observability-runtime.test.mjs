// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7 runtime contract: status() exposes the journal view, registered metric
// samples, redaction and a trace for a real operation.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDshModeController } from '../client-mode/dsh-mode.ts'

test('dsh-mode.observability exposes journal, metrics and a closed trace', async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-observability-'))
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  try {
    const controller = createDshModeController({
      platform: 'win32',
      role: 'mother',
      dataDir: path.join(root, 'data'),
      helperPath,
      selfOptimize: false,
      readRows: async () => [],
      runHelper: async (command) => {
        if (command === 'memory') {
          return {
            ok: true,
            totalPhysBytes: 32 * 1024 ** 3,
            availPhysBytes: 16 * 1024 ** 3,
            totalPageFileBytes: 48 * 1024 ** 3,
            availPageFileBytes: 40 * 1024 ** 3,
          }
        }
        if (command === 'status') return { ok: true, isAdministrator: false }
        return { ok: true }
      },
      audit: () => {},
    })
    await controller.initialize()
    const idle = controller.status().observability
    assert.equal(idle.traceId, null)
    assert.equal(idle.journal.entries, 0)
    assert.equal(idle.journal.walPresent, false)
    assert.deepEqual(idle.metricSamples.map((row) => row.name), ['queue_depth', 'journal_entries'])
    assert.equal(idle.closure.closed, false)
    assert.ok(idle.closure.gaps.some((gap) => gap.metric === 'execution_ms'))

    const result = await controller.setMode('performance')
    assert.equal(result.ok, true, JSON.stringify(result))
    const status = controller.status()
    assert.ok(status.observability.traceId)
    assert.equal(status.observability.trace.closed, true)
    assert.equal(status.observability.trace.events[0].phase, 'accepted')
    assert.ok(status.observability.trace.events.some((event) => event.phase === 'executing'))
    assert.equal(status.observability.redaction.record.event, 'dsh-mode-status')
    controller.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
