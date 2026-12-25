/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.6 tamper-evident audit chain for policy decisions. Any edit to a past
// record breaks the chain and is reported.

import { createHash } from 'node:crypto'

function hashRecord(record, previousHash) {
  return createHash('sha256')
    .update(JSON.stringify({ previousHash, ...record }))
    .digest('hex')
    .slice(0, 32)
}

export function verifyAuditEntries(entries) {
  let previous = 'genesis'
  const list = Array.isArray(entries) ? entries : []
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index]
    if (entry.previousHash !== previous) return { ok: false, code: 'chain-broken', index }
    const { hash, previousHash, ...body } = entry
    if (hashRecord(body, previousHash) !== hash) return { ok: false, code: 'record-tampered', index }
    previous = hash
  }
  return { ok: true, length: list.length }
}

export function createAuditChain() {
  const records = []
  return {
    append(record = {}) {
      const previous = records.length === 0 ? 'genesis' : records[records.length - 1].hash
      const body = {
        at: record.at ?? Date.now(),
        action: String(record.action ?? ''),
        decision: String(record.decision ?? ''),
        ruleId: record.ruleId ?? null,
        policyDigest: record.policyDigest ?? null,
      }
      const entry = { ...body, previousHash: previous, hash: hashRecord(body, previous) }
      records.push(entry)
      return { ok: true, entry }
    },
    verify() {
      return verifyAuditEntries(records)
    },
    get length() { return records.length },
    toJSON() { return records.map(entry => ({ ...entry })) },
  }
}
