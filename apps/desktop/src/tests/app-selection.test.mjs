// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.0 selection model tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeSelection,
  selectionKey,
  sameApplication,
  migrateLegacySelection,
  FORBIDDEN_SELECTION_FIELDS,
} from '../client-mode/app-selection.ts'

test('a selection carries image, path hash, publisher and neverFreeze', () => {
  const result = normalizeSelection({ image: 'C:\\Games\\Game.EXE', pathHash: 'abcdef0123456789', publisher: 'Studio', neverFreeze: true })
  assert.equal(result.ok, true)
  assert.equal(result.selection.image, 'game.exe')
  assert.equal(result.selection.publisher, 'Studio')
  assert.equal(result.selection.neverFreeze, true)
})

test('any PID-shaped field is refused outright', () => {
  for (const field of FORBIDDEN_SELECTION_FIELDS) {
    const result = normalizeSelection({ image: 'game.exe', pathHash: 'abcdef0123456789', [field]: 42 })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'pid-field-forbidden')
  }
})

test('missing or malformed path hashes are refused', () => {
  assert.equal(normalizeSelection({ image: 'game.exe' }).code, 'invalid-path-hash')
  assert.equal(normalizeSelection({ image: 'game.exe', pathHash: 'xyz' }).code, 'invalid-path-hash')
  assert.equal(normalizeSelection({ image: '', pathHash: 'abcdef0123456789' }).code, 'invalid-image')
})

test('same name in different paths is a different application', () => {
  const a = normalizeSelection({ image: 'game.exe', pathHash: 'aaaaaaaaaaaaaaaa' }).selection
  const b = normalizeSelection({ image: 'game.exe', pathHash: 'bbbbbbbbbbbbbbbb' }).selection
  assert.equal(sameApplication(a, b), false)
  assert.notEqual(selectionKey(a), selectionKey(b))
})

test('legacy names migrate only when a path hash is resolved', () => {
  const result = migrateLegacySelection(['game.exe', 'chat.exe', 'unknown.exe'], (name) => {
    if (name === 'unknown.exe') return null
    let publisher = null
    if (name === 'game.exe') publisher = 'Studio'
    return { pathHash: 'abcdef0123456789', publisher }
  })
  assert.equal(result.ok, false)
  assert.equal(result.selections.length, 2)
  assert.equal(result.unresolved[0].reason, 'path-hash-unresolved')
})
