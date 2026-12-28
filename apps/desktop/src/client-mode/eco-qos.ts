/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.2 EcoQoS (Windows power throttling) read/disable/restore model.
// The only trustworthy restore is one that compares against the *original*
// masks read before the change; an unknown original is never reported restored.

export const ECO_QOS_EXECUTION_SPEED = 0x1

export function readEcoQos(answer) {
  const controlMask = Number(answer?.controlMask)
  const stateMask = Number(answer?.stateMask)
  if (!Number.isInteger(controlMask) || !Number.isInteger(stateMask)) {
    return { state: 'unknown', reason: 'no-masks', controlMask: null, stateMask: null }
  }
  if ((controlMask & ECO_QOS_EXECUTION_SPEED) === 0) {
    return { state: 'unknown', reason: 'execution-speed-not-controlled', controlMask, stateMask }
  }
  const throttled = (stateMask & ECO_QOS_EXECUTION_SPEED) !== 0
  return { state: throttled ? 'enabled' : 'disabled', reason: null, controlMask, stateMask }
}

export function planEcoQosDisable(reading) {
  if (!reading || reading.state === 'unknown') return { ok: false, code: 'ecoqos-unknown', reason: reading?.reason ?? 'no-reading' }
  return {
    ok: true,
    action: 'disable',
    expected: { controlMask: ECO_QOS_EXECUTION_SPEED, stateMask: 0 },
    original: { controlMask: reading.controlMask, stateMask: reading.stateMask },
  }
}

export function planEcoQosRestore(original) {
  if (!original || !Number.isInteger(Number(original.controlMask)) || !Number.isInteger(Number(original.stateMask))) {
    return { ok: false, code: 'original-unknown' }
  }
  return { ok: true, action: 'restore', expected: { controlMask: Number(original.controlMask), stateMask: Number(original.stateMask) } }
}

export function verifyEcoQos(input = {}) {
  const { expected, readback } = input
  if (!expected || !readback || readback.state === 'unknown') return { ok: false, code: 'ecoqos-unverified' }
  const wantThrottled = (Number(expected.stateMask) & ECO_QOS_EXECUTION_SPEED) !== 0
  const gotThrottled = readback.state === 'enabled'
  if (wantThrottled !== gotThrottled) return { ok: false, code: 'ecoqos-mismatch', expected, actual: readback }
  return { ok: true, expected, actual: readback }
}
