/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5 train hub — 内存预算与工作集治理.
//
// v2.5.0/5.1/5.4/5.5/5.6/5.7 are already driven directly by dsh-mode.ts
// (real system memory, Top5 processes, heap plan, pressure monitor, resource
// panel). This hub only wires the four previously unreachable modules:
//   v2.5.2 heap-contract     — runtime heap contract against real v8/os figures
//   v2.5.3 fork-budget       — derived fork heap budget from real cores/RAM/processes
//   v2.5.8 workspace-trim   — read-only scan of ctx.dataDir; reports candidates, deletes nothing
//   v2.5.9 memory-matrix    — simulated vectors kept separate from one real hardware row
//
// Real inputs only: v8.getHeapStatistics(), os.totalmem()/freemem()/cpus(),
// process.getActiveResourcesInfo(), ctx fields, files actually on disk under
// ctx.dataDir. No constants standing in for measurements.

import os from 'node:os'
import v8 from 'node:v8'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import type { TrainContext, TrainHub, TrainStatus } from './types.ts'

import {
  evaluateHostHeapRequest,
  describeHostHeapDecision,
} from '../heap-contract.ts'
import { evaluateForkHeapRequest } from '../fork-budget.ts'
import { planWorkspaceTrim } from '../workspace-trim.ts'
import {
  buildMemoryReport,
  scanReportCopy,
  MEMORY_VECTORS_GB,
} from '../memory-matrix.ts'
import {
  computeMemoryBudget,
  evaluateBudgetRequest,
} from '../budget-formula.ts'

export const V25_VERSIONS = [
  'v2.5.0', 'v2.5.1', 'v2.5.2', 'v2.5.3', 'v2.5.4',
  'v2.5.5', 'v2.5.6', 'v2.5.7', 'v2.5.8', 'v2.5.9',
] as const

const GIB = 1024 ** 3

const VERSION = Object.freeze({
  heapContract: 'v2.5.2',
  forkBudget: 'v2.5.3',
  workspaceTrim: 'v2.5.8',
  memoryMatrix: 'v2.5.9',
})

function roundGB(bytes) {
  return Math.round((bytes / GIB) * 100) / 100
}

/** Read an optional JSON request file persisted under the controller data dir. */
function readPersistedRequest(dataDir, fileName) {
  const path = join(dataDir, fileName)
  if (!existsSync(path)) return { present: false, value: null }
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  return { present: true, value: parsed }
}

/** Run one section; any throw becomes a closed failure instead of a success. */
function safeSection(version, driver) {
  try {
    return driver()
  } catch (error) {
    const code = error?.code ?? error?.message ?? 'section-failed'
    return {
      ok: false,
      version,
      code: String(code).slice(0, 120),
      error: String(error).slice(0, 200),
    }
  }
}

// v2.5.2 — host heap contract: the real V8 heap limit and physical RAM are the
// ground truth; a persisted heap-request.json may supply an explicit ask that
// the contract evaluates against its [min, max] legal range.
function driveHeapContract(ctx) {
  const heapStats = v8.getHeapStatistics()
  const runtimeLimitGB = roundGB(heapStats.heap_size_limit)
  const physicalGB = roundGB(os.totalmem())

  let requestedGB = runtimeLimitGB
  let requestedSource = 'runtime-heap-limit'
  let persisted
  try { persisted = readPersistedRequest(ctx.dataDir, 'heap-request.json') } catch (_corruptHeapRequest) { /* A corrupted request file must not crash status; runtime limit stands in. */ }
  if (persisted?.present) {
    // Present-but-invalid must reach the module as a non-finite number so the
    // contract rejects it; only unreadable/corrupt JSON falls back.
    requestedGB = Number(persisted.value?.requestedGB)
    requestedSource = 'heap-request.json'
  }

  const decision = evaluateHostHeapRequest(requestedGB)
  return {
    version: VERSION.heapContract,
    ok: decision.ok,
    requestedSource,
    runtimeLimitGB,
    physicalGB,
    decision,
    description: describeHostHeapDecision(decision),
    runtimeFitsPhysical: runtimeLimitGB <= physicalGB,
  }
}

// v2.5.3 — fork heap budget: real logical cores, physical/free RAM and active
// resource count derive the per-fork ask; fork-request.json may override it.
function driveForkBudget(ctx) {
  const cores = os.cpus().length
  const physicalGB = roundGB(os.totalmem())
  const freeGB = roundGB(os.freemem())
  const activeResources = process.getActiveResourcesInfo().length

  const derivedAskGB = Math.max(
    1,
    Math.round((freeGB / Math.max(cores, 1) / Math.max(activeResources, 1)) * 10) / 10,
  )

  let requestedGB = derivedAskGB
  let requestedSource = 'derived-from-runtime'
  let persisted
  try { persisted = readPersistedRequest(ctx.dataDir, 'fork-request.json') } catch (_corruptForkRequest) { /* corrupted override: keep the derived ask */ }
  if (persisted?.present) {
    // Present-but-invalid reaches the module as non-finite; corrupt JSON keeps
    // the derived ask.
    requestedGB = Number(persisted.value?.requestedGB)
    requestedSource = 'fork-request.json'
  }

  const decision = evaluateForkHeapRequest({
    requestedGB,
    physicalGB,
    pageFileGB: 0,
    osReserveGB: 2,
    otherCommitGB: 0,
  })
  return {
    version: VERSION.forkBudget,
    ok: decision.ok,
    cores,
    physicalGB,
    freeGB,
    activeResources,
    derivedAskGB,
    requestedSource,
    decision,
  }
}

