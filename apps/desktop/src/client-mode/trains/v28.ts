/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, typescript/no-unnecessary-boolean-literal-compare -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8 train hub — 高级资源编排与受控策略.
// Wires the eight v2.8 modules onto the live control path with real runtime
// inputs: ctx (mode / phase / journalEntries / suspended / osBuild), real
// on-disk policy files under ctx.dataDir, real os/v8/process numbers.
//
// Managed versions:
//   v2.8.0 policy-dsl            — policy document + digest verification
//   v2.8.1 policy-eval           — explicit-deny / allow / default-deny
//   v2.8.2 workload-budget        — class budgets from real memory / cpu / heap
//   v2.8.5 scheduling-quota       — token bucket from real queue depth / resources
//   v2.8.6 audit-chain            — tamper-evident chain persisted under dataDir
//   v2.8.7 rollout                — cohort selection driven by real mode stage
//   v2.8.8 policy-conflicts      — same-action / opposite-effect conflict scan
//   v2.8.9 orchestration-closure — closure aggregated from the other seven verdicts

import fs from 'node:fs'
import os from 'node:os'
import v8 from 'node:v8'
import path from 'node:path'

import type { TrainContext, TrainHub, TrainStatus } from './types.ts'
import { createPolicyDocument, verifyPolicyDigest } from '../policy-dsl.ts'
import { evaluatePolicy } from '../policy-eval.ts'
import { planWorkloadBudget, WORKLOAD_CLASSES } from '../workload-budget.ts'
import { createQuotaBucket } from '../scheduling-quota.ts'
import { createAuditChain, verifyAuditEntries } from '../audit-chain.ts'
import { createRollout, ROLLOUT_STAGES } from '../rollout.ts'
import { detectPolicyConflicts } from '../policy-conflicts.ts'
import {
  createOrchestrationClosure,
  ORCHESTRATION_STEPS,
  ORCHESTRATION_CAPABILITIES,
} from '../orchestration-closure.ts'

export const V28_VERSIONS = [
  'v2.8.0', 'v2.8.1', 'v2.8.2', 'v2.8.5',
  'v2.8.6', 'v2.8.7', 'v2.8.8', 'v2.8.9',
] as const

const POLICY_FILE_NAME = 'v28-policy.json'
const AUDIT_CHAIN_FILE_NAME = 'v28-audit-chain.json'
const MODE_EVIDENCE_FILE_NAME = 'v28-mode.json'
const CLOSURE_EVIDENCE_FILE_NAME = 'v28-closure.json'

// Real mode → rollout stage index (ROLLOUT_STAGES = [0, 5, 25, 100]).
const MODE_STAGE_INDEX: Record<string, number> = {
  standard: 0,
  performance: 1,
  hibernate: 2,
  'deep-freeze': 3,
}

function safeReadJson(file: string): { ok: boolean; data?: unknown; code?: string; detail?: string } {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as { code?: string })?.code === 'ENOENT' ? 'policy-file-missing' : 'policy-file-unreadable'
    return { ok: false, code, detail: String((error as { message?: unknown })?.message ?? error).slice(0, 120) }
  }
  try {
    return { ok: true, data: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, code: 'policy-json-invalid', detail: String((error as { message?: unknown })?.message ?? error).slice(0, 120) }
  }
}

/** v2.8.0 — build the policy document from the real on-disk file in dataDir. */
function loadPolicyDocument(ctx: TrainContext) {
  const file = path.join(ctx.dataDir, POLICY_FILE_NAME)
  const read = safeReadJson(file)
  if (!read.ok) return { ok: false, code: read.code, file, detail: read.detail }

  const doc = createPolicyDocument(read.data as Record<string, unknown>)
  if (!doc.ok) return { ok: false, code: doc.code, id: doc.id, file }
  if (!verifyPolicyDigest(doc.policy)) return { ok: false, code: 'digest-mismatch', file }

  return {
    ok: true,
    policy: doc.policy,
    file,
    version: doc.policy.version,
    ruleCount: doc.policy.rules.length,
    digest: doc.policy.digest,
  }
}

/** v2.8.1 — live request snapshot built from the real ctx signals. */
function buildEvalRequest(ctx: TrainContext) {
  const atMinutes = Math.floor((ctx.now % 86_400_000) / 60_000)
  // Action follows the real suspension state: anything suspended → freeze
  // action, otherwise throttle. Derived from ctx, not a fixed sample.
  const action = ctx.suspended > 0 ? 'freeze' : 'throttle'
  return {
    action,
    mode: ctx.mode,
    phase: ctx.phase,
    journalEntries: ctx.journalEntries,
    suspended: ctx.suspended,
    osBuild: ctx.osBuild,
    atMinutes,
  }
}

