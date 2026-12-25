// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4 external supervisor tests: single ownership, a detached daemon that
// survives its parent, and a crash recovery that rewrites the mode state instead
// of leaving the journal ownerless.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'

import { createWatchdogSupervisor } from '../client-mode/watchdog-supervisor.ts'

const stamp = new Date()
const tmpRoot = path.resolve('tmp', stamp.toISOString().slice(0, 10), `w${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`)
const daemonPath = path.resolve('ci/client-mode/native/watchdog-daemon.mjs')

function waitFor(predicate, timeoutMs = 15000, stepMs = 100) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(true) }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(/* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('timeout')) }
    }, stepMs)
  })
}

test('the supervisor reuses a live owner and removes its record on stop', () => {
  const dataDir = path.join(tmpRoot, 'owner')
  mkdirSync(dataDir, { recursive: true })
  const spawned = []
  const supervisor = createWatchdogSupervisor({
    dataDir,
    daemonPath,
    helperPath: 'C:\\fake\\helper.exe',
    spawnImpl: (command, args) => {
      spawned.push({ command, args })
      return { pid: 424242, unref() {} }
    },
  })
  const first = supervisor.start()
  assert.equal(first.ok, true)
  assert.equal(spawned.length, 1)
  assert.ok(spawned[0].args.includes('--parent-pid'))
  assert.equal(supervisor.status().supervisor, 'running')

  const second = supervisor.start()
  assert.equal(second.already, true)
  assert.equal(spawned.length, 1)

  const stopped = supervisor.stop()
  assert.equal(stopped.ok, true)
  assert.equal(existsSync(path.join(dataDir, 'watchdog-owner.json')), false)
})

test('a detached daemon survives its parent and restores the state file', async () => {
  const dataDir = path.join(tmpRoot, 'daemon')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(path.join(dataDir, 'dsh-mode.json'), `${JSON.stringify({
    version: 1, mode: 'performance', phase: 'idle', operationId: 'op-parent', pendingMode: null, lastError: null, updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8')
  writeFileSync(path.join(dataDir, 'dsh-mode-journal.json'), `${JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), entries: [] }, null, 2)}\n`, 'utf8')

  const parent = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 400)'], { stdio: 'ignore', windowsHide: true })
  const daemon = spawn(process.execPath, [
    daemonPath,
    '--data-dir', dataDir,
    '--parent-pid', String(parent.pid),
    '--helper', path.join(dataDir, 'missing-helper.exe'),
    '--owner', 'owner-under-test',
    '--poll-ms', '200',
  ], { stdio: 'ignore', windowsHide: true, detached: false })

  const daemonExit = new Promise((resolve) => daemon.on('exit', (code) => resolve(code)))
  await new Promise((resolve) => parent.on('exit', resolve))
  const code = await daemonExit
  assert.equal(code, 0)

  const state = JSON.parse(readFileSync(path.join(dataDir, 'dsh-mode.json'), 'utf8'))
  assert.equal(state.mode, 'standard')
  assert.equal(state.phase, 'degraded')
  assert.equal(state.lastError, 'watchdog-recovered-empty-journal')

  const report = JSON.parse(readFileSync(path.join(dataDir, 'watchdog-recovery.json'), 'utf8'))
  assert.equal(report.reason, 'parent-gone')
  assert.equal(report.previous.mode, 'performance')
  assert.equal(report.helperAvailable, false)
})

test('a crash recovery report from the previous run is consumed once and can be cleared', () => {
  const dataDir = path.join(tmpRoot, 'report')
  mkdirSync(dataDir, { recursive: true })
  const reportPath = path.join(dataDir, 'watchdog-recovery.json')
  // The daemon writes the report after the previous main died, so its timestamp
  // is necessarily older than this supervisor's startedAt. It must still be
  // delivered to the new process: the old startedAt guard swallowed it and the
  // degraded flag was lost on restart.
  const reportAt = new Date(Date.now() - 60_000).toISOString()
  writeFileSync(reportPath, `${JSON.stringify({ at: reportAt, reason: 'parent-gone', results: [{ pid: 4242, ok: true }] })}\n`, 'utf8')
  const supervisor = createWatchdogSupervisor({
    dataDir,
    daemonPath,
    helperPath: 'C:\\fake\\helper.exe',
    spawnImpl: () => ({ pid: 515151, unref() {} }),
  })
  supervisor.start()
  const report = supervisor.takeRecovery()
  assert.equal(report.reason, 'parent-gone')
  assert.equal(report.at, reportAt)
  assert.equal(supervisor.takeRecovery().at, reportAt)
  supervisor.clearRecovery()
  assert.equal(existsSync(reportPath), false)
  assert.equal(supervisor.takeRecovery(), null)
  supervisor.stop()
})

test('a report without a valid timestamp is ignored instead of trusted', () => {
  const dataDir = path.join(tmpRoot, 'bad-report')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(path.join(dataDir, 'watchdog-recovery.json'), `${JSON.stringify({ reason: 'parent-gone', at: 'not-a-date' })}\n`, 'utf8')
  const supervisor = createWatchdogSupervisor({
    dataDir,
    daemonPath,
    helperPath: 'C:\\fake\\helper.exe',
    spawnImpl: () => ({ pid: 515152, unref() {} }),
  })
  supervisor.start()
  assert.equal(supervisor.takeRecovery(), null)
  supervisor.stop()
})
