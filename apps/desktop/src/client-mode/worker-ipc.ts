/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, typescript/no-confusing-void-expression -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.0/v2.6.2 worker control channel: a real named-pipe endpoint owned by the
// client. Fang workers opt in by connecting and answering pause / resume /
// checkpoint / status; workers that never connect keep the legacy hard-suspend
// path. The channel never suspends the renderer and never reports a paused
// worker without a readback from the worker itself.

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

import { WORKER_STATES, createWorkerLedger, normalizeWorkerReply } from './worker-contract.ts'

export const WORKER_PROTOCOL_VERSION = 1
export const WORKER_ENDPOINT_FILE = 'worker-endpoint.json'
export const WORKER_HELLO_TIMEOUT_MS = 5_000
export const WORKER_COMMAND_TIMEOUT_MS = 15_000
const MAX_LINE_BYTES = 64 * 1024
const HEARTBEAT_STALE_MS = 30_000

export function workerPipePath(dataDir) {
  const digest = createHash('sha256').update(String(dataDir).toLowerCase()).digest('hex').slice(0, 12)
  if (process.platform === 'win32') return `\\\\.\\pipe\\weng-mode-worker-v1-${digest}`
  return join(dataDir, 'worker-v1.sock')
}

function endpointPath(dataDir) {
  return join(dataDir, WORKER_ENDPOINT_FILE)
}

/**
 * Create the client-owned worker channel.
 * @param {{dataDir: string, now?: () => number, heartbeatMs?: number}} options
 */
