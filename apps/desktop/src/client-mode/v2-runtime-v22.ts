/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2 runtime facade. This is the single runtime import point used by
// dsh-mode.status(). It accepts real helper probes (capabilities, topology,
// EcoQoS, CPU Set readback) and reports missing matrix cells as gaps rather
// than claiming a pass.

import { CAPABILITY_NAMES, describeCapability, probeCapabilities } from './capabilities.ts'
import { describeDarwinCapabilities, planDarwinPriority } from './darwin-capabilities.ts'
import { describePriorityLadder } from './priority-ladder.ts'
import { describeSelfPriorityPlan } from './self-priority.ts'
import { describeCpuSetPlan, selectPerformanceCpuSets, verifyCpuSets } from './cpu-set.ts'
import { createCpuSetSession } from './cpu-set-session.ts'
import { planWorkerAffinity } from './worker-affinity.ts'
import { evaluateMatrix, renderMatrix } from './platform-matrix.ts'
import { readEcoQos } from './eco-qos.ts'
import { advisePowerScheme, describePowerAdvice } from './power-advisor.ts'
import { createSelfRestore } from './self-restore.ts'
import { normalizeImagePath } from './instance-identity.ts'
import { machineKey, PERF_LOAD_VERSION } from './perf-samples.ts'

export const V22_RUNTIME_VERSION = '2.2.9'

function cpuTopologyFromStatus(status = {}) {
  const cpus = Array.isArray(status.cpuTopology) ? status.cpuTopology : []
  return { cpus }
}

function matrixEvidenceFromStatus(status = {}) {
  return Array.isArray(status.platformMatrixEvidence) ? status.platformMatrixEvidence : []
}

function osFamilyFromBuild(osBuild) {
  const build = Number(osBuild)
  if (!Number.isFinite(build) || build <= 0) return null
  return build >= 22000 ? 'win11' : 'win10'
}

function topologyFromCpus(cpus) {
  const classes = (Array.isArray(cpus) ? cpus : [])
    .map(cpu => Number(cpu?.efficiencyClass))
    .filter(value => Number.isFinite(value))
  return new Set(classes).size > 1 ? 'hybrid' : 'homogeneous'
}

function realMatrixEvidence(snapshot = {}) {
  const os = osFamilyFromBuild(snapshot.osBuild)
  const admin = snapshot.isAdministrator
  if (!os || typeof admin !== 'boolean') return []
  const cpus = Array.isArray(snapshot.cpuTopology) ? snapshot.cpuTopology : []
  const topology = topologyFromCpus(cpus)
  const classes = [...new Set(cpus.map(cpu => Number(cpu?.efficiencyClass)).filter(value => Number.isFinite(value)))].sort()
  return [{
    os,
    topology,
    admin,
    status: 'pass',
    evidence: `helper capabilities: osBuild=${snapshot.osBuild}; efficiencyClasses=[${classes.join(',')}]; administrator=${admin}`,
  }]
}

export function describeV22Runtime(status = {}, options = {}) {
  const platform = String(status.platform ?? options.platform ?? process.platform)
  const cpuPlan = selectPerformanceCpuSets(cpuTopologyFromStatus(status))
  const capabilityMap = status.capabilities?.capabilities ?? status.capabilities
  const capabilityRows = CAPABILITY_NAMES.map(name => ({
    name,
    label: describeCapability({ capabilities: capabilityMap }, name),
  }))
  const matrix = evaluateMatrix(matrixEvidenceFromStatus(status))
  const session = createCpuSetSession({ generation: Number(status.cpuTopologyGeneration ?? 1) })
  const affinity = planWorkerAffinity({
    owner: 'self-worker',
    allowedCpuIds: cpuPlan.ok ? cpuPlan.cpuIds : [],
    requestedCpuIds: cpuPlan.ok ? cpuPlan.cpuIds.slice(0, Math.max(1, cpuPlan.cpuIds.length - 1)) : [],
  })
  let darwin = null
  if (platform === 'darwin') {
    darwin = {
      capabilities: describeDarwinCapabilities(),
      priority: planDarwinPriority('performance'),
    }
  }
  const power = advisePowerScheme(status.activePowerGuid)
  const selfRestore = createSelfRestore()
  const cpuSetReadback = Array.isArray(status.cpuSet) ? status.cpuSet : []
  return {
    version: V22_RUNTIME_VERSION,
    platform,
    probe: status.capabilities
      ? {
        probedAt: status.probedAt ?? null,
        expiresAt: status.expiresAt ?? null,
        osBuild: status.osBuild ?? null,
        cpu: status.cpu ?? null,
      }
      : null,
    priorityLadder: describePriorityLadder(),
    selfPriority: describeSelfPriorityPlan('performance'),
    ecoQos: readEcoQos(status.ecoQos),
    cpuSet: {
      plan: describeCpuSetPlan(cpuPlan),
      planOk: cpuPlan.ok === true,
      planReason: cpuPlan.reason ?? null,
      readback: cpuSetReadback,
      verified: cpuPlan.ok ? verifyCpuSets({ expected: cpuPlan.cpuIds, readback: cpuSetReadback }) : { ok: false, code: cpuPlan.code },
      sessionGeneration: session.snapshot().generation,
      workerAffinity: affinity,
    },
    capabilities: capabilityRows,
    capabilitySnapshot: capabilityMap ?? null,
    power: {
      advice: power,
      text: describePowerAdvice(power),
    },
    selfRestore: { pending: selfRestore.pending },
    instanceIdentity: {
      normalizedImage: normalizeImagePath('node.exe', platform),
      rule: 'pid+startTicks+image',
    },
    perfSamples: { loadVersion: PERF_LOAD_VERSION, machine: machineKey() },
    platformMatrix: {
      ok: matrix.ok,
      passed: matrix.passed,
      total: matrix.total,
      missing: matrix.missing,
      failed: matrix.failed,
      render: renderMatrix(matrix),
    },
    darwin,
  }
}

