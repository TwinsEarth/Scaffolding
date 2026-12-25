/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.8 journal schema 2: per-entry checksums plus a strict reader that still
// accepts the v1 files shipped by v1.5.x. Pure functions only; the atomic write
// and WAL ordering live in dsh-mode.ts.
import { createHash } from 'node:crypto'

export const JOURNAL_VERSION = 2

const IDENTITY_FIELDS = ['pid', 'startTicks', 'image', 'phase', 'action', 'operationId', 'originalPriority', 'suspendedAt', 'reason']

export function entryChecksum(entry) {
  const material = IDENTITY_FIELDS.map(field => String(entry?.[field] ?? '')).join('|')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

export function packJournal(entries, now = new Date().toISOString()) {
  const list = Array.isArray(entries) ? entries : []
  return {
    version: JOURNAL_VERSION,
    updatedAt: now,
    entries: list.map(entry => ({ ...entry, checksum: entryChecksum(entry) })),
  }
}

export function isJournalV2(value) {
  return Number(value?.version) === JOURNAL_VERSION && Array.isArray(value?.entries)
}

/**
 * Read a journal of either schema. Corrupt v2 entries are dropped (they cannot
 * be trusted for resume); a v1 file is accepted and reported as migrated.
 */
export function unpackJournal(value) {
  if (!value || !Array.isArray(value.entries)) {
    return { ok: false, code: 'journal-unreadable' }
  }
  const version = Number(value.version) || 1
  const migrated = version < JOURNAL_VERSION
  const entries = []
  let dropped = 0

  for (const raw of value.entries) {
    if (!raw || typeof raw !== 'object') { dropped += 1; continue }
    if (!migrated) {
      if (typeof raw.checksum !== 'string' || raw.checksum.length === 0) { dropped += 1; continue }
      if (raw.checksum !== entryChecksum(raw)) { dropped += 1; continue }
    }
    entries.push(raw)
  }

  if (!migrated && entries.length === 0 && value.entries.length > 0) {
    return { ok: false, code: 'journal-corrupt', dropped }
  }
  return { ok: true, version, entries, migrated, dropped }
}
