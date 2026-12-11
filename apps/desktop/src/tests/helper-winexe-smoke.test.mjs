// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.0.5 regression: the Windows helper is compiled as winexe, so it has no
// console. It must still emit one JSON line on a redirected stdout, and the
// self-optimize/self-restore round trip must be observable through self-status.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const helper = resolve(here, '..', 'client-mode', 'native', 'win32', 'weng-mode-helper.exe')
const skip = process.platform !== 'win32' || !existsSync(helper)

function runHelper(args) {
  const result = spawnSync(helper, args, { encoding: 'utf8', timeout: 15000 })
  const text = String(result.stdout ?? '').trim()
  assert.equal(result.status, 0, `helper ${args[0]} failed: ${result.stderr || text}`)
  assert.ok(text, `helper ${args[0]} wrote no stdout`)
  const parsed = JSON.parse(text)
  assert.equal(parsed.ok, true, `helper ${args[0]} returned not ok: ${text}`)
  return parsed
}

test('winexe helper writes JSON on redirected stdout', { skip }, () => {
  const status = runHelper(['self-status', String(process.pid)])
  assert.equal(status.pid, process.pid)
  assert.equal(typeof status.priority, 'string')
  assert.ok(Array.isArray(status.cpuSet))
  assert.ok(status.cpuSet.every((id) => Number.isInteger(id)), `unexpected cpuSet: ${JSON.stringify(status.cpuSet)}`)
})

test('winexe helper self-optimize and self-restore round trip', { skip }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    await new Promise((resolveReady) => setTimeout(resolveReady, 400))
    const inspected = runHelper(['inspect', String(child.pid)])
    const identity = [String(child.pid), inspected.startTicks, inspected.image]
    const optimized = runHelper(['self-optimize', ...identity, 'above-normal'])
    assert.equal(optimized.priority, 'above-normal')
    assert.equal(optimized.ecoqos.state, 'disabled')
    const afterOptimize = runHelper(['self-status', String(child.pid)])
    assert.equal(afterOptimize.priority, 'above-normal')
    assert.equal(afterOptimize.priorityClass, 32768)
    assert.equal(afterOptimize.ecoqos.state, 'disabled')
    const restored = runHelper(['self-restore', ...identity, String(optimized.originalPriority), String(optimized.originalControlMask), String(optimized.originalStateMask)])
    assert.equal(restored.priority, 'normal')
    const afterRestore = runHelper(['self-status', String(child.pid)])
    assert.equal(afterRestore.priority, 'normal')
    assert.equal(afterRestore.priorityClass, 32)
  } finally {
    child.kill('SIGKILL')
  }
})

test('winexe helper reports capabilities and applies/restores a CPU Set', { skip }, async () => {
  const capabilities = runHelper(['capabilities'])
  assert.equal(capabilities.osBuild > 0, true)
  assert.equal(capabilities.capabilities?.cpuSets?.supported, true)
  const ids = (capabilities.cpuTopology ?? []).slice(0, 2).map((cpu) => Number(cpu.id))
  assert.equal(ids.length, 2, 'expected at least two logical CPUs')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    await new Promise((resolveReady) => setTimeout(resolveReady, 400))
    const inspected = runHelper(['inspect', String(child.pid)])
    const identity = [String(child.pid), inspected.startTicks, inspected.image]
    const applied = runHelper(['cpu-set-apply', ...identity, ids.join(',')])
    assert.deepEqual(applied.readback, ids)
    assert.equal(applied.verified, true)
    const afterApply = runHelper(['self-status', String(child.pid)])
    assert.deepEqual(afterApply.cpuSet, ids)
    const restored = runHelper(['cpu-set-restore', ...identity])
    assert.deepEqual(restored.readback, [])
    assert.equal(restored.verified, true)
    const afterRestore = runHelper(['self-status', String(child.pid)])
    assert.deepEqual(afterRestore.cpuSet, [])
  } finally {
    child.kill('SIGKILL')
  }
})