export function createWorkerChannel(options = {}) {
  const dataDir = String(options.dataDir ?? '')
  const now = options.now ?? Date.now
  const heartbeatMs = Math.max(1000, Number(options.heartbeatMs ?? 3000))
  const pipe = workerPipePath(dataDir)
  const token = randomBytes(16).toString('hex')
  const ledger = createWorkerLedger()
  const sessions = new Map() // instanceId -> session
  const log = []
  let server = null
  let listening = false
  let lastError = null
  let lastCommand = null
  let sockets = new Set()

  function record(event, detail = {}) {
    log.push({ at: now(), event, ...detail })
    if (log.length > 200) log.splice(0, log.length - 200)
  }

  function writeEndpoint(state) {
    try {
      writeFileSync(endpointPath(dataDir), `${JSON.stringify({
        protocol: WORKER_PROTOCOL_VERSION,
        pipe,
        token: state === 'listening' ? token : '',
        pid: process.pid,
        state,
        heartbeatMs,
        at: now(),
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      lastError = `endpoint-write-failed:${error?.code ?? error}`
    }
  }

  function send(socket, message) {
    try {
      socket.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  function sessionSnapshot() {
    return [...sessions.values()].map(session => ({
      instanceId: session.instanceId,
      pid: session.pid,
      taskId: session.taskId,
      state: session.state,
      partial: session.partial,
      lastSeen: session.lastSeen,
      stale: now() - session.lastSeen > HEARTBEAT_STALE_MS,
      checkpoint: session.checkpoint ?? null,
    }))
  }

  function accountStates() {
    const workers = sessionSnapshot()
    const counts = { total: workers.length, paused: 0, running: 0, failed: 0, unknown: 0 }
    for (const worker of workers) {
      if (worker.state === 'paused') counts.paused += 1
      else if (worker.state === 'running' || worker.state === 'pausing' || worker.state === 'resuming') counts.running += 1
      else if (worker.state === 'failed') counts.failed += 1
      else counts.unknown += 1
    }
    return counts
  }

  function attach(socket) {
    sockets.add(socket)
    let buffer = ''
    let bound = null
    const helloTimer = setTimeout(() => {
      if (bound === null) { record('hello-timeout'); socket.destroy() }
    }, WORKER_HELLO_TIMEOUT_MS)
    helloTimer.unref?.()

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > MAX_LINE_BYTES * 4) { record('line-too-long'); socket.destroy(); return }
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line !== '') handleLine(line)
        index = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => { /* the close handler owns cleanup */ })
    socket.on('close', () => {
      clearTimeout(helloTimer)
      sockets.delete(socket)
      if (bound !== null) {
        sessions.delete(bound)
        record('worker-gone', { instanceId: bound })
      }
    })

    function handleLine(line) {
      let message
      try { message = JSON.parse(line) } catch { record('malformed-line'); return }
      if (bound === null) {
        if (message?.type !== 'hello') { record('hello-required'); socket.destroy(); return }
        if (Number(message.protocol) !== WORKER_PROTOCOL_VERSION) {
          send(socket, { type: 'rejected', code: 'protocol-mismatch', expected: WORKER_PROTOCOL_VERSION })
          socket.destroy()
          return
        }
        if (String(message.token ?? '') !== token) {
          send(socket, { type: 'rejected', code: 'bad-token' })
          socket.destroy()
          return
        }
        const instanceId = String(message.instanceId ?? '').slice(0, 64) || `pid-${message.pid}`
        if (sessions.has(instanceId)) {
          const existing = sessions.get(instanceId)
          if (existing && existing.pid !== Number(message.pid)) {
            send(socket, { type: 'rejected', code: 'instance-conflict' })
            socket.destroy()
            return
          }
        }
        bound = instanceId
        sessions.set(instanceId, {
          instanceId,
          socket,
          pid: Number(message.pid) || null,
          taskId: message.taskId === undefined ? null : String(message.taskId),
          state: WORKER_STATES.includes(message.state) ? message.state : 'running',
          partial: false,
          lastSeen: now(),
          checkpoint: message.checkpoint ?? null,
        })
        clearTimeout(helloTimer)
        send(socket, { type: 'welcome', protocol: WORKER_PROTOCOL_VERSION, heartbeatMs, pid: process.pid })
        record('worker-registered', { instanceId, pid: Number(message.pid) || null, taskId: message.taskId ?? null })
        return
      }
      const session = sessions.get(bound)
      if (!session) return
      if (message?.type === 'heartbeat') {
        session.lastSeen = now()
        if (WORKER_STATES.includes(message.state)) session.state = message.state
        return
      }
      if (message?.type === 'ack') {
        const key = String(message.idempotencyKey ?? '')
        if (key === '') { record('ack-without-key', { instanceId: bound }); return }
        const normalized = normalizeWorkerReply({ ok: message.ok !== false, state: message.state, error: message.error, partial: message.partial })
        session.lastSeen = now()
        session.state = normalized.state
        session.partial = normalized.partial
        session.checkpoint = message.checkpoint ?? session.checkpoint ?? null
        ledger.remember(`${key}:${bound}`, { ...normalized, taskId: session.taskId })
        record('ack', { instanceId: bound, key, state: normalized.state, partial: normalized.partial })
      }
    }
  }

  /**
   * Send one command to every connected worker (or a single task) and collect
   * acknowledgements. A worker that never answers is reported as timed out and
   * stays eligible for the legacy suspend path.
   */
  async function command(name, options = {}) {
    const timeoutMs = Math.max(1, Number(options.timeoutMs ?? WORKER_COMMAND_TIMEOUT_MS))
    const key = String(options.idempotencyKey ?? randomBytes(9).toString('hex'))
    const targets = [...sessions.values()].filter(session => options.taskId === undefined
      || session.taskId === String(options.taskId))
    if (targets.length === 0) {
      lastCommand = { command: name, key, at: now(), targeted: 0, acknowledged: 0, timedOut: 0, states: [] }
      return { ok: true, command: name, key, targeted: 0, acknowledged: [], timedOut: [], states: [], noWorkers: true }
    }
    const results = new Map()
    const pending = new Set(targets.map(session => session.instanceId))
    for (const session of targets) {
      send(session.socket, { type: 'command', command: name, idempotencyKey: key, timeoutMs, taskId: session.taskId })
    }
    const deadline = now() + timeoutMs
    while (pending.size > 0 && now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - now()))))
      for (const instanceId of [...pending]) {
        const entry = ledger.get(`${key}:${instanceId}`)
        if (entry) {
          results.set(instanceId, entry)
          pending.delete(instanceId)
        }
        const session = sessions.get(instanceId)
        if (!session) { results.set(instanceId, { state: 'unknown', code: 'worker-gone', partial: false }); pending.delete(instanceId) }
      }
    }
    const acknowledged = []
    const timedOut = []
    for (const session of targets) {
      const entry = results.get(session.instanceId)
      if (entry) acknowledged.push({ instanceId: session.instanceId, pid: session.pid, taskId: session.taskId, ...entry })
      else timedOut.push({ instanceId: session.instanceId, pid: session.pid, taskId: session.taskId, state: session.state })
    }
    const states = [...new Set(acknowledged.map(item => item.state))]
    lastCommand = { command: name, key, at: now(), targeted: targets.length, acknowledged: acknowledged.length, timedOut: timedOut.length, states }
    record('command', lastCommand)
    return { ok: true, command: name, key, targeted: targets.length, acknowledged, timedOut, states }
  }

  async function start() {
    if (listening) return { ok: true, pipe, already: true }
    if (process.platform !== 'win32' && existsSync(pipe)) {
      try { unlinkSync(pipe) } catch (_stalePipeUnlinkFailed) { /* a live socket simply refuses the bind below */ }
    }
    server = net.createServer((socket) => {
      socket.setNoDelay?.(true)
      attach(socket)
    })
    const started = await new Promise((resolve) => {
      server.once('error', error => resolve({ ok: false, code: error?.code ?? 'listen-failed', message: String(error?.message ?? error) }))
      server.listen(pipe, () => resolve({ ok: true }))
    })
    if (!started.ok) {
      lastError = started.code
      record('listen-failed', { code: started.code })
      server = null
      return started
    }
    listening = true
    // Electron keeps the process alive on its own. Unref'ing the named pipe lets
    // a plain-node test or CLI exit cleanly even while the channel is open.
    server.unref?.()
    writeEndpoint('listening')
    record('listening', { pipe })
    return { ok: true, pipe }
  }

  async function stop() {
    for (const socket of sockets) { try { socket.destroy() } catch (_socketDestroyFailed) { /* ignore */ } }
    sockets = new Set()
    sessions.clear()
    if (server) {
      await new Promise(resolve => server.close(() => resolve(null)))
      server = null
    }
    listening = false
    try { if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir)) } catch (_endpointUnlinkFailed) { /* endpoint file is best-effort */ }
    record('stopped')
    return { ok: true }
  }

  return {
    protocol: WORKER_PROTOCOL_VERSION,
    pipeName: pipe,
    endpointFile: endpointPath(dataDir),
    token,
    heartbeatMs,
    start,
    stop,
    pause: (options = {}) => command('pause', options),
    resume: (options = {}) => command('resume', options),
    checkpoint: (options = {}) => command('checkpoint', options),
    status: (options = {}) => command('status', options),
    get listening() { return listening },
    get lastError() { return lastError },
    get lastCommand() { return lastCommand },
    workers: sessionSnapshot,
    counts: accountStates,
    recent: () => log.slice(-50),
    snapshot() {
      return {
        protocol: WORKER_PROTOCOL_VERSION,
        listening,
        pipe,
        workers: sessionSnapshot(),
        counts: accountStates(),
        lastCommand,
        lastError,
        recent: log.slice(-10),
      }
    },
  }
}

/** Read the endpoint file a worker needs in order to connect. */
export function readWorkerEndpoint(dataDir) {
  const file = join(String(dataDir), WORKER_ENDPOINT_FILE)
  if (!existsSync(file)) return { ok: false, code: 'endpoint-missing' }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.state !== 'listening' || !parsed?.pipe || !parsed?.token) return { ok: false, code: 'endpoint-not-listening' }
    if (Number(parsed.protocol) !== WORKER_PROTOCOL_VERSION) return { ok: false, code: 'protocol-mismatch' }
    return { ok: true, ...parsed }
  } catch (error) {
    return { ok: false, code: 'endpoint-unreadable', detail: String(error?.message ?? error) }
  }
}
