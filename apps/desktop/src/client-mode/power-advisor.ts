/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.5 power-scheme read-only advisor. Normal Turbo never edits the active
// power scheme; the advisor only reports whether a different scheme would need
// elevation. "Already the same scheme" proves nothing about other machines.

export const POWER_SCHEMES = Object.freeze({
  highPerformance: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c',
  balanced: '381b4222-f694-41f0-9685-ff5bb260df2e',
  powerSaver: 'a1841308-3541-4fab-bc81-f71556f20b4a',
})

export function advisePowerScheme(activeGuid) {
  if (typeof activeGuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(activeGuid)) {
    return { ok: false, code: 'power-scheme-unknown', action: 'none' }
  }
  const guid = activeGuid.toLowerCase()
  if (guid === POWER_SCHEMES.highPerformance) {
    return { ok: true, action: 'none', reason: 'already-optimal', guid, elevationRequired: false }
  }
  return {
    ok: true,
    action: 'none',
    reason: 'different-scheme-not-changed',
    guid,
    suggested: POWER_SCHEMES.highPerformance,
    elevationRequired: true,
    note: '普通 Turbo 不修改电源方案；切换需用户显式授权并提权',
  }
}

export function describePowerAdvice(advice) {
  if (!advice?.ok) return '电源方案未知，未做任何修改'
  if (advice.reason === 'already-optimal') return '已处于高性能方案，无需修改'
  return '当前非高性能方案；未修改，切换需显式提权'
}

/**
 * A same-scheme observation may not be reused as evidence that a *different*
 * scheme can be applied without elevation.
 */
export function mayReuseEvidence(observation, targetGuid) {
  if (!observation || typeof observation.guid !== 'string') return false
  return observation.guid.toLowerCase() === String(targetGuid).toLowerCase() && observation.elevationRequired === false
}
