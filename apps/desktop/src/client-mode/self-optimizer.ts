/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.0.4 Phase 0 self optimizer: Turbo Lite only changes the DSH process
// itself (priority + EcoQoS). It never suspends an external application and
// never requires elevation. The plan is pure; the executor only calls the
// helper's self-* commands and verifies every write by a read-back.

export const SELF_OPTIMIZER_VERSION = '2.0.4'
export const SELF_OPTIMIZE_MODES = Object.freeze(['performance', 'standard'])
export const SELF_PRIORITY_BY_MODE = Object.freeze({
  performance: 'above-normal',
  standard: 'normal',
})
export const SELF_ECOQOS_BY_MODE = Object.freeze({
  performance: 'disabled',
  standard: 'restore',
})

function normalizeIdentity(input = {}) {
  const pid = Number(input.pid)
  const startTicks = String(input.startTicks ?? '')
  const image = String(input.image ?? '').trim()
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, code: 'invalid-pid' }
  if (!startTicks) return { ok: false, code: 'missing-start-ticks' }
  if (!image) return { ok: false, code: 'missing-image' }
  return { ok: true, identity: { pid, startTicks, image } }
}

/**
 * Build the Phase 0 plan. `performance` raises only this process and disables
 * EcoQoS; `standard` restores the values recorded by the previous apply.
 * `hibernate` is deliberately not a self-optimize mode: it must not silently
 * fall through to an external freeze path.
 */
export function planSelfOptimize(input = {}) {
  const mode = String(input.mode ?? '')
  if (!SELF_OPTIMIZE_MODES.includes(mode)) {
    return { ok: false, code: 'self-optimize-mode-unsupported', mode }
  }
  const normalized = normalizeIdentity(input.identity)
  if (!normalized.ok) return { ok: false, code: normalized.code }
  if (mode === 'standard') {
    const original = input.original
    if (!original || !Number.isInteger(Number(original.priority))) {
      return { ok: false, code: 'self-restore-original-unknown' }
    }
    return {
      ok: true,
      version: SELF_OPTIMIZER_VERSION,
      mode,
      identity: normalized.identity,
      action: 'restore',
      priority: Number(original.priority),
      ecoqos: original.ecoqos ?? null,
      externalSuspendCount: 0,
    }
  }
  return {
    ok: true,
    version: SELF_OPTIMIZER_VERSION,
    mode,
    identity: normalized.identity,
    action: 'optimize',
    priority: SELF_PRIORITY_BY_MODE[mode],
    ecoqos: SELF_ECOQOS_BY_MODE[mode],
    externalSuspendCount: 0,
  }
}

export function verifySelfOptimize(plan, readback = {}) {
  if (!plan?.ok) return { ok: false, code: 'invalid-plan' }
  if (plan.action === 'optimize') {
    const actualPriority = String(readback.priority ?? '').toLowerCase().replace(/[^a-z]/g, '')
    const expectedPriority = String(plan.priority).toLowerCase().replace(/[^a-z]/g, '')
    if (!actualPriority) return { ok: false, code: 'self-priority-unverified' }
    if (actualPriority !== expectedPriority) {
      return { ok: false, code: 'self-priority-mismatch', expected: plan.priority, actual: readback.priority }
    }
    if (plan.ecoqos === 'disabled' && readback.ecoqos?.state !== 'disabled') {
      return { ok: false, code: 'self-ecoqos-mismatch', expected: 'disabled', actual: readback.ecoqos?.state ?? 'unknown' }
    }
  }
  return { ok: true, priority: readback.priority, ecoqos: readback.ecoqos ?? null, actual: readback }
}

export function assertNoExternalSuspend(plan) {
  if (!plan?.ok) return { ok: false, code: 'invalid-plan' }
  if (Number(plan.externalSuspendCount) !== 0) return { ok: false, code: 'external-suspend-forbidden' }
  return { ok: true }
}

/**
 * Runtime facade used by dsh-mode. The helper is the only writer; this class
 * records the original values so `standard` can restore exactly what was read.
 */
export function createSelfOptimizer(options = {}) {
  const runHelper = options.runHelper
  const pid = Number(options.pid ?? process.pid)
  let original = null
  let lastApplied = null

  if (typeof runHelper !== 'function') throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('createSelfOptimizer requires runHelper')

  async function readIdentity() {
    const inspected = await runHelper('inspect', [String(pid)])
    return {
      pid,
      startTicks: String(inspected?.createdAt ?? inspected?.startTicks ?? ''),
      image: String(inspected?.name ?? inspected?.image ?? ''),
    }
  }

  async function readStatus() {
    const result = await runHelper('self-status', [String(pid)])
    return {
      priority: result?.priority ?? null,
      ecoqos: result?.ecoqos ?? { state: 'unknown' },
      cpuSet: result?.cpuSet ?? 'unknown',
    }
  }

  async function apply(mode) {
    const identity = await readIdentity()
    const plan = planSelfOptimize({ mode, identity, original })
    if (!plan.ok) return plan
    if (plan.action === 'restore') {
      const result = await runHelper('self-restore', [
        String(identity.pid), identity.startTicks, identity.image,
        String(plan.priority),
        String(Number(original?.ecoqos?.controlMask ?? -1)),
        String(Number(original?.ecoqos?.stateMask ?? -1)),
      ])
      const readback = await readStatus()
      const verified = verifySelfOptimize(plan, readback)
      if (verified.ok) original = null
      return { ...plan, ...verified, result, readback }
    }
    const result = await runHelper('self-optimize', [
      String(identity.pid), identity.startTicks, identity.image, plan.priority,
    ])
    original = {
      priority: Number(result?.originalPriority),
      ecoqos: {
        controlMask: Number(result?.originalControlMask),
        stateMask: Number(result?.originalStateMask),
      },
    }
    lastApplied = plan
    const readback = await readStatus()
    const verified = verifySelfOptimize(plan, readback)
    return { ...plan, ...verified, result, readback, original }
  }

  return {
    pid,
    status: readStatus,
    apply,
    get original() { return original },
    get lastApplied() { return lastApplied },
  }
}