/**
 * Real v2.2 runtime used by production. `probe()` calls the helper once and
 * caches the snapshot for the capability TTL. `applyCpuSet()` writes and reads
 * back the same identity; a mismatch is returned as a failed verification, not
 * silently treated as applied.
 */
export function createV22Runtime(options = {}) {
  const runHelper = options.runHelper
  const pid = Number(options.pid ?? process.pid)
  const platform = String(options.platform ?? process.platform)
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs
  const matrixEvidence = Array.isArray(options.matrixEvidence) ? options.matrixEvidence : []
  let snapshot = null
  let lastCpuSet = null

  if (typeof runHelper !== 'function') throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('createV22Runtime requires runHelper')

  async function probe(force = false) {
    if (!force && snapshot && now() < snapshot.expiresAt) return snapshot
    const capabilities = await probeCapabilities({ runHelper, platform, now, ttlMs })
    let selfStatus = null
    try { selfStatus = await runHelper('self-status', [String(pid)]) } catch (_selfStatusFailed) { /* status is still useful without it */ }
    let isAdministrator: boolean | null = null
    if (typeof capabilities.isAdministrator === 'boolean') isAdministrator = capabilities.isAdministrator
    else if (typeof selfStatus?.isAdministrator === 'boolean') isAdministrator = selfStatus.isAdministrator
    snapshot = {
      ...capabilities,
      platform,
      isAdministrator,
      ecoQos: selfStatus?.ecoqos ?? null,
      cpuSet: Array.isArray(selfStatus?.cpuSet) ? selfStatus.cpuSet.map(Number) : [],
    }
    snapshot.platformMatrixEvidence = matrixEvidence.length > 0 ? matrixEvidence : realMatrixEvidence(snapshot)
    return snapshot
  }

  async function identity() {
    const inspected = await runHelper('inspect', [String(pid)])
    return {
      pid,
      startTicks: String(inspected?.startTicks ?? inspected?.createdAt ?? ''),
      image: String(inspected?.image ?? inspected?.name ?? ''),
    }
  }

  async function applyCpuSet(cpuIds) {
    const ids = (Array.isArray(cpuIds) ? cpuIds : []).map(Number).filter(value => Number.isInteger(value) && value >= 0)
    if (ids.length === 0) return { ok: false, code: 'cpu-set-empty' }
    const target = await identity()
    if (!target.startTicks || !target.image) return { ok: false, code: 'identity-unavailable' }
    const result = await runHelper('cpu-set-apply', [String(pid), target.startTicks, target.image, ids.join(',')])
    lastCpuSet = { ids, result, at: now() }
    const verified = result?.verified === true && verifyCpuSets({ expected: ids, readback: result?.readback }).ok
    return { ...result, ok: result?.ok === true, verified, expected: ids, readback: result?.readback ?? [] }
  }

  async function restoreCpuSet() {
    const target = await identity()
    if (!target.startTicks || !target.image) return { ok: false, code: 'identity-unavailable' }
    const result = await runHelper('cpu-set-restore', [String(pid), target.startTicks, target.image])
    lastCpuSet = { ids: [], result, at: now() }
    return { ...result, ok: result?.ok === true, verified: result?.verified === true, readback: result?.readback ?? [] }
  }

  function describe() {
    return describeV22Runtime(snapshot ?? { platform, platformMatrixEvidence: matrixEvidence }, { platform })
  }

  return {
    pid,
    platform,
    probe,
    describe,
    applyCpuSet,
    restoreCpuSet,
    get snapshot() { return snapshot },
    get lastCpuSet() { return lastCpuSet },
  }
}
