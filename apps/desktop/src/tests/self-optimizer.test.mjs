import test from 'node:test'
import assert from 'node:assert/strict'
import {
  planSelfOptimize,
  verifySelfOptimize,
  assertNoExternalSuspend,
  createSelfOptimizer,
  SELF_OPTIMIZER_VERSION,
} from '../client-mode/self-optimizer.ts'

const identity = { pid: 4242, startTicks: '133000000000000000', image: 'DeepSeek Harness.exe' }

test('performance plan raises only self priority and disables EcoQoS', () => {
  const plan = planSelfOptimize({ mode: 'performance', identity })
  assert.equal(plan.ok, true)
  assert.equal(plan.version, SELF_OPTIMIZER_VERSION)
  assert.equal(plan.action, 'optimize')
  assert.equal(plan.priority, 'above-normal')
  assert.equal(plan.ecoqos, 'disabled')
  assert.equal(plan.externalSuspendCount, 0)
})

test('standard plan requires a recorded original and restores it', () => {
  const missing = planSelfOptimize({ mode: 'standard', identity })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'self-restore-original-unknown')

  const plan = planSelfOptimize({
    mode: 'standard',
    identity,
    original: { priority: 32, ecoqos: { controlMask: 1, stateMask: 0 } },
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.action, 'restore')
  assert.equal(plan.priority, 32)
})

test('hibernate is not a self-optimize mode and never falls through', () => {
  const plan = planSelfOptimize({ mode: 'hibernate', identity })
  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'self-optimize-mode-unsupported')
})

test('identity requires pid, start ticks and image', () => {
  assert.equal(planSelfOptimize({ mode: 'performance', identity: { pid: 0, startTicks: '1', image: 'x' } }).code, 'invalid-pid')
  assert.equal(planSelfOptimize({ mode: 'performance', identity: { pid: 1, startTicks: '', image: 'x' } }).code, 'missing-start-ticks')
  assert.equal(planSelfOptimize({ mode: 'performance', identity: { pid: 1, startTicks: '1', image: '' } }).code, 'missing-image')
})

test('read-back must match priority and EcoQoS', () => {
  const plan = planSelfOptimize({ mode: 'performance', identity })
  assert.equal(verifySelfOptimize(plan, { priority: 'AboveNormal', ecoqos: { state: 'disabled' } }).ok, true)
  assert.equal(verifySelfOptimize(plan, { priority: 'normal', ecoqos: { state: 'disabled' } }).code, 'self-priority-mismatch')
  assert.equal(verifySelfOptimize(plan, { priority: 'above-normal', ecoqos: { state: 'enabled' } }).code, 'self-ecoqos-mismatch')
})

test('a plan can never carry an external suspend count', () => {
  const plan = planSelfOptimize({ mode: 'performance', identity })
  assert.equal(assertNoExternalSuspend(plan).ok, true)
  assert.equal(assertNoExternalSuspend({ ...plan, externalSuspendCount: 1 }).code, 'external-suspend-forbidden')
})

test('executor calls self-optimize and records original values', async () => {
  const calls = []
  let priority = 'normal'
  let ecoqos = { state: 'enabled', controlMask: 1, stateMask: 1 }
  const runHelper = async (command, args) => {
    calls.push([command, ...args])
    if (command === 'inspect') return { createdAt: identity.startTicks, name: identity.image }
    if (command === 'self-optimize') {
      priority = 'above-normal'
      ecoqos = { state: 'disabled', controlMask: 1, stateMask: 0 }
      return { ok: true, originalPriority: 32, originalControlMask: 1, originalStateMask: 1 }
    }
    if (command === 'self-status') return { ok: true, priority, ecoqos, cpuSet: 'unsupported' }
    throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
  }
  const optimizer = createSelfOptimizer({ runHelper, pid: identity.pid })
  const result = await optimizer.apply('performance')
  assert.equal(result.ok, true)
  assert.equal(result.actual.priority, 'above-normal')
  assert.deepEqual(calls[0], ['inspect', String(identity.pid)])
  assert.deepEqual(calls[1], ['self-optimize', String(identity.pid), identity.startTicks, identity.image, 'above-normal'])
  assert.equal(result.original.priority, 32)
  assert.equal(result.original.ecoqos.stateMask, 1)
})

test('executor restores through self-restore and only clears after read-back', async () => {
  const calls = []
  let priority = 'normal'
  let ecoqos = { state: 'enabled', controlMask: 1, stateMask: 1 }
  const runHelper = async (command, args) => {
    calls.push([command, ...args])
    if (command === 'inspect') return { createdAt: identity.startTicks, name: identity.image }
    if (command === 'self-optimize') {
      priority = 'above-normal'
      ecoqos = { state: 'disabled', controlMask: 1, stateMask: 0 }
      return { ok: true, originalPriority: 32, originalControlMask: 1, originalStateMask: 1 }
    }
    if (command === 'self-restore') {
      priority = 'normal'
      ecoqos = { state: 'enabled', controlMask: 1, stateMask: 1 }
      return { ok: true }
    }
    if (command === 'self-status') return { ok: true, priority, ecoqos, cpuSet: 'unsupported' }
    throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error(`unexpected ${command}`)
  }
  const optimizer = createSelfOptimizer({ runHelper, pid: identity.pid })
  await optimizer.apply('performance')
  const restored = await optimizer.apply('standard')
  assert.equal(restored.ok, true)
  assert.equal(restored.action, 'restore')
  assert.equal(optimizer.original, null)
  const restoreCall = calls.find((call) => call[0] === 'self-restore')
  assert.deepEqual(restoreCall, ['self-restore', String(identity.pid), identity.startTicks, identity.image, '32', '1', '1'])
})

test('restore without a prior apply is refused before calling the helper', async () => {
  const calls = []
  const runHelper = async (command) => {
    calls.push(command)
    if (command === 'inspect') return { createdAt: identity.startTicks, name: identity.image }
    throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('should not write')
  }
  const optimizer = createSelfOptimizer({ runHelper, pid: identity.pid })
  const result = await optimizer.apply('standard')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'self-restore-original-unknown')
  assert.equal(calls.includes('self-restore'), false)
})
