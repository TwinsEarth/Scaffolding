// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8 train hub wiring tests. Run with (cwd = worktrees/Weng):
//   node --test --experimental-strip-types ci/tests/trains-v28.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV28Hub, V28_VERSIONS, V28_AUDIT_CHAIN_MAX_ENTRIES } from '../client-mode/trains/v28.ts'
import { planWorkloadBudget } from '../client-mode/workload-budget.ts'
import { createQuotaBucket } from '../client-mode/scheduling-quota.ts'
import { createRollout } from '../client-mode/rollout.ts'
import { createOrchestrationClosure } from '../client-mode/orchestration-closure.ts'

// Evidence / temp files land under the worktree tmp root (project rule:
// tmp\YYYY-MM-DD\HHmmss), never outside ctx.dataDir.
const stamp = new Date()
const pad = (n) => String(n).padStart(2, '0')
const dateDir = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}`
const timeDir = `${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
const tmpRoot = path.join(process.cwd(), 'tmp', dateDir, timeDir)
fs.mkdirSync(tmpRoot, { recursive: true })

function makeCtx(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'v28-'))
  const base = {
    dataDir,
    platform: process.platform,
    role: 'mother',
    mode: 'standard',
    phase: 'idle',
    helperPath: '',
    osBuild: 19000,
    journalEntries: 0,
    suspended: 0,
    now: Date.now(),
    modeConfigPath: path.join(dataDir, 'dsh-mode.json'),
  }
  return { ...base, ...overrides, dataDir }
}

function writePolicy(ctx, policy) {
  fs.writeFileSync(path.join(ctx.dataDir, 'v28-policy.json'), JSON.stringify(policy))
}

// Two rules that do not conflict: throttle allowed for standard, freeze denied
// for hibernate (different actions / non-overlapping match).
const nonConflictingPolicy = {
  version: '2.8.0',
  rules: [
    { id: 'allow-throttle', action: 'throttle', effect: 'allow', match: { mode: 'standard' } },
    { id: 'deny-freeze', action: 'freeze', effect: 'deny', match: { mode: 'hibernate' } },
  ],
}

// Same action, opposite effect, overlapping match → real conflict.
const conflictingPolicy = {
  version: '2.8.0',
  rules: [
    { id: 'allow-throttle', action: 'throttle', effect: 'allow', match: { mode: 'standard' } },
    { id: 'deny-throttle', action: 'throttle', effect: 'deny', match: { mode: 'standard' } },
  ],
}

test('v2.8 hub exposes exactly the eight managed versions', () => {
  assert.deepEqual([...V28_VERSIONS], [
    'v2.8.0', 'v2.8.1', 'v2.8.2', 'v2.8.5',
    'v2.8.6', 'v2.8.7', 'v2.8.8', 'v2.8.9',
  ])
  const hub = createV28Hub()
  assert.equal(hub.train, 'v2.8')
  assert.deepEqual([...hub.versions], [...V28_VERSIONS])
})

test('v2.8.0 policy-dsl: builds a signed document from the real on-disk file', () => {
  const ctx = makeCtx()
  writePolicy(ctx, nonConflictingPolicy)
  const status = createV28Hub().status(ctx)

  assert.equal(status.policyDsl.ok, true)
  assert.equal(status.policyDsl.version, '2.8.0')
  assert.equal(status.policyDsl.ruleCount, 2)
  assert.match(status.policyDsl.digest, /^[0-9a-f]{16}$/)
  // The digest is recomputed from the real file, not a written constant.
  assert.ok(fs.existsSync(status.policyDsl.file))
})

test('v2.8.0 policy-dsl: invalid rule id / unsupported action is rejected (反例)', () => {
  const ctx = makeCtx()
  writePolicy(ctx, {
    version: '2.8.0',
    rules: [{ id: 'Bad ID!', action: 'nuke', effect: 'allow', match: {} }],
  })
  const status = createV28Hub().status(ctx)

  assert.equal(status.policyDsl.ok, false)
  assert.ok(['invalid-rule-id', 'unsupported-action'].includes(status.policyDsl.code))
})

test('v2.8.1 policy-eval: explicit allow on the live standard/unsuspended request', () => {
  const ctx = makeCtx({ mode: 'standard', suspended: 0, journalEntries: 0 })
  writePolicy(ctx, nonConflictingPolicy)
  const status = createV28Hub().status(ctx)

  assert.equal(status.policyEval.ok, true)
  assert.equal(status.policyEval.allowed, true)
  assert.equal(status.policyEval.reason, 'explicit-allow')
  assert.equal(status.policyEval.ruleId, 'allow-throttle')
  assert.equal(status.policyEval.request.mode, 'standard')
})