/** v2.8.2 — budget allocations derived from real memory / cpu / heap figures. */
function planRealBudget() {
  const totalMemMB = os.totalmem() / (1024 * 1024)
  const freeMemMB = os.freemem() / (1024 * 1024)
  const cpuCount = os.cpus().length
  const heapUsedMB = v8.getHeapStatistics().used_heap_size / (1024 * 1024)
  const memoryPressure = totalMemMB > 0 ? (totalMemMB - freeMemMB) / totalMemMB : 0

  const backgroundRatio = Number(
    Math.min(WORKLOAD_CLASSES.background.maxRatio, totalMemMB > 0 ? heapUsedMB / totalMemMB : 0).toFixed(3),
  )
  const maintenanceRatio = Number(
    Math.min(WORKLOAD_CLASSES.maintenance.maxRatio, memoryPressure * WORKLOAD_CLASSES.maintenance.maxRatio).toFixed(3),
  )

  const budget = planWorkloadBudget({
    totalRatio: 0.8,
    allocations: [
      { class: 'interactive', ratio: WORKLOAD_CLASSES.interactive.reserveRatio },
      { class: 'background', ratio: backgroundRatio },
      { class: 'maintenance', ratio: maintenanceRatio },
    ],
  })

  return {
    budget,
    resources: {
      totalMemMB: Number(totalMemMB.toFixed(1)),
      freeMemMB: Number(freeMemMB.toFixed(1)),
      cpuCount,
      heapUsedMB: Number(heapUsedMB.toFixed(2)),
      memoryPressure: Number(memoryPressure.toFixed(3)),
    },
  }
}

/** v2.8.5 — quota bucket fed by real journal queue depth and active resources. */
function planRealQuota(ctx: TrainContext) {
  const activeResources = process.getActiveResourcesInfo().length
  const queueDepth = ctx.journalEntries
  const capacity = Math.max(10, queueDepth + activeResources)
  const bucket = createQuotaBucket({ capacity, refillPerSecond: 1, now: () => ctx.now })
  const grant = bucket.tryTake(1)
  return {
    quota: { ...grant, capacity, available: bucket.available(), starved: bucket.starvedCount },
    queueDepth,
    activeResources,
  }
}

/**
 * v2.8.6 — replay the persisted chain from disk, verify prior hashes, append
 * the latest decision record, and write the chain back under ctx.dataDir.
 */
function runAuditChain(ctx: TrainContext, request: ReturnType<typeof buildEvalRequest>, evalResult: { allowed: boolean; ruleId: string | null }, policyDigest: string | null) {
  const chainFile = path.join(ctx.dataDir, AUDIT_CHAIN_FILE_NAME)
  const read = safeReadJson(chainFile)
  const prior: unknown[] = read.ok && Array.isArray(read.data) ? read.data : []

  const priorCheck = verifyAuditEntries(prior)
  if (!priorCheck.ok) {
    return { ok: false, code: priorCheck.code, index: priorCheck.index, file: chainFile, length: prior.length }
  }

  const chain = createAuditChain()
  for (const entry of prior) {
    const record = entry as { at?: number; action?: string; decision?: string; ruleId?: string | null; policyDigest?: string | null }
    const replayed = chain.append({
      at: record.at,
      action: record.action,
      decision: record.decision,
      ruleId: record.ruleId,
      policyDigest: record.policyDigest,
    })
    if (!replayed.ok) return { ok: false, code: 'replay-failed', file: chainFile }
  }

  chain.append({
    at: ctx.now,
    action: request.action,
    decision: evalResult.allowed ? 'allow' : 'deny',
    ruleId: evalResult.ruleId,
    policyDigest,
  })

  const entries = chain.toJSON()
  fs.writeFileSync(chainFile, JSON.stringify(entries, null, 2))
  const verified = chain.verify()
  return {
    ok: verified.ok,
    code: verified.ok ? undefined : verified.code,
    file: chainFile,
    length: entries.length,
    verified: verified.ok,
  }
}

/** v2.8.7 — rollout stage follows the real mode; degraded phase trips kill switch. */
function runRealRollout(ctx: TrainContext) {
  const rollout = createRollout({ stages: [...ROLLOUT_STAGES] })
  if (!rollout.ok) return { ok: false, code: rollout.code }

  const targetIndex = MODE_STAGE_INDEX[ctx.mode] ?? 0
  for (let i = 0; i < targetIndex; i += 1) {
    const advanced = rollout.advance()
    if (!advanced.ok) return { ok: false, code: advanced.code }
  }

  const machineKey = ctx.helperPath || ctx.dataDir
  if (ctx.phase === 'degraded') rollout.kill('degraded-phase')

  return {
    ok: true,
    stage: rollout.stage,
    killed: rollout.killed,
    inCohort: rollout.inCohort(machineKey),
    describe: rollout.describe(),
    mode: ctx.mode,
  }
}

