import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLedger, AgentOsError, LOOP_LIMIT_CEILINGS } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { TaskMesh, computeResultDigest, type CreateTaskInput, type TaskResult } from '../src/index.ts'

function makeMesh(nowRef = { now: Date.parse('2026-12-23T12:00:00.000Z') }): TaskMesh {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-mesh-'))
  const audit = new AuditLedger({ directory: join(dir, 'audit') })
  const mesh = new TaskMesh({ dbPath: join(dir, 'mesh.sqlite'), audit, now: () => nowRef.now })
  onTestFinished(() => {
    mesh.close()
  })
  return mesh
}

function taskInput(createdBy = 'payer-1', overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    title: 'Build feature X',
    goal: 'Implement feature X and pass checks',
    scope: 'local',
    acceptanceCriteria: ['unit tests pass'],
    deterministicChecks: ['builtin:result-digest', 'builtin:nonempty-evidence'],
    budget: {
      tokens: 20_000,
      wallClockMs: 120_000,
      maxAttempts: 2,
      reward: { unit: 'credit', amount: 100 },
    },
    createdBy,
    ...overrides,
  }
}

function makeResult(): TaskResult {
  const artifacts = [{ ref: 'artifact://patch/1', kind: 'patch' }]
  const evidence = ['vitest run: 12 passed, 0 failed']
  return { artifacts, evidence, digest: computeResultDigest({ artifacts, evidence }) }
}

function catchCodeSync(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof AgentOsError ? error.code : 'UNKNOWN'
  }
  return undefined
}