test('v2.8.1 policy-eval: hibernate + suspended flips to explicit-deny (改输入→输出变)', () => {
  const happy = makeCtx({ mode: 'standard', suspended: 0, journalEntries: 0 })
  writePolicy(happy, nonConflictingPolicy)
  const sad = makeCtx({ mode: 'hibernate', suspended: 1, journalEntries: 5 })
  writePolicy(sad, nonConflictingPolicy)

  const happyStatus = createV28Hub().status(happy)
  const sadStatus = createV28Hub().status(sad)

  assert.equal(sadStatus.policyEval.ok, true)
  assert.equal(sadStatus.policyEval.allowed, false)
  assert.equal(sadStatus.policyEval.reason, 'explicit-deny')
  assert.equal(sadStatus.policyEval.ruleId, 'deny-freeze')
  assert.equal(sadStatus.policyEval.request.journalEntries, 5)
  // The verdict really moves with the real input.
  assert.notEqual(happyStatus.policyEval.allowed, sadStatus.policyEval.allowed)
})

test('v2.8.1 policy-eval: missing policy file fails closed (反例)', () => {
  const ctx = makeCtx() // no v28-policy.json on disk
  const status = createV28Hub().status(ctx)
  assert.equal(status.policyEval.ok, false)
  assert.equal(status.policyEval.code, 'policy-unavailable')
})

test('v2.8.2 workload-budget: allocations derived from real os/v8 numbers', () => {
  const status = createV28Hub().status(makeCtx())

  // 断言必须与机器当时的内存压力无关：只验"取自真实 os/v8"与模块自洽性，
  // 不拿实时 freemem/heap 做硬结论（否则负载高时会假红，见 EB-115）。
  assert.equal(status.workloadBudget.resources.cpuCount, os.cpus().length)
  assert.ok(status.workloadBudget.resources.totalMemMB > 0)
  assert.ok(status.workloadBudget.resources.heapUsedMB > 0)
  assert.ok(status.workloadBudget.resources.heapUsedMB <= status.workloadBudget.resources.totalMemMB * 1.05)
  const interactive = status.workloadBudget.allocations.find((a) => a.class === 'interactive')
  assert.equal(interactive.ratio, 0.5)
  const sum = Number(status.workloadBudget.allocations.reduce((acc, a) => acc + a.ratio, 0).toFixed(3))
  if (status.workloadBudget.ok) {
    assert.equal(status.workloadBudget.used, sum)
    assert.ok(status.workloadBudget.used <= status.workloadBudget.totalRatio)
    assert.equal(
      status.workloadBudget.headroom,
      Number((status.workloadBudget.totalRatio - status.workloadBudget.used).toFixed(3)),
    )
  } else {
    // 真实负载把预算撑爆时必须失败关闭，而不是悄悄报 ok
    assert.ok(['oversubscribed', 'interactive-reserve-breach', 'invalid-budget'].includes(status.workloadBudget.code))
  }
})

test('v2.8.2 workload-budget: unknown class is rejected by the module (反例)', () => {
  const rejected = planWorkloadBudget({
    totalRatio: 0.8,
    allocations: [{ class: 'ghost-class', ratio: 0.1 }],
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'unknown-workload-class')
})

test('v2.8.5 scheduling-quota: bucket fed by real journal queue depth', () => {
  const empty = makeCtx({ journalEntries: 0 })
  const busy = makeCtx({ journalEntries: 7 })
  const emptyStatus = createV28Hub().status(empty).schedulingQuota
  const busyStatus = createV28Hub().status(busy).schedulingQuota

  assert.equal(emptyStatus.ok, true)
  assert.equal(emptyStatus.taken, 1)
  assert.equal(emptyStatus.queueDepth, 0)
  assert.equal(busyStatus.queueDepth, 7)
  assert.notEqual(emptyStatus.queueDepth, busyStatus.queueDepth)
  assert.ok(busyStatus.available <= busyStatus.capacity)
  assert.ok(busyStatus.activeResources >= 0)
})

test('v2.8.5 scheduling-quota: burst over capacity is rejected (反例)', () => {
  const bucket = createQuotaBucket({ capacity: 5, refillPerSecond: 1, now: () => 0 })
  const rejected = bucket.tryTake(99)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'burst-exceeds-cap')
})