export function createV28Hub(): TrainHub {
  return {
    train: 'v2.8',
    versions: V28_VERSIONS,

    status(ctx: TrainContext): TrainStatus {
      // v2.8.0 policy document from the real disk file.
      const policyDoc = loadPolicyDocument(ctx)

      // v2.8.1 evaluate the live request against that document.
      const request = buildEvalRequest(ctx)
      const evalResult = policyDoc.ok
        ? evaluatePolicy(policyDoc.policy, request)
        : { ok: false, code: 'policy-unavailable', allowed: false, reason: null, ruleId: null }

      // v2.8.2 real workload budget.
      const { budget, resources } = planRealBudget()

      // v2.8.5 real scheduling quota.
      const { quota, queueDepth, activeResources } = planRealQuota(ctx)

      // v2.8.6 persistent audit chain.
      const audit = runAuditChain(
        ctx,
        request,
        evalResult,
        policyDoc.ok ? policyDoc.digest : null,
      )

      // v2.8.7 real-mode rollout.
      const rollout = runRealRollout(ctx)

      // v2.8.8 conflict scan over the real document.
      const conflicts = policyDoc.ok
        ? detectPolicyConflicts(policyDoc.policy)
        : { ok: false, code: 'policy-unavailable', conflicts: [] }

      // v2.8.9 closure aggregated from the seven real verdicts above.
      const closure = createOrchestrationClosure([ctx.platform])
      const stepStatus: Record<string, boolean> = {
        策略版本: policyDoc.ok,
        优先级: evalResult.ok === true && evalResult.allowed === true,
        预算: budget.ok,
        配额: quota.ok,
        审计: audit.ok,
        灰度: rollout.ok,
      }
      for (const step of ORCHESTRATION_STEPS) {
        closure.record(ctx.platform, step, stepStatus[step] ? 'pass' : 'fail')
      }
      const closureResult = closure.closure()
      const closed = closureResult.closed && conflicts.ok === true

      return {
        ok: policyDoc.ok && evalResult.ok !== false && budget.ok && quota.ok && audit.ok && rollout.ok && conflicts.ok === true,
        train: 'v2.8',
        versions: V28_VERSIONS,
        policyDsl: {
          ok: policyDoc.ok,
          code: policyDoc.code,
          file: policyDoc.file,
          version: policyDoc.version,
          ruleCount: policyDoc.ruleCount,
          digest: policyDoc.digest,
        },
        policyEval: {
          ok: evalResult.ok,
          code: evalResult.code,
          allowed: evalResult.allowed,
          reason: evalResult.reason,
          ruleId: evalResult.ruleId,
          request,
        },
        workloadBudget: { ok: budget.ok, code: budget.code, used: budget.used, totalRatio: budget.totalRatio, headroom: budget.headroom, allocations: budget.allocations, resources },
        schedulingQuota: { ok: quota.ok, code: quota.code, taken: quota.taken, remaining: quota.remaining, capacity: quota.capacity, available: quota.available, starved: quota.starved, queueDepth, activeResources },
        auditChain: audit,
        rollout,
        policyConflicts: { ok: conflicts.ok, code: conflicts.code, conflicts: conflicts.conflicts, count: conflicts.conflicts.length },
        orchestrationClosure: {
          closed,
          gaps: closureResult.gaps,
          unsupported: closure.describeUnsupported(),
          capabilities: ORCHESTRATION_CAPABILITIES,
        },
      }
    },

    onInitialize(ctx: TrainContext): void {
      fs.mkdirSync(ctx.dataDir, { recursive: true })
    },

    onModeChange(mode: string, ctx: TrainContext): void {
      fs.mkdirSync(ctx.dataDir, { recursive: true })
      const evidence = path.join(ctx.dataDir, MODE_EVIDENCE_FILE_NAME)
      fs.writeFileSync(evidence, JSON.stringify({ mode, phase: ctx.phase, at: ctx.now }, null, 2))
    },

    onDispose(ctx: TrainContext): void {
      const hub = createV28Hub()
      const status = hub.status(ctx)
      const evidence = path.join(ctx.dataDir, CLOSURE_EVIDENCE_FILE_NAME)
      fs.writeFileSync(evidence, JSON.stringify({ train: 'v2.8', closed: status.orchestrationClosure.closed, gaps: status.orchestrationClosure.gaps, at: ctx.now }, null, 2))
    },
  }
}
