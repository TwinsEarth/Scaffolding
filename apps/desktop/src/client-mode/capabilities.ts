/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.0 capability probe. Everything here is a *claim about the machine*, so
// an absent or failed probe is reported as `unknown` with a reason code, never
// as "supported".
import os from 'node:os'

export const CAPABILITY_TTL_MS = 60_000
export const CAPABILITY_NAMES = ['priority', 'ecoQos', 'cpuSets', 'powerScheme']

function normalizeCapability(raw) {
  if (raw === true) return { state: 'yes', reason: null }
  if (raw === false) return { state: 'no', reason: 'reported-unsupported' }
  if (raw && typeof raw === 'object') {
    if (raw.supported === true) return { state: 'yes', reason: null }
    if (raw.supported === false) return { state: 'no', reason: String(raw.reason ?? 'reported-unsupported') }
  }
  return { state: 'unknown', reason: 'no-answer' }
}

function cpuSummary(cpuInfo) {
  const list = Array.isArray(cpuInfo) ? cpuInfo : []
  const models = new Set(list.map(cpu => String(cpu?.model ?? '')))
  return {
    logicalCount: list.length,
    modelCount: models.size,
    homogeneous: models.size <= 1,
  }
}

export async function probeCapabilities(options = {}) {
  const {
    runHelper,
    platform = process.platform,
    cpuInfo = os.cpus(),
    now = Date.now,
    ttlMs = CAPABILITY_TTL_MS,
  } = options

  const probedAt = now()
  const base = {
    platform,
    cpu: cpuSummary(cpuInfo),
    probedAt,
    expiresAt: probedAt + Math.max(0, Number(ttlMs)),
  }

  if (platform !== 'win32') {
    const capabilities = {}
    for (const name of CAPABILITY_NAMES) capabilities[name] = { state: 'no', reason: 'platform-unsupported' }
    return { ...base, capabilities }
  }

  let answer
  try {
    answer = await runHelper?.('capabilities')
  } catch (error) {
    const capabilities = {}
    for (const name of CAPABILITY_NAMES) capabilities[name] = { state: 'unknown', reason: `probe-failed:${error?.code ?? 'error'}` }
    return { ...base, capabilities, error: String(error?.message ?? error) }
  }

  if (answer?.ok === false) {
    const capabilities = {}
    for (const name of CAPABILITY_NAMES) capabilities[name] = { state: 'unknown', reason: String(answer.error ?? 'probe-rejected') }
    return { ...base, capabilities }
  }

  const raw = answer?.capabilities
  const capabilities = {}
  for (const name of CAPABILITY_NAMES) capabilities[name] = normalizeCapability(raw?.[name])
  return {
    ...base,
    capabilities,
    cpuTopology: Array.isArray(answer?.cpuTopology) ? answer.cpuTopology : [],
    osBuild: Number.isFinite(Number(answer?.osBuild)) ? Number(answer.osBuild) : null,
    activePowerGuid: typeof answer?.activePowerGuid === 'string' && answer.activePowerGuid.trim() ? answer.activePowerGuid : null,
    isAdministrator: typeof answer?.isAdministrator === 'boolean' ? answer.isAdministrator : null,
  }
}

export function createCapabilityCache(options = {}) {
  const { probe, now = Date.now } = options
  let snapshot = null

  return {
    async get() {
      if (snapshot && now() < snapshot.expiresAt) return snapshot
      snapshot = await probe()
      return snapshot
    },
    invalidate() { snapshot = null },
    peek() { return snapshot },
  }
}

export function describeCapability(snapshot, name) {
  const entry = snapshot?.capabilities?.[name]
  if (!entry) return '未知'
  if (entry.state === 'yes') return '支持'
  if (entry.state === 'no') return `不支持（${entry.reason}）`
  return `未知（${entry.reason}）`
}
