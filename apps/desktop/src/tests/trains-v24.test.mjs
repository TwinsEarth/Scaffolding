// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.7 wiring: the fault matrix must run on the real journal, not in a vacuum.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV24Hub, V24_VERSIONS } from '../client-mode/trains/v24.ts'
import { packJournal } from '../client-mode/journal-v2.ts'

function tempDir() {
  return fs.mkdtempSync(path.join(process.env.TMP || process.env.TEMP || os.tmpdir(), 'v24-hub-'))
}

function context(dir, extra = {}) {
  return {
    dataDir: dir,
    platform: 'win32',
    role: 'mother',
    mode: 'standard',
    phase: 'idle',
    helperPath: '',
    osBuild: 26300,
    journalEntries: 0,
    suspended: 0,
    now: 1765000000000,
    modeConfigPath: path.join(dir, 'dsh-mode.json'),
    ...extra,
  }
}

test('fault matrix runs against a real journal file and keeps "simulated" honest', async () => {
  const dir = tempDir()
  const journal = packJournal([
    { pid: 4242, action: 'suspend', startTicks: 11, image: 'node.exe', phase: 'idle' },
    { pid: 4243, action: 'suspend', startTicks: 12, image: 'node.exe', phase: 'idle' },
  ])
  fs.writeFileSync(path.join(dir, 'dsh-mode-journal.json'), JSON.stringify(journal), 'utf8')

  const hub = createV24Hub()
  assert.deepEqual(hub.versions, V24_VERSIONS)
  // Before initialize the hub must not pretend to have a verdict.
  assert.equal(hub.status(context(dir)).ok, false)
  assert.equal(hub.status(context(dir)).code, 'fault-matrix-not-run')

  await hub.onInitialize(context(dir))
  const status = hub.status(context(dir, { journalEntries: 2 }))
  assert.equal(status.ok, true, JSON.stringify(status.faultMatrix?.results))
  assert.equal(status.faultMatrix.simulated, true)
  assert.equal(status.faultMatrix.seed, 'dsh-mode-journal.json')
  assert.equal(status.faultMatrix.seedEntries, 2)
  assert.equal(status.faultMatrix.results.length, 4)

  const byFault = Object.fromEntries(status.faultMatrix.results.map((row) => [row.fault, row]))
  assert.equal(byFault['vm-power-loss'].phase, 'standard')
  assert.equal(byFault['force-kill'].phase, 'standard')
  assert.equal(byFault['torn-write'].phase, 'standard')
  // A torn tail must be REFUSED by the reader before the snapshot is adopted.
  assert.equal(byFault['torn-write'].tornRefused, true)
  assert.equal(byFault['journal-corrupt'].phase, 'degraded')
  assert.equal(fs.existsSync(path.join(dir, 'v24-fault-evidence.json')), true)
})

test('the matrix is driven by real input, not a constant', async () => {
  const empty = tempDir()
  const hubA = createV24Hub()
  await hubA.onInitialize(context(empty, { journalEntries: 0 }))
  const oneEntry = hubA.status(context(empty)).faultMatrix

  const empty2 = tempDir()
  const hubB = createV24Hub()
  await hubB.onInitialize(context(empty2, { journalEntries: 5 }))
  const fiveEntries = hubB.status(context(empty2)).faultMatrix

  assert.equal(oneEntry.seed, 'derived-from-context')
  assert.equal(oneEntry.seedEntries, 1)
  assert.equal(fiveEntries.seedEntries, 5)
  assert.notEqual(oneEntry.seedEntries, fiveEntries.seedEntries)
})

test('a corrupt journal on disk makes the adoption path fail instead of passing', async () => {
  const dir = tempDir()
  fs.writeFileSync(path.join(dir, 'dsh-mode-journal.json'), '{"version":2,"entries":[{"pid":1}]}', 'utf8')
  const hub = createV24Hub()
  await hub.onInitialize(context(dir))
  const status = hub.status(context(dir))
  assert.equal(status.ok, false)
  const byFault = Object.fromEntries(status.faultMatrix.results.map((row) => [row.fault, row]))
  // A v2 journal whose only entry fails its checksum is corrupt, not empty.
  assert.equal(byFault['vm-power-loss'].phase, 'degraded')
  assert.equal(status.faultMatrix.failing.includes('vm-power-loss'), true)
})
