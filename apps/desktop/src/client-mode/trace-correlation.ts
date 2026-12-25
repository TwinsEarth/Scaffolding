/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.3 trace correlation. One operation id follows accepted → queue →
// execution → journal; events without a known trace are reported as orphans
// instead of silently attaching to the latest operation.

export function createTraceRegistry() {
  const traces = new Map()
  const orphans = []

  return {
    open(operationId, mode) {
      if (!operationId) return { ok: false, code: 'missing-operation-id' }
      if (traces.has(operationId)) return { ok: false, code: 'duplicate-trace' }
      traces.set(operationId, { operationId, mode: mode ?? null, events: [], closed: false })
      return { ok: true }
    },
    record(operationId, phase, detail = null) {
      const trace = traces.get(operationId)
      if (!trace) { orphans.push({ operationId, phase }); return { ok: false, code: 'orphan-event' } }
      if (trace.closed) { orphans.push({ operationId, phase }); return { ok: false, code: 'closed-trace' } }
      trace.events.push({ phase, at: Date.now(), detail })
      return { ok: true, count: trace.events.length }
    },
    close(operationId, result) {
      const trace = traces.get(operationId)
      if (!trace) return { ok: false, code: 'unknown-trace' }
      trace.closed = true
      trace.result = result ?? null
      return { ok: true, trace: { ...trace, events: [...trace.events] } }
    },
    get(operationId) { return traces.get(operationId) ?? null },
    get orphans() { return [...orphans] },
  }
}