describe('TaskMesh, Credits escrow, fencing & verification (Decisions 3, 5)', () => {
  it('Decision 3: rejects non-credit rewards and empty acceptance criteria; enforces escrow lock on publish', () => {
    const mesh = makeMesh()
    expect(catchCodeSync(() => mesh.createTask(taskInput('payer-1', {
      budget: { tokens: 10_000, wallClockMs: 60_000, maxAttempts: 1, reward: { unit: 'usd' as 'credit', amount: 50 } },
    })))).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
    expect(catchCodeSync(() => mesh.createTask(taskInput('payer-1', { acceptanceCriteria: [] })))).toBe('AGENTOS_TASK_VALIDATION_FAILED')

    const poor = mesh.createTask(taskInput('poor-payer'))
    expect(catchCodeSync(() => mesh.publishTask(poor.taskId, 'op-pub-poor'))).toBe('AGENTOS_CREDITS_INSUFFICIENT')
    expect(mesh.getTask(poor.taskId).state).toBe('draft')

    mesh.credits.createAccount('payer-1', 500)
    const task = mesh.createTask(taskInput('payer-1'))
    const published = mesh.publishTask(task.taskId, 'op-pub-1')
    expect(published.state).toBe('open')
    const payerAccount = mesh.credits.getAccount('payer-1')
    expect(payerAccount.currency).toBe('credit')
    expect(payerAccount.locked).toBe(100)
    expect(payerAccount.balance - payerAccount.locked).toBe(400)

    const republished = mesh.publishTask(task.taskId, 'op-pub-1')
    expect(republished.state).toBe('open')
    expect(mesh.credits.getAccount('payer-1').locked).toBe(100)
  })

  it('claim/start/submit enforce fencing tokens and operationId idempotency/conflict', () => {
    const nowRef = { now: Date.parse('2026-12-23T12:00:00.000Z') }
    const mesh = makeMesh(nowRef)
    mesh.credits.createAccount('payer-1', 500)
    const created = mesh.createTask(taskInput('payer-1'))
    mesh.publishTask(created.taskId, 'op-pub')

    const claimed1 = mesh.claim(created.taskId, 'worker-a', 'op-claim-a', 1_000)
    expect(claimed1.state).toBe('leased')
    const tokenA = claimed1.lease?.fencingToken
    expect(typeof tokenA).toBe('number')
    if (tokenA === undefined) throw new AgentOsError('AGENTOS_FENCING_STALE', 'missing lease token')

    const claimedAgain = mesh.claim(created.taskId, 'worker-a', 'op-claim-a', 1_000)
    expect(claimedAgain.lease?.fencingToken).toBe(tokenA)
    expect(catchCodeSync(() => mesh.claim(created.taskId, 'worker-b', 'op-claim-a'))).toBe('AGENTOS_OPERATION_CONFLICT')

    mesh.startTask(created.taskId, 'worker-a', tokenA)
    expect(mesh.getTask(created.taskId).state).toBe('in_progress')

    // Lease expires; worker-b claims -> fencing token increments; worker-a's old token becomes stale.
    nowRef.now += 5_000
    const claimed2 = mesh.claim(created.taskId, 'worker-b', 'op-claim-b', 60_000)
    expect(claimed2.state).toBe('leased')
    const tokenB = claimed2.lease?.fencingToken
    expect(tokenB).toBeDefined()
    expect(tokenB!).toBeGreaterThan(tokenA)
    mesh.startTask(created.taskId, 'worker-b', tokenB!)

    // Previous lease holder no longer owns the lease -> lease invalid; current owner with old token -> fencing stale.
    expect(catchCodeSync(() => mesh.submit(created.taskId, 'worker-a', tokenA, makeResult(), 'op-sub-stale'))).toBe('AGENTOS_LEASE_INVALID')
    expect(catchCodeSync(() => mesh.submit(created.taskId, 'worker-b', tokenA, makeResult(), 'op-sub-old-fence'))).toBe('AGENTOS_FENCING_STALE')

    const submitted = mesh.submit(created.taskId, 'worker-b', tokenB!, makeResult(), 'op-sub-b')
    expect(submitted.state).toBe('submitted')
    const repeatedSubmit = mesh.submit(created.taskId, 'worker-b', tokenB!, makeResult(), 'op-sub-b')
    expect(repeatedSubmit.state).toBe('submitted')

    const alteredArtifacts = [{ ref: 'artifact://patch/2', kind: 'patch' }]
    const alteredEvidence = ['different evidence']
    expect(catchCodeSync(() => mesh.submit(created.taskId, 'worker-b', tokenB!, {
      artifacts: alteredArtifacts,
      evidence: alteredEvidence,
      digest: computeResultDigest({ artifacts: alteredArtifacts, evidence: alteredEvidence }),
    }, 'op-sub-b'))).toBe('AGENTOS_OPERATION_CONFLICT')
  })

  it('verify accepts builtin checks, fails closed on unregistered custom checks, and settles once with credits', async () => {
    const mesh = makeMesh()
    mesh.credits.createAccount('payer-1', 1_000)
    mesh.credits.createAccount('worker-ok', 10)
    mesh.credits.createAccount('worker-fail', 0)

    const t1 = mesh.createTask(taskInput('payer-1'))
    mesh.publishTask(t1.taskId, 'op-p1')
    const c1 = mesh.claim(t1.taskId, 'worker-ok', 'op-c1')
    const fence1 = c1.lease!.fencingToken
    mesh.submit(t1.taskId, 'worker-ok', fence1, makeResult(), 'op-s1')

    const verified1 = await mesh.verify(t1.taskId, undefined, 'op-v1')
    expect(verified1.state).toBe('accepted')

    const workerBefore = mesh.credits.getAccount('worker-ok').balance
    const settled = mesh.settle(t1.taskId, 'op-settle-1')
    expect(settled.task.state).toBe('settled')
    expect(settled.receipt).toBeDefined()
    expect(settled.receipt!.unit).toBe('credit')
    expect(settled.receipt!.amount).toBe(100)
    expect(mesh.credits.getAccount('worker-ok').balance).toBe(workerBefore + 100)
    expect(mesh.credits.getAccount('payer-1').locked).toBe(0)
    expect(mesh.credits.getAccount('payer-1').balance).toBe(900)
    expect(mesh.credits.getAccount('payer-1').balance + mesh.credits.getAccount('worker-ok').balance).toBe(1_010)

    const settledAgain = mesh.settle(t1.taskId, 'op-settle-2')
    expect(settledAgain.receipt!.receiptId).toBe(settled.receipt!.receiptId)
    expect(mesh.credits.getAccount('worker-ok').balance).toBe(workerBefore + 100)

    // Custom check without a registered runner fails closed to rejected; settle refuses.
    const t2 = mesh.createTask(taskInput('payer-1', {
      deterministicChecks: ['custom:unit-test-suite'],
    }))
    mesh.publishTask(t2.taskId, 'op-p2')
    const c2 = mesh.claim(t2.taskId, 'worker-fail', 'op-c2')
    mesh.submit(t2.taskId, 'worker-fail', c2.lease!.fencingToken, makeResult(), 'op-s2')
    const verified2 = await mesh.verify(t2.taskId, undefined, 'op-v2')
    expect(verified2.state).toBe('rejected')
    expect(catchCodeSync(() => mesh.settle(t2.taskId, 'op-settle-fail'))).toBe('AGENTOS_TASK_STATE_INVALID')
    expect(mesh.credits.getAccount('worker-fail').balance).toBe(0)
  })

  it('enforces maxSubtaskDepth = 2 and merge gating on child completion', () => {
    const mesh = makeMesh()
    mesh.credits.createAccount('payer-root', 10_000)
    const root = mesh.createTask(taskInput('payer-root', {
      budget: { tokens: 10_000, wallClockMs: 60_000, maxAttempts: 1 },
    }))

    // Split down to maxSubtaskDepth, then assert splitting beyond it is rejected.
    let currentParentId = root.taskId
    let splitsDone = 0
    while (mesh.getTaskMeta(currentParentId).depth < LOOP_LIMIT_CEILINGS.maxSubtaskDepth) {
      const level = mesh.split(currentParentId, [taskInput('payer-root')], `op-split-level-${String(splitsDone)}`)
      expect(level.length).toBeGreaterThan(0)
      currentParentId = level[0]!.taskId
      splitsDone += 1
      expect(splitsDone).toBeLessThanOrEqual(LOOP_LIMIT_CEILINGS.maxSubtaskDepth)
    }
    expect(splitsDone).toBeGreaterThan(0)
    expect(mesh.getTaskMeta(currentParentId).depth).toBe(LOOP_LIMIT_CEILINGS.maxSubtaskDepth)
    expect(catchCodeSync(() => mesh.split(currentParentId, [taskInput('payer-root')], 'op-split-overflow'))).toBe('AGENTOS_TASK_DEPTH_EXCEEDED')

    const pendingMerge = mesh.merge(root.taskId)
    expect(pendingMerge.merged).toBe(false)
    expect(pendingMerge.pendingTaskIds.length).toBeGreaterThan(0)
  })

  it('rejects dispute votes from low-reputation or conflicted jurors (AGENTOS_VOTE_RULE_REJECTED)', () => {
    const mesh = makeMesh()
    mesh.credits.createAccount('payer-1', 500)
    const t = mesh.createTask(taskInput('payer-1'))
    mesh.publishTask(t.taskId, 'op-d-p')
    const c = mesh.claim(t.taskId, 'worker-1', 'op-d-c')
    mesh.submit(t.taskId, 'worker-1', c.lease!.fencingToken, makeResult(), 'op-d-s')
    mesh.beginVerification(t.taskId)

    const dispute = mesh.openDispute(t.taskId, 'payer-1', 'evidence disputed')
    expect(dispute.taskId).toBe(t.taskId)
    mesh.registerJuror('low-rep-juror', 10)
    expect(catchCodeSync(() => mesh.castVote(t.taskId, 'low-rep-juror', 'payee'))).toBe('AGENTOS_VOTE_RULE_REJECTED')
    mesh.registerJuror('payer-1', 100)
    expect(catchCodeSync(() => mesh.castVote(t.taskId, 'payer-1', 'payer'))).toBe('AGENTOS_VOTE_RULE_REJECTED')
  })
})
