// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6 worker channel runtime tests: the endpoint is a real named pipe, the
// reference worker is a real separate process, and a pause is only accepted
// with the worker's own ack plus a checkpoint file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'

import { createWorkerChannel, readWorkerEndpoint } from '../client-mode/worker-ipc.ts'

const stamp = new Date()
const tmpRoot = path.resolve('tmp', stamp.toISOString().slice(0, 10), `t${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`)
const agentPath = path.resolve('ci/client-mode/native/worker-agent.mjs')

function waitFor(predicate, timeoutMs = 8000, stepMs = 50) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(true) }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(/* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('timeout')) }
    }, stepMs)
  })
}

function startAgent(dataDir, taskId) {
  return spawn(process.execPath, [agentPath, '--data-dir', dataDir, '--task-id', taskId], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

test('a real worker process connects, pauses with a checkpoint and resumes', async () => {
  const dataDir = path.join(tmpRoot, 'channel')
  mkdirSync(dataDir, { recursive: true })
  const channel = createWorkerChannel({ dataDir })
  const started = await channel.start()
  assert.equal(started.ok, true)
  assert.equal(channel.listening, true)

  const endpoint = readWorkerEndpoint(dataDir)
  assert.equal(endpoint.ok, true)
  assert.equal(endpoint.pipe, channel.pipeName)

  const agent = startAgent(dataDir, 'task-alpha')
  try {
    await waitFor(() => channel.counts().total === 1)
    assert.equal(channel.counts().running, 1)

    const pause = await channel.pause({ idempotencyKey: 'pause-test-0001', timeoutMs: 4000 })
    assert.equal(pause.targeted, 1)
    assert.equal(pause.acknowledged.length, 1)
    assert.equal(pause.acknowledged[0].state, 'paused')
    assert.equal(pause.timedOut.length, 0)

    const checkpointFile = path.join(dataDir, 'worker-checkpoints', 'task-alpha.json')
    await waitFor(() => existsSync(checkpointFile))
    const checkpoint = JSON.parse(readFileSync(checkpointFile, 'utf8'))
    assert.equal(checkpoint.taskId, 'task-alpha')
    assert.equal(checkpoint.reason, 'pause')

    const resume = await channel.resume({ idempotencyKey: 'resume-test-0001', timeoutMs: 4000 })
    assert.equal(resume.acknowledged[0].state, 'running')
    assert.equal(channel.counts().paused, 0)
  } finally {
    agent.kill()
    await channel.stop()
  }
  assert.equal(channel.listening, false)
})

test('a worker with a forged token never registers', async () => {
  const dataDir = path.join(tmpRoot, 'reject')
  mkdirSync(dataDir, { recursive: true })
  const channel = createWorkerChannel({ dataDir })
  await channel.start()
  const endpoint = readWorkerEndpoint(dataDir)
  const forged = spawn(process.execPath, ['-e', `
    const net = require('node:net')
    const socket = net.connect(process.argv[1])
    socket.on('connect', () => socket.write(JSON.stringify({ type: 'hello', protocol: 1, token: 'deadbeef', pid: process.pid }) + '\\n'))
    socket.on('data', () => process.exit(0))
    setTimeout(() => process.exit(0), 2000)
  `, endpoint.pipe], { stdio: 'ignore', windowsHide: true })
  await new Promise((resolve) => forged.on('exit', resolve))
  assert.equal(channel.counts().total, 0)
  await channel.stop()
})

test('a command with no connected workers reports no-workers instead of a fake pause', async () => {
  const dataDir = path.join(tmpRoot, 'empty')
  mkdirSync(dataDir, { recursive: true })
  const channel = createWorkerChannel({ dataDir })
  await channel.start()
  const pause = await channel.pause({ idempotencyKey: 'pause-test-0002', timeoutMs: 500 })
  assert.equal(pause.noWorkers, true)
  assert.equal(pause.targeted, 0)
  await channel.stop()
})
