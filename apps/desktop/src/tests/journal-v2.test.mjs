// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.8 journal schema tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { JOURNAL_VERSION, packJournal, unpackJournal, entryChecksum } from '../client-mode/journal-v2.ts'

const ENTRY = {
  pid: 4242,
  startTicks: '2026-12-09T10:00:00.000Z',
  image: 'game.exe',
  phase: 'applied',
  action: 'suspend',
  operationId: 'op-1',
  originalPriority: null,
}

test('packed entries carry stable checksums and version 2', () => {
  const packed = packJournal([ENTRY], '2026-12-09T12:00:00.000Z')
  assert.equal(packed.version, JOURNAL_VERSION)
  assert.equal(packed.updatedAt, '2026-12-09T12:00:00.000Z')
  assert.equal(packed.entries[0].checksum, entryChecksum(ENTRY))
  assert.equal(packed.entries[0].checksum.length, 16)
})

test('a v1 journal is accepted as migrated without checksums', () => {
  const v1 = { version: 1, entries: [ENTRY] }
  const result = unpackJournal(v1)
  assert.equal(result.ok, true)
  assert.equal(result.migrated, true)
  assert.equal(result.entries.length, 1)
  assert.equal(result.dropped, 0)
})

test('a clean v2 journal round-trips', () => {
  const packed = packJournal([ENTRY])
  const result = unpackJournal(packed)
  assert.equal(result.ok, true)
  assert.equal(result.migrated, false)
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].pid, 4242)
})

test('tampered v2 entries are dropped instead of resumed', () => {
  const packed = packJournal([ENTRY, { ...ENTRY, pid: 4343 }])
  packed.entries[0].phase = 'reverted'
  const result = unpackJournal(packed)
  assert.equal(result.ok, true)
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].pid, 4343)
  assert.equal(result.dropped, 1)
})

test('a v2 journal with every entry corrupt is rejected', () => {
  const packed = packJournal([ENTRY])
  packed.entries[0].checksum = 'deadbeefdeadbeef'
  const result = unpackJournal(packed)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'journal-corrupt')
})

test('missing or non-array entries is unreadable', () => {
  assert.equal(unpackJournal(null).ok, false)
  assert.equal(unpackJournal({}).ok, false)
  assert.equal(unpackJournal({ version: 2, entries: 'nope' }).ok, false)
})

test('empty journals are legal and not treated as corruption', () => {
  const result = unpackJournal(packJournal([]))
  assert.equal(result.ok, true)
  assert.equal(result.entries.length, 0)
})
