// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.7 wiring: the service controller must read real SCM state and must never
// pause anything. The guard, not the intent, is what gets asserted here.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV26Hub, V26_VERSIONS } from '../client-mode/trains/v26.ts'

function tempDir() {
  return fs.mkdtempSync(path.join(process.env.TMP || process.env.TEMP || os.tmpdir(), 'v26-hub-'))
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

test('nothing declared is reported as nothing declared, never as success-by-default', async () => {
  const dir = tempDir()
  const hub = createV26Hub()
  assert.deepEqual(hub.versions, V26_VERSIONS)
  assert.equal(hub.status(context(dir)).code, 'service-probe-not-run')

  await hub.onInitialize(context(dir))
  const status = hub.status(context(dir))
  assert.equal(status.serviceControl.declaredSource, 'absent')
  assert.equal(status.serviceControl.declaredCount, 0)
  assert.equal(status.serviceControl.probeState, 'nothing-declared')
  assert.equal(status.serviceControl.pausedAnything, false)
  assert.equal(status.serviceControl.blocklisted.length, status.serviceControl.blocklistSize)
  // Nothing declared means no readback was exercised: that is "idle", not a pass.
  assert.equal(status.probed, false)
  assert.equal(status.ok, false)
})

test('a declared own service is planned but the pause is refused on real readback', async () => {
  const dir = tempDir()
  fs.writeFileSync(
    path.join(dir, 'client-mode-services.json'),
    JSON.stringify([{ name: 'weng-test-nonexistent', own: true, supportsPause: true }]),
    'utf8',
  )
  const hub = createV26Hub()
  await hub.onInitialize(context(dir))
  const probe = hub.status(context(dir)).serviceControl
  assert.equal(probe.declaredCount, 1)
  assert.equal(probe.rows.length, 1)
  const row = probe.rows[0]
  assert.equal(row.pausePlanned, true)
  // The service does not exist, so the real readback is not "paused" and the
  // guard must reject the pause instead of claiming it happened.
  assert.notEqual(row.readback, 'paused')
  assert.equal(row.guardAccepted, false)
  assert.equal(row.guardCode, 'readback-mismatch')
  assert.equal(probe.pausedAnything, false)
})

test('a blocklisted system service is refused even when it is declared as own', async () => {
  const dir = tempDir()
  fs.writeFileSync(
    path.join(dir, 'client-mode-services.json'),
    JSON.stringify([{ name: 'lsass', own: true, supportsPause: true }]),
    'utf8',
  )
  const hub = createV26Hub()
  await hub.onInitialize(context(dir))
  const probe = hub.status(context(dir)).serviceControl
  assert.equal(probe.rows[0].pausePlanned, false)
  assert.equal(probe.rows[0].pauseCode, 'system-service-refused')
  assert.equal(probe.blocklistBroken ?? false, false)
})

test('the probe payload follows the declaration on disk', async () => {
  const dir = tempDir()
  const write = (list) => fs.writeFileSync(path.join(dir, 'client-mode-services.json'), JSON.stringify(list), 'utf8')
  const hub = createV26Hub()

  write([{ name: 'weng-a', own: true, supportsPause: true }])
  await hub.onInitialize(context(dir))
  const one = hub.status(context(dir)).serviceControl

  write([
    { name: 'weng-a', own: true, supportsPause: true },
    { name: 'weng-b', own: true, supportsPause: false },
  ])
  await hub.onInitialize(context(dir))
  const two = hub.status(context(dir)).serviceControl

  assert.equal(one.declaredCount, 1)
  assert.equal(two.declaredCount, 2)
  assert.equal(two.rows.find((row) => row.service === 'weng-b').pauseCode, 'pause-unsupported')
})