test('v2.8.6 audit-chain: status() is read-only — repeated polls neither create nor grow the chain file', () => {
  const ctx = makeCtx()
  writePolicy(ctx, nonConflictingPolicy)
  const hub = createV28Hub()
  const first = hub.status(ctx)
  const second = hub.status(ctx)

  assert.equal(first.auditChain.ok, true)
  assert.equal(first.auditChain.length, 0)
  assert.equal(first.auditChain.verified, true)
  assert.equal(second.auditChain.ok, true)
  assert.equal(second.auditChain.length, 0)
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'v28-audit-chain.json')), false)
})

test('v2.8.6 audit-chain: a committed mode change appends one verified record; later status polls never append', () => {
  const ctx = makeCtx({ mode: 'standard', suspended: 0 })
  writePolicy(ctx, nonConflictingPolicy)
  const hub = createV28Hub()
  hub.onModeChange('standard', ctx)

  const afterChange = hub.status(ctx)
  assert.equal(afterChange.auditChain.ok, true)
  assert.equal(afterChange.auditChain.length, 1)
  assert.equal(afterChange.auditChain.verified, true)
  const entries = JSON.parse(fs.readFileSync(afterChange.auditChain.file, 'utf8'))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].previousHash, 'genesis')
  assert.equal(entries[0].action, 'throttle')
  assert.equal(entries[0].decision, 'allow')
  assert.equal(entries[0].ruleId, 'allow-throttle')

  // Polling status() repeatedly is read-only: the chain stays at one record.
  hub.status(ctx)
  hub.status(ctx)
  assert.equal(JSON.parse(fs.readFileSync(afterChange.auditChain.file, 'utf8')).length, 1)

  // A second real decision links to the first record's hash.
  hub.onModeChange('performance', { ...ctx, mode: 'performance' })
  const third = hub.status({ ...ctx, mode: 'performance' })
  assert.equal(third.auditChain.length, 2)
  const chained = JSON.parse(fs.readFileSync(third.auditChain.file, 'utf8'))
  assert.equal(chained[1].previousHash, chained[0].hash)
  assert.equal(chained[1].decision, 'deny')
  assert.equal(chained[1].ruleId, null)
})

test('v2.8.6 audit-chain: tampered past record breaks the chain and blocks further appends (反例)', () => {
  const ctx = makeCtx()
  writePolicy(ctx, nonConflictingPolicy)
  const hub = createV28Hub()
  hub.onModeChange('standard', ctx)

  const chainFile = path.join(ctx.dataDir, 'v28-audit-chain.json')
  const entries = JSON.parse(fs.readFileSync(chainFile, 'utf8'))
  entries[0].decision = 'deny' // flip a past body without recomputing the hash
  fs.writeFileSync(chainFile, JSON.stringify(entries))

  const status = hub.status(ctx)
  assert.equal(status.auditChain.ok, false)
  assert.ok(['chain-broken', 'record-tampered'].includes(status.auditChain.code))

  // A real decision against a broken chain is refused; the tampered file stays as-is.
  hub.onModeChange('performance', { ...ctx, mode: 'performance' })
  assert.equal(JSON.parse(fs.readFileSync(chainFile, 'utf8')).length, 1)
})

test('v2.8.6 audit-chain: chain length is bounded; dropped records roll into a head anchor', () => {
  const ctx = makeCtx()
  writePolicy(ctx, nonConflictingPolicy)
  const hub = createV28Hub()
  const overflow = 5
  for (let i = 0; i < V28_AUDIT_CHAIN_MAX_ENTRIES + overflow; i += 1) {
    hub.onModeChange('standard', { ...ctx, now: ctx.now + i })
  }
  const status = hub.status(ctx)
  assert.equal(status.auditChain.ok, true)
  assert.equal(status.auditChain.length, V28_AUDIT_CHAIN_MAX_ENTRIES)
  assert.equal(status.auditChain.dropped, overflow)
  const entries = JSON.parse(fs.readFileSync(status.auditChain.file, 'utf8'))
  assert.equal(entries.length, V28_AUDIT_CHAIN_MAX_ENTRIES)
  const anchor = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'v28-audit-chain-anchor.json'), 'utf8'))
  assert.equal(anchor.dropped, overflow)
  assert.equal(entries[0].previousHash, anchor.hash)
  assert.notEqual(entries[0].previousHash, 'genesis')

  // Removing the anchor breaks the surviving head and is reported, not silently trusted.
  fs.unlinkSync(path.join(ctx.dataDir, 'v28-audit-chain-anchor.json'))
  const anchorless = hub.status(ctx)
  assert.equal(anchorless.auditChain.ok, false)
  assert.equal(anchorless.auditChain.code, 'chain-broken')
})

