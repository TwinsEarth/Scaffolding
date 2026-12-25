/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.3 named-pipe protocol hardening: bounded frames, strict schema, one
// transaction per connection, and an ACL check that fails closed.

export const PROTOCOL_VERSION = '2.3.3'
export const MAX_FRAME_BYTES = 64 * 1024
export const BROKER_OPS = ['beginTransaction', 'commit', 'abort', 'evaluate', 'ping']

const OP_FIELDS = {
  beginTransaction: ['op', 'txId', 'requestId'],
  commit: ['op', 'txId'],
  abort: ['op', 'txId'],
  evaluate: ['op', 'selection', 'action'],
  ping: ['op'],
}

export function parseBrokerFrame(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '')
  if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) return { ok: false, code: 'frame-too-large' }
  let value
  try { value = JSON.parse(text) } catch { return { ok: false, code: 'malformed-frame' } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'malformed-frame' }
  if (!BROKER_OPS.includes(value.op)) return { ok: false, code: 'unknown-op' }

  const allowed = new Set(OP_FIELDS[value.op])
  const extra = Object.keys(value).filter(key => !allowed.has(key))
  if (extra.length > 0) return { ok: false, code: 'schema-extra-field', fields: extra }
  if (value.op !== 'ping' && !/^[A-Za-z0-9_-]{1,128}$/.test(String(value.txId ?? ''))) {
    if (value.op !== 'evaluate') return { ok: false, code: 'schema-invalid' }
  }
  if (value.op === 'evaluate' && (!value.selection || !value.action)) return { ok: false, code: 'schema-invalid' }
  return { ok: true, message: value, bytes: Buffer.byteLength(text, 'utf8') }
}

export function checkPipeAcl(input = {}) {
  const { clientSid, brokerSid, clientSession, brokerSession } = input
  if (!clientSid || !brokerSid) return { ok: false, code: 'acl-unknown-sid' }
  if (String(clientSid) !== String(brokerSid)) return { ok: false, code: 'acl-sid-mismatch' }
  if (Number(clientSession) !== Number(brokerSession)) return { ok: false, code: 'acl-session-mismatch' }
  return { ok: true }
}

export function createConnectionGate() {
  let open = false
  let transaction = null

  return {
    open() {
      if (open) return { ok: false, code: 'single-connection-only' }
      open = true
      return { ok: true }
    },
    close() { open = false; transaction = null },
    begin(txId) {
      if (!open) return { ok: false, code: 'connection-closed' }
      if (transaction !== null) return { ok: false, code: 'transaction-in-progress' }
      transaction = String(txId)
      return { ok: true, txId: transaction }
    },
    end(txId) {
      if (transaction === null) return { ok: false, code: 'no-transaction' }
      if (transaction !== String(txId)) return { ok: false, code: 'transaction-mismatch' }
      transaction = null
      return { ok: true }
    },
    get activeTransaction() { return transaction },
    get isOpen() { return open },
  }
}
