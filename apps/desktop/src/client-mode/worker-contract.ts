/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.0 Fang Worker contract: pause / resume / checkpoint / status. Unknown
// commands and unknown task ids are rejected by the client before they reach
// Fang; every request carries an idempotency key.

export const WORKER_COMMANDS = ['pause', 'resume', 'checkpoint', 'status']
export const WORKER_STATES = ['running', 'pausing', 'paused', 'resuming', 'failed', 'unknown']
export const WORKER_TIMEOUT_MS = 15_000

export function parseWorkerCommand(message, knownTaskIds = []) {
  if (!message || typeof message !== 'object') return { ok: false, code: 'malformed-message' }
  if (!WORKER_COMMANDS.includes(message.command)) return { ok: false, code: 'unsupported-command' }
  const allowed = new Set(['command', 'taskId', 'idempotencyKey', 'timeoutMs'])
  const extra = Object.keys(message).filter(key => !allowed.has(key))
  if (extra.length > 0) return { ok: false, code: 'schema-extra-field', fields: extra }
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(String(message.idempotencyKey ?? ''))) {
    return { ok: false, code: 'missing-idempotency-key' }
  }
  if (message.taskId !== undefined && !new Set(knownTaskIds).has(String(message.taskId))) {
    return { ok: false, code: 'unknown-task-id' }
  }
  return {
    ok: true,
    command: message.command,
    taskId: message.taskId === undefined ? null : String(message.taskId),
    idempotencyKey: String(message.idempotencyKey),
    timeoutMs: Math.max(1, Number(message.timeoutMs ?? WORKER_TIMEOUT_MS)),
  }
}

export function createWorkerLedger() {
  const results = new Map()
  return {
    get(key) { return results.get(String(key)) ?? null },
    remember(key, result) { results.set(String(key), result); return result },
    size() { return results.size },
  }
}

export function normalizeWorkerReply(reply) {
  if (!reply || typeof reply !== 'object') return { state: 'unknown', code: 'no-reply', partial: false }
  if (reply.ok === false) {
    return { state: WORKER_STATES.includes(reply.state) ? reply.state : 'failed', code: String(reply.error ?? 'worker-error'), partial: reply.partial === true }
  }
  return {
    state: WORKER_STATES.includes(reply.state) ? reply.state : 'unknown',
    code: reply.partial === true ? 'partial-success' : null,
    partial: reply.partial === true,
  }
}
