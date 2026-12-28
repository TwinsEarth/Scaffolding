/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.9 freeze closure: the train gate as an executable check. Unselected
// freezes must be zero, forged requests must all be rejected, and every
// supported item must recover; anything left over is degraded, not hidden.

export function evaluateFreezeClosure(input = {}) {
  const unselectedExecutions = Number(input.unselectedExecutions ?? 0)
  const supported = Number(input.supportedFreezes ?? 0)
  const recovered = Number(input.recovered ?? 0)
  const forgedRequests = Number(input.forgedRequests ?? 0)
  const forgedRejected = Number(input.forgedRejected ?? 0)
  const unrecovered = Array.isArray(input.unrecovered) ? input.unrecovered : []

  const failures = []
  if (unselectedExecutions !== 0) failures.push('unselected-executions')
  if (forgedRejected !== forgedRequests) failures.push('forged-request-accepted')
  if (supported !== recovered) failures.push('recovery-incomplete')
  if (unrecovered.length > 0) failures.push('unrecovered-items')

  return {
    ok: failures.length === 0,
    failures,
    recoveryRate: supported === 0 ? 1 : recovered / supported,
    degraded: unrecovered.length > 0 || supported !== recovered,
    totals: { unselectedExecutions, supported, recovered, forgedRequests, forgedRejected, unrecovered: unrecovered.length },
  }
}

export function renderFreezeClosure(result) {
  const lines = [
    `未勾选执行：${result.totals.unselectedExecutions}`,
    `恢复：${result.totals.recovered}/${result.totals.supported}（${Math.round(result.recoveryRate * 100)}%）`,
    `伪造请求：${result.totals.forgedRejected}/${result.totals.forgedRequests} 拒绝`,
    `未恢复项：${result.totals.unrecovered}`,
  ]
  lines.push(result.ok ? '结论：通过' : `结论：未通过（${result.failures.join('，')}）`)
  return lines.join('\n')
}