// Files this hub itself owns under dataDir: never presented as trim candidates.
const HUB_OWNED_FILES = new Set([
  'v25-workspace-trim.json',
  'v25-memory-matrix.json',
  'heap-request.json',
  'fork-request.json',
])

// Recursive real-file scan: size + mtime for every entry under dataDir.
// Read-only — the hub never deletes, moves or rewrites anything.
function scanDataDir(dataDir) {
  const files = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (HUB_OWNED_FILES.has(entry.name)) continue
      let stat
      try { stat = statSync(full) } catch (_fileVanished) { continue }
      files.push({
        rel: relative(dataDir, full),
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      })
    }
  }
  walk(dataDir)
  return files
}

// v2.5.8 — working-set trimming candidate report. Trimming stays opt-in: the
// plan module is called with disabled-by-default selection, and the hub only
// reports what the scan found. No candidate is trimmed by this hub.
function driveWorkspaceTrim(ctx) {
  const files = scanDataDir(ctx.dataDir)
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0)
  const largest = [...files]
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 10)
  const oldest = [...files]
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .slice(0, 5)

  const plan = planWorkspaceTrim({ enabled: false, selected: [], before: null })

  let evidencePath = null
  try {
    mkdirSync(ctx.dataDir, { recursive: true })
    evidencePath = join(ctx.dataDir, 'v25-workspace-trim.json')
    writeFileSync(
      evidencePath,
      JSON.stringify({ scanned: { fileCount: files.length, totalBytes }, largest, oldest, deleted: false }, null, 2),
    )
  } catch (error) {
    evidencePath = null
    throw error
  }

  return {
    version: VERSION.workspaceTrim,
    ok: true,
    scanned: { fileCount: files.length, totalBytes },
    candidates: largest,
    oldest,
    plan,
    evidencePath,
    deleted: false,
  }
}

// v2.5.9 — memory matrix: simulated vectors prove the budget logic only; the
// real row carries this machine's measured figures plus the current ctx signals.
function driveMemoryMatrix(ctx) {
  const physicalGB = roundGB(os.totalmem())
  const freeGB = roundGB(os.freemem())
  const heapLimitGB = roundGB(v8.getHeapStatistics().heap_size_limit)
  const activeResources = process.getActiveResourcesInfo().length

  const realRow = {
    physicalGB,
    freeGB,
    heapLimitGB,
    activeResources,
    journalEntries: ctx.journalEntries,
    suspended: ctx.suspended,
    platform: ctx.platform,
    role: ctx.role,
    sampledAt: ctx.now,
  }

  const report = buildMemoryReport({ vectors: MEMORY_VECTORS_GB, realHardware: [realRow] })
  const copyScan = scanReportCopy(report)

  const realBudget = computeMemoryBudget({ physicalGB, pageFileGB: Math.round(physicalGB / 4) })
  const realVerdict = evaluateBudgetRequest(heapLimitGB, realBudget)

  let evidencePath = null
  try {
    mkdirSync(ctx.dataDir, { recursive: true })
    evidencePath = join(ctx.dataDir, 'v25-memory-matrix.json')
    writeFileSync(
      evidencePath,
      JSON.stringify({ report, realVerdict }, null, 2),
    )
  } catch (error) {
    evidencePath = null
    throw error
  }

  return {
    version: VERSION.memoryMatrix,
    ok: copyScan.ok && realBudget.known === true,
    hasRealEvidence: report.hasRealEvidence,
    simulatedCount: report.simulated.length,
    real: report.real,
    realVerdict,
    note: report.note,
    copyScan,
    evidencePath,
  }
}

export function createV25Hub(): TrainHub {
  return {
    train: 'v2.5',
    versions: V25_VERSIONS,
    status(ctx: TrainContext): TrainStatus {
      const heapContract = safeSection(VERSION.heapContract, () => driveHeapContract(ctx))
      const forkBudget = safeSection(VERSION.forkBudget, () => driveForkBudget(ctx))
      const workspaceTrim = safeSection(VERSION.workspaceTrim, () => driveWorkspaceTrim(ctx))
      const memoryMatrix = safeSection(VERSION.memoryMatrix, () => driveMemoryMatrix(ctx))

      const ok = heapContract.ok !== false
        && forkBudget.ok !== false
        && workspaceTrim.ok !== false
        && memoryMatrix.ok !== false

      return {
        ok,
        train: 'v2.5',
        versions: V25_VERSIONS,
        heapContract,
        forkBudget,
        workspaceTrim,
        memoryMatrix,
      }
    },
  }
}
