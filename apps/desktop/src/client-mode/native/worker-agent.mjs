// SPDX-License-Identifier: AGPL-3.0-or-later
// Reference Fang worker agent for the client-owned mode channel (v2.6.0).
//
// A worker process connects to the client mode endpoint, announces its task and
// then honours pause / resume / checkpoint / status. It writes a checkpoint on
// pause so a later resume can prove where the work stopped. This file is the
// worker side of the contract: the desktop client never reports a paused worker
// without the ack produced here.
//
// Usage: electron-or-node worker-agent.mjs --data-dir <dir> --task-id <id> [--hold-ms 60000]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const value = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[++index] : 'true'
    out[key] = value
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const dataDir = args['data-dir']
const taskId = args['task-id'] ?? `task-${process.pid}`
const holdMs = Math.max(0, Number(args['hold-ms'] ?? 0))
if (!dataDir) {
  console.error('worker-agent: --data-dir is required')
  process.exit(2)
}

const endpointFile = join(dataDir, 'worker-endpoint.json')
const checkpointDir = join(dataDir, 'worker-checkpoints')
mkdirSync(checkpointDir, { recursive: true })

let state = 'running'
let workUnits = 0
let socket = null
let heartbeatTimer = null
let holdTimer = null

function readEndpoint() {
  if (!existsSync(endpointFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(endpointFile, 'utf8'))
    return parsed?.state === 'listening' ? parsed : null
  } catch {
    return null
  }
}

function writeCheckpoint(reason) {
  const file = join(checkpointDir, `${taskId}.json`)
  const checkpoint = { taskId, pid: process.pid, workUnits, reason, at: new Date().toISOString() }
  writeFileSync(file, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8')
  return checkpoint
}

function send(message) {
  if (!socket || socket.destroyed) return false
  socket.write(`${JSON.stringify(message)}\n`)
  return true
}

function ack(idempotencyKey, extra = {}) {
  send({ type: 'ack', idempotencyKey, ok: true, state, ...extra })
}

function onCommand(message) {
  const key = String(message.idempotencyKey ?? '')
  if (key === '') return
  switch (message.command) {
    case 'pause': {
      if (state === 'paused') { ack(key, { checkpoint: writeCheckpoint('already-paused') }); return }
      state = 'pausing'
      const checkpoint = writeCheckpoint('pause')
      state = 'paused'
      ack(key, { checkpoint })
      return
    }
    case 'resume': {
      state = 'resuming'
      state = 'running'
      ack(key)
      return
    }
    case 'checkpoint': {
      const checkpoint = writeCheckpoint('requested')
      ack(key, { checkpoint })
      return
    }
    case 'status': {
      ack(key, { checkpoint: null })
      return
    }
    default: {
      send({ type: 'ack', idempotencyKey: key, ok: false, state, error: 'unsupported-command' })
    }
  }
}

function connect() {
  const endpoint = readEndpoint()
  if (!endpoint || !endpoint.token) return false
  socket = net.connect(endpoint.pipe)
  socket.setNoDelay?.(true)
  let buffer = ''
  socket.on('connect', () => {
    send({
      type: 'hello',
      protocol: Number(endpoint.protocol),
      token: endpoint.token,
      pid: process.pid,
      taskId,
      state,
      instanceId: `${taskId}:${process.pid}`,
    })
    heartbeatTimer = setInterval(() => send({ type: 'heartbeat', state, workUnits }), Math.max(1000, Number(endpoint.heartbeatMs ?? 3000)))
    heartbeatTimer.unref?.()
    // Simulated business work; a pause does not stop this counter from being
    // reported, which is exactly what the checkpoint proves.
    workUnits += 1
    if (holdMs > 0) holdTimer = setTimeout(() => { shutdown(0) }, holdMs)
    process.stdout.write(`worker-agent: connected task=${taskId} pid=${process.pid}\n`)
  })
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') {
        let message
        try { message = JSON.parse(line) } catch (_malformedServerLine) { /* a malformed server line is ignored, never fatal */ }
        if (message?.type === 'command') onCommand(message)
      }
      index = buffer.indexOf('\n')
    }
  })
  socket.on('error', () => { /* reconnect below */ })
  socket.on('close', () => {
    socket = null
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    setTimeout(() => { if (!shutdownRequested) connect() }, 1000).unref?.()
  })
  return true
}

let shutdownRequested = false
function shutdown(code) {
  shutdownRequested = true
  writeCheckpoint('shutdown')
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  if (holdTimer) clearTimeout(holdTimer)
  try { socket?.end() } catch (_socketAlreadyClosed) { /* ignore */ }
  process.exit(code)
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

const deadline = Date.now() + 10_000
const waitForEndpoint = setInterval(() => {
  if (connect()) {
    clearInterval(waitForEndpoint)
  } else if (Date.now() > deadline) {
    clearInterval(waitForEndpoint)
    console.error('worker-agent: endpoint not available')
    process.exit(3)
  }
}, 250)
