// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6 end-to-end in one process: a real worker agent is paused through the
// controller's hibernate path, the queue stays closed while hibernating, and
// standard mode only resumes after the worker answers.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const stamp = new Date()
const tmpRoot = path.resolve('tmp', stamp.toISOString().slice(0, 10), `h${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`)
const agentPath = path.resolve('ci/client-mode/native/worker-agent.mjs')
const { createDshModeController } = await import(pathToFileURL(path.resolve('ci/client-mode/dsh-mode.ts')).href)

function waitFor(predicate, timeoutMs = 10000, stepMs = 50) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(true) }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(/* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('timeout')) }
    }, stepMs)
  })
}

test('hibernate pauses a real worker and standard resumes it', async () => {
  const dataDir = path.join(tmpRoot, 'mode')
  mkdirSync(dataDir, { recursive: true })
  const helperPath = path.join(dataDir, 'weng-mode-helper.exe')
  writeFileSync(helperPath, '')

  const helperCalls = []
  const controller = createDshModeController({
    dataDir,
    helperPath,
    platform: 'win32',
    enableExternalWatchdog: false,
    readRows: async () => [],
    stopManagedWorkloads: async () => ({ ok: true, stopped: [], managedProfiles: [] }),
    runHelper: async (command) => {
      helperCalls.push(command)
      if (command === 'status') return { ok: true, isAdministrator: true }
      return { ok: true, rows: [] }
    },
    audit: () => {},
  })

  await controller.initialize()
  const endpoint = JSON.parse(readFileSync(path.join(dataDir, 'worker-endpoint.json'), 'utf8'))
  assert.match(endpoint.pipe, /^\\\\\.\\pipe\\weng-mode-worker-v1-/)

  const agent = spawn(process.execPath, [agentPath, '--data-dir', dataDir, '--task-id', 'long-task-1'], { stdio: 'ignore', windowsHide: true })
  try {
    await waitFor(() => controller.status().workerChannel.counts.total === 1)

    const hibernated = await controller.setMode('hibernate')
    assert.equal(hibernated.ok, true)
    assert.equal(hibernated.mode, 'hibernate')
    assert.equal(hibernated.workerPause.ok, true)
    assert.equal(hibernated.workerPause.paused.length, 1)
    assert.equal(hibernated.workerPause.paused[0].pid, agent.pid)
    assert.equal(hibernated.workerPause.timedOut.length, 0)

    const status = controller.status()
    assert.equal(status.hibernate.session.state, 'paused')
    assert.equal(status.hibernate.queue.paused, true)
    assert.equal(status.mode, 'hibernate')
    assert.equal(agent.exitCode, null, 'a cooperative worker must not be killed')
    const checkpoint = path.join(dataDir, 'worker-checkpoints', 'long-task-1.json')
    assert.equal(existsSync(checkpoint), true)
    assert.equal(JSON.parse(readFileSync(checkpoint, 'utf8')).reason, 'pause')

    const standard = await controller.setMode('standard')
    assert.equal(standard.ok, true)
    assert.equal(standard.mode, 'standard')
    assert.equal(standard.workerResume.ok, true)
    const after = controller.status()
    assert.equal(after.hibernate.queue.paused, false)
    assert.equal(after.workerChannel.counts.running, 1)
    assert.equal(agent.exitCode, null)
  } finally {
    agent.kill()
    await controller.dispose()
  }
})

test('hibernate still commits when no worker is connected', async () => {
  const dataDir = path.join(tmpRoot, 'empty')
  mkdirSync(dataDir, { recursive: true })
  const helperPath = path.join(dataDir, 'weng-mode-helper.exe')
  writeFileSync(helperPath, '')

  const controller = createDshModeController({
    dataDir,
    helperPath,
    platform: 'win32',
    enableExternalWatchdog: false,
    readRows: async () => [],
    stopManagedWorkloads: async () => ({ ok: true, stopped: [], managedProfiles: [] }),
    runHelper: async (command) => (command === 'status' ? { ok: true, isAdministrator: true } : { ok: true, rows: [] }),
    audit: () => {},
  })
  const hibernated = await controller.setMode('hibernate')
  assert.equal(hibernated.ok, true)
  assert.equal(hibernated.workerPause.code, 'no-workers')
  assert.equal(controller.status().hibernate.session.state, 'running')
  assert.equal(controller.status().hibernate.queue.paused, true)
  await controller.setMode('standard')
  assert.equal(controller.status().hibernate.queue.paused, false)
  await controller.dispose()
})
