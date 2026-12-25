/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.4 CPU affinity for the product's own worker only. Binding foreign
// processes is refused; the mask must stay inside the process CPU set.

export function planWorkerAffinity(input = {}) {
  if (input.owner !== 'self-worker') return { ok: false, code: 'foreign-process-refused' }
  const allowed = Array.isArray(input.allowedCpuIds) ? input.allowedCpuIds.map(Number) : []
  const requested = Array.isArray(input.requestedCpuIds) ? input.requestedCpuIds.map(Number) : []
  if (requested.length === 0) return { ok: false, code: 'empty-mask' }
  if (requested.some(id => !Number.isInteger(id) || id < 0)) return { ok: false, code: 'invalid-cpu-id' }
  const outside = requested.filter(id => !allowed.includes(id))
  if (outside.length > 0) return { ok: false, code: 'outside-process-cpu-set', cpuIds: outside }
  if (requested.length === allowed.length) return { ok: false, code: 'would-pin-all-cpus', note: '限制到全部 CPU 等于没有约束' }
  return { ok: true, cpuIds: [...new Set(requested)].sort((a, b) => a - b), scope: 'worker-threads-only' }
}