test('v2.8.7 rollout: stage follows the real mode; cohort is recomputed per machine', () => {
  const standard = makeCtx({ mode: 'standard' })
  const performance = makeCtx({ mode: 'performance' })
  const standardStatus = createV28Hub().status(standard).rollout
  const performanceStatus = createV28Hub().status(performance).rollout

  assert.equal(standardStatus.stage, 0)
  assert.equal(standardStatus.inCohort, false)
  assert.equal(performanceStatus.stage, 5)
  assert.notEqual(standardStatus.stage, performanceStatus.stage)
})

test('v2.8.7 rollout: degraded phase trips the kill switch (反例)', () => {
  const ctx = makeCtx({ mode: 'performance', phase: 'degraded' })
  const rollout = createV28Hub().status(ctx).rollout
  assert.equal(rollout.killed, true)
  assert.equal(rollout.inCohort, false)
})

test('v2.8.7 rollout: invalid stage range rejected by the module (反例)', () => {
  const rejected = createRollout({ stages: [150] })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'invalid-stage')
})

test('v2.8.8 policy-conflicts: same action / opposite effect / overlap is reported', () => {
  const ctx = makeCtx()
  writePolicy(ctx, conflictingPolicy)
  const status = createV28Hub().status(ctx)

  assert.equal(status.policyConflicts.ok, false)
  assert.equal(status.policyConflicts.count, 1)
  assert.deepEqual(status.policyConflicts.conflicts[0].effects, ['allow', 'deny'])
})

test('v2.8.8 policy-conflicts: disjoint rules report no conflict (反例对照)', () => {
  const ctx = makeCtx()
  writePolicy(ctx, nonConflictingPolicy)
  const status = createV28Hub().status(ctx)
  assert.equal(status.policyConflicts.ok, true)
  assert.equal(status.policyConflicts.count, 0)
})

test('v2.8.9 orchestration-closure: closed when all seven real verdicts pass', () => {
  const ctx = makeCtx({ mode: 'standard', suspended: 0 })
  writePolicy(ctx, nonConflictingPolicy)
  const status = createV28Hub().status(ctx)

  assert.equal(status.orchestrationClosure.closed, true)
  assert.deepEqual(status.orchestrationClosure.gaps, [])
  assert.match(status.orchestrationClosure.unsupported, /preemption/)
  assert.match(status.orchestrationClosure.unsupported, /cgroups/)
})

test('v2.8.9 orchestration-closure: a failed verdict opens the closure (改输入→输出变)', () => {
  const broken = makeCtx({ mode: 'hibernate', suspended: 1 })
  writePolicy(broken, nonConflictingPolicy)
  const status = createV28Hub().status(broken)

  assert.equal(status.policyEval.allowed, false)
  assert.equal(status.orchestrationClosure.closed, false)
  assert.ok(status.orchestrationClosure.gaps.length >= 1)
})

test('v2.8.9 orchestration-closure: unknown cell record is rejected (反例)', () => {
  const closure = createOrchestrationClosure([process.platform])
  const rejected = closure.record(process.platform, '不存在的步骤', 'pass')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'unknown-cell')
})

test('lifecycle hooks: initialize creates dir, modeChange and dispose persist evidence under dataDir', () => {
  const ctx = makeCtx()
  const hub = createV28Hub()

  hub.onInitialize(ctx)
  assert.ok(fs.existsSync(ctx.dataDir))

  hub.onModeChange('performance', ctx)
  const modeEvidence = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'v28-mode.json'), 'utf8'))
  assert.equal(modeEvidence.mode, 'performance')
  assert.equal(modeEvidence.phase, ctx.phase)

  hub.onDispose(ctx)
  const closureEvidence = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'v28-closure.json'), 'utf8'))
  assert.equal(closureEvidence.train, 'v2.8')
  assert.ok(Array.isArray(closureEvidence.gaps))
})
