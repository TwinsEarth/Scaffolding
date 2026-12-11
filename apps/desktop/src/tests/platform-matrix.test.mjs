// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.9 platform matrix tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { matrixCells, evaluateMatrix, renderMatrix } from '../client-mode/platform-matrix.ts'

test('the matrix has 8 cells', () => {
  assert.equal(matrixCells().length, 8)
})

test('a full pass matrix is ok', () => {
  const evidence = matrixCells().map((cell) => ({ ...cell, status: 'pass', evidence: 'real machine' }))
  const result = evaluateMatrix(evidence)
  assert.equal(result.ok, true)
  assert.equal(result.passed, 8)
  assert.equal(result.missing.length, 0)
})

test('missing cells are listed, not assumed', () => {
  const result = evaluateMatrix([{ os: 'win11', topology: 'hybrid', admin: true, status: 'pass', evidence: 'x' }])
  assert.equal(result.ok, false)
  assert.equal(result.missing.length, 7)
  assert.equal(result.passed, 1)
})

test('a failed cell blocks closure', () => {
  const evidence = matrixCells().map((cell) => ({ ...cell, status: 'pass' }))
  evidence[2] = { ...evidence[2], status: 'fail' }
  const result = evaluateMatrix(evidence)
  assert.equal(result.ok, false)
  assert.equal(result.failed.length, 1)
})

test('unknown statuses degrade to not-run', () => {
  const result = evaluateMatrix([{ os: 'win10', topology: 'hybrid', admin: false, status: 'maybe' }])
  assert.equal(result.cells.find((cell) => cell.os === 'win10' && cell.topology === 'hybrid' && cell.admin === false).status, 'not-run')
})

test('the rendered table says NOT_RUN out loud', () => {
  const text = renderMatrix(evaluateMatrix([]))
  assert.match(text, /NOT_RUN/)
  assert.match(text, /缺口：8 格未执行/)
})
