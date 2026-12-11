// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.0–v2.8.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPolicyDocument, verifyPolicyDigest } from '../client-mode/policy-dsl.ts'
import { evaluatePolicy } from '../client-mode/policy-eval.ts'
import { planWorkloadBudget } from '../client-mode/workload-budget.ts'
import { planPriorityStep } from '../client-mode/priority-ladder.ts'
import { planWorkerAffinity } from '../client-mode/worker-affinity.ts'
import { createQuotaBucket } from '../client-mode/scheduling-quota.ts'
import { createAuditChain, verifyAuditEntries } from '../client-mode/audit-chain.ts'
import { createRollout } from '../client-mode/rollout.ts'
import { detectPolicyConflicts } from '../client-mode/policy-conflicts.ts'
import { createOrchestrationClosure } from '../client-mode/orchestration-closure.ts'

function policy(rules) {
  const created = createPolicyDocument({ version: '2.8.0', rules })
  assert.equal(created.ok, true, created.code)
  return created.policy
}

test('policy documents reject unknown actions, duplicate ids and bad versions', () => {
  assert.equal(createPolicyDocument({ version: '2.8.0', rules: [{ id: 'ok-1', action: 'rm-rf', effect: 'allow' }] }).code, 'unsupported-action')
  assert.equal(createPolicyDocument({ version: '2.8.0', rules: [{ id: 'ok-1', action: 'freeze', effect: 'allow' }, { id: 'ok-1', action: 'freeze', effect: 'deny' }] }).code, 'duplicate-rule-id')
  assert.equal(createPolicyDocument({ version: 'v2', rules: [] }).code, 'invalid-policy-version')
  const document = policy([{ id: 'allow-freeze', action: 'freeze', effect: 'allow', match: { app: 'game' } }])
  assert.equal(verifyPolicyDigest(document), true)
  document.rules[0].effect = 'deny'
  assert.equal(verifyPolicyDigest(document), false)
})

test('explicit deny wins and unknown requests default to deny', () => {
  const document = policy([
    { id: 'allow-game', action: 'freeze', effect: 'allow', match: { app: 'game' } },
    { id: 'deny-night', action: 'freeze', effect: 'deny', match: { app: 'game' }, window: [0, 480] },
  ])
  assert.equal(evaluatePolicy(document, { action: 'freeze', app: 'game', atMinutes: 600 }).allowed, true)
  const night = evaluatePolicy(document, { action: 'freeze', app: 'game', atMinutes: 120 })
  assert.equal(night.allowed, false)
  assert.equal(night.reason, 'explicit-deny')
  assert.equal(evaluatePolicy(document, { action: 'throttle', app: 'game' }).reason, 'default-deny')
})

test('workload budgets refuse oversubscription and protect interactive reserve', () => {
  assert.equal(planWorkloadBudget({ totalRatio: 0.8, allocations: [{ class: 'unknown', ratio: 0.1 }] }).code, 'unknown-workload-class')
  assert.equal(planWorkloadBudget({ totalRatio: 0.6, allocations: [{ class: 'interactive', ratio: 0.5 }, { class: 'background', ratio: 0.2 }] }).code, 'oversubscribed')
  assert.equal(planWorkloadBudget({ totalRatio: 0.8, allocations: [{ class: 'interactive', ratio: 0.3 }] }).code, 'interactive-reserve-breach')
  const ok = planWorkloadBudget({ totalRatio: 0.8, allocations: [{ class: 'interactive', ratio: 0.5 }, { class: 'background', ratio: 0.2 }] })
  assert.equal(ok.ok, true)
  assert.equal(ok.headroom, 0.1)
})

test('priority and affinity stay inside declared boundaries', () => {
  assert.equal(planPriorityStep({ from: 'normal', to: 'realtime' }).code, 'unsupported-priority')
  assert.equal(planPriorityStep({ from: 'normal', to: 'above-normal', preempt: true }).code, 'preemption-not-supported')
  assert.equal(planPriorityStep({ from: 'normal', to: 'high' }).direction, 'raise')
  assert.equal(planWorkerAffinity({ owner: 'foreign', allowedCpuIds: [0], requestedCpuIds: [0] }).code, 'foreign-process-refused')
  assert.equal(planWorkerAffinity({ owner: 'self-worker', allowedCpuIds: [0, 1], requestedCpuIds: [2] }).code, 'outside-process-cpu-set')
  assert.equal(planWorkerAffinity({ owner: 'self-worker', allowedCpuIds: [0, 1], requestedCpuIds: [0, 1] }).code, 'would-pin-all-cpus')
  assert.deepEqual(planWorkerAffinity({ owner: 'self-worker', allowedCpuIds: [0, 1, 2], requestedCpuIds: [1, 0] }).cpuIds, [0, 1])
})

test('quota buckets refill and cap bursts', () => {
  let clock = 0
  const bucket = createQuotaBucket({ capacity: 3, refillPerSecond: 1, now: () => clock })
  assert.equal(bucket.tryTake(4).code, 'burst-exceeds-cap')
  assert.equal(bucket.tryTake(3).ok, true)
  assert.equal(bucket.tryTake(1).code, 'quota-exhausted')
  clock = 2000
  assert.equal(bucket.tryTake(2).ok, true)
  assert.equal(bucket.starvedCount, 1)
})

test('the audit chain detects an edited record', () => {
  const chain = createAuditChain()
  chain.append({ action: 'freeze', decision: 'allow', ruleId: 'a' })
  chain.append({ action: 'thaw', decision: 'allow', ruleId: 'b' })
  assert.equal(chain.verify().ok, true)
  const records = chain.toJSON()
  records[0].decision = 'deny'
  const tampered = verifyAuditEntries(records)
  assert.equal(tampered.ok, false)
  assert.equal(tampered.code, 'record-tampered')
  const reordered = chain.toJSON()
  reordered[1].previousHash = 'forged'
  assert.equal(verifyAuditEntries(reordered).code, 'chain-broken')
})

test('rollout is deterministic per machine and the kill switch wins', () => {
  const rollout = createRollout()
  assert.equal(rollout.inCohort('machine-a'), false)
  rollout.advance()
  const first = rollout.inCohort('machine-a')
  assert.equal(first, rollout.inCohort('machine-a'))
  rollout.advance()
  rollout.advance()
  assert.equal(rollout.inCohort('machine-a'), true)
  rollout.kill()
  assert.equal(rollout.inCohort('machine-a'), false)
})

test('conflicting allow and deny rules are reported', () => {
  const conflict = detectPolicyConflicts({ rules: [
    { id: 'a', action: 'freeze', effect: 'allow', match: {} },
    { id: 'b', action: 'freeze', effect: 'deny', match: {} },
  ] })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.conflicts[0].left, 'a')
  const disjoint = detectPolicyConflicts({ rules: [
    { id: 'a', action: 'freeze', effect: 'allow', match: { app: 'game' } },
    { id: 'b', action: 'freeze', effect: 'deny', match: { app: 'other' } },
  ] })
  assert.equal(disjoint.ok, true)
})

test('orchestration closure keeps unsupported features explicit', () => {
  const closure = createOrchestrationClosure(['win32', 'darwin'])
  assert.equal(closure.closure().closed, false)
  for (const platform of ['win32', 'darwin']) {
    for (const step of ['策略版本', '优先级', '预算', '配额', '审计', '灰度']) closure.record(platform, step, 'pass')
  }
  assert.equal(closure.closure().closed, true)
  assert.match(closure.describeUnsupported(), /preemption: unsupported/)
  assert.match(closure.describeUnsupported(), /cgroups: unsupported/)
})
