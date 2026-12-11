// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.7 identity and process-tree tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildIdentity,
  sameIdentity,
  resolveSelfTarget,
  isDescendant,
  describeIdentity,
} from '../client-mode/instance-identity.ts'

const SELF = { pid: 100, startTicks: '2026-12-09T08:00:00Z', image: 'C:\\Apps\\DeepSeek Harness.exe' }

test('identity requires pid, start time and image', () => {
  assert.ok(buildIdentity({ ...SELF, platform: 'win32' }))
  assert.equal(buildIdentity({ pid: 100, image: 'x.exe' }), null)
  assert.equal(buildIdentity({ ...SELF, pid: 0 }), null)
  assert.equal(buildIdentity({ ...SELF, image: '  ' }), null)
})

test('image comparison is case and slash insensitive on Windows', () => {
  const a = buildIdentity({ ...SELF, platform: 'win32' })
  const b = buildIdentity({ pid: 100, startTicks: SELF.startTicks, image: 'c:/apps/deepseek harness.exe', platform: 'win32' })
  assert.equal(sameIdentity(a, b, 'win32'), true)
  assert.equal(sameIdentity(a, { ...a, startTicks: 'other' }, 'win32'), false)
  assert.equal(sameIdentity(a, { ...a, pid: 101 }, 'win32'), false)
})

test('a foreign PID is refused, never silently retargeted', () => {
  const result = resolveSelfTarget({ self: SELF, candidatePid: 999, platform: 'win32' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'foreign-process-target')
})

test('a forged environment PID is ignored and reported', () => {
  const result = resolveSelfTarget({ self: SELF, envPid: 999, platform: 'win32' })
  assert.equal(result.ok, true)
  assert.equal(result.target.pid, 100)
  assert.equal(result.ignoredEnv.reason, 'env-spoof-ignored')
})

test('the process tree boundary stops at the ancestor', () => {
  const parents = new Map([[7, 3], [3, 1], [1, 0]])
  assert.equal(isDescendant({ pid: 7, ancestorPid: 1, parentOf: (pid) => parents.get(pid) }).descendant, true)
  assert.equal(isDescendant({ pid: 7, ancestorPid: 99, parentOf: (pid) => parents.get(pid) }).descendant, false)
})

test('cycles and over-deep trees fail closed', () => {
  const loop = new Map([[1, 2], [2, 1]])
  assert.equal(isDescendant({ pid: 1, ancestorPid: 9, parentOf: (pid) => loop.get(pid) }).code, 'parent-cycle')
  let chain = new Map()
  for (let i = 1; i <= 80; i += 1) chain.set(i, i + 1)
  assert.equal(isDescendant({ pid: 1, ancestorPid: 999, parentOf: (pid) => chain.get(pid) }).code, 'parent-depth-exceeded')
})

test('a populated identity describes all three parts', () => {
  const text = describeIdentity(buildIdentity({ ...SELF, platform: 'win32' }))
  assert.match(text, /PID 100/)
  assert.match(text, /2026-12-09T08:00:00Z/)
})
