/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.7 selected-application throttling. Only checked, non-critical apps are
// touched; a failure degrades to IDLE or skips, and never becomes a retry storm.

export const THROTTLE_TARGETS = ['idle', 'below-normal']
export const MAX_THROTTLE_ATTEMPTS = 1

export function planAppThrottle(selection, options = {}) {
  if (!selection?.pathHash) return { ok: false, code: 'invalid-selection' }
  if (selection.neverFreeze === true) return { ok: false, code: 'never-freeze' }
  if (options.critical === true) return { ok: false, code: 'system-critical' }
  if (options.foreground === true) return { ok: false, code: 'foreground-app' }
  const target = String(options.target ?? 'idle')
  if (!THROTTLE_TARGETS.includes(target)) return { ok: false, code: 'invalid-target' }
  return { ok: true, plan: { pathHash: selection.pathHash, image: selection.image, target, original: options.original ?? 'normal' } }
}

export async function applyThrottle(plan, io) {
  try {
    await io.write(plan.pathHash, plan.target)
    const readback = await io.read(plan.pathHash)
    if (readback !== plan.target) return { ok: false, code: 'throttle-readback-mismatch', readback }
    return { ok: true, applied: plan.target }
  } catch (error) {
    return { ok: false, code: 'throttle-failed', detail: String(error?.message ?? error) }
  }
}

export async function restoreThrottle(plan, io) {
  await io.write(plan.pathHash, plan.original)
  const readback = await io.read(plan.pathHash)
  if (readback !== plan.original) return { ok: false, code: 'restore-readback-mismatch', readback }
  return { ok: true, restored: plan.original }
}

export function recordThrottleFailure(attempts) {
  if (Number(attempts) >= MAX_THROTTLE_ATTEMPTS) return { action: 'skip', code: 'no-retry-storm' }
  return { action: 'degrade-idle', code: 'retry-once-as-idle' }
}
