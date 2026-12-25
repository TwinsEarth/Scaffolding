/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.2 recovery scope when the Mode Manager is lost. External throttles and
// freezes are restored; self-optimizations are kept so the live UI does not
// stutter mid-input.

export function planManagerLossRecovery(state = {}) {
  const externalThrottles = Array.isArray(state.externalThrottles) ? state.externalThrottles : []
  const externalFreezes = Array.isArray(state.externalFreezes) ? state.externalFreezes : []
  const selfOptimizations = Array.isArray(state.selfOptimizations) ? state.selfOptimizations : []
  const session = state.session ?? {}

  const deferred = []
  if (session.inputActive === true) deferred.push('input-active')
  if (session.audioActive === true) deferred.push('audio-active')
  if (session.meetingActive === true) deferred.push('meeting-active')

  return {
    ok: true,
    restoreExternal: [
      ...externalThrottles.map(item => ({ ...item, action: 'restore-priority' })),
      ...externalFreezes.map(item => ({ ...item, action: 'resume' })),
    ],
    keepSelf: selfOptimizations.map(item => ({ ...item, action: 'keep' })),
    deferred,
    // Self optimization is intentionally not rolled back: it does not block the
    // user's input and restoring it would add risk during recovery.
    restoreSelf: false,
  }
}

export function describeRecoveryPlan(plan) {
  const external = plan.restoreExternal.length
  const kept = plan.keepSelf.length
  const deferred = plan.deferred.length > 0 ? `，延后：${plan.deferred.join('、')}` : ''
  return `恢复外部项 ${external} 个，保留自身优化 ${kept} 个${deferred}`
}
