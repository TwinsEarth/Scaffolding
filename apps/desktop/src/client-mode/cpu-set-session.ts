/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.4 thread-level CPU Set lifecycle. Threads come and go constantly; the
// session must never keep assigning a CPU id that the topology no longer has.

export function createCpuSetSession(options = {}) {
  const generation = Number(options.generation ?? 1)
  const bindings = new Map()
  let topologyGeneration = generation

  return {
    get generation() { return topologyGeneration },

    addThread(threadId, cpuIds) {
      const id = String(threadId)
      if (id === '' || !Array.isArray(cpuIds) || cpuIds.length === 0) return { ok: false, code: 'invalid-binding' }
      bindings.set(id, { cpuIds: cpuIds.map(Number), generation: topologyGeneration })
      return { ok: true, threadId: id }
    },

    removeThread(threadId) {
      return bindings.delete(String(threadId))
    },

    /** Returns how many live bindings were invalidated by the new topology. */
    onTopologyChange(nextGeneration, validCpuIds) {
      topologyGeneration = Number(nextGeneration)
      const valid = new Set((validCpuIds ?? []).map(Number))
      let invalidated = 0
      for (const [threadId, binding] of [...bindings]) {
        if (binding.generation !== topologyGeneration || binding.cpuIds.some(id => !valid.has(id))) {
          bindings.delete(threadId)
          invalidated += 1
        }
      }
      return { invalidated, generation: topologyGeneration }
    },

    /** Drops bindings pointing at CPUs that disappeared without a generation bump. */
    pruneInvalidCpuIds(validCpuIds) {
      const valid = new Set((validCpuIds ?? []).map(Number))
      let removed = 0
      for (const [threadId, binding] of [...bindings]) {
        if (binding.cpuIds.some(id => !valid.has(id))) { bindings.delete(threadId); removed += 1 }
      }
      return removed
    },

    snapshot() {
      return {
        generation: topologyGeneration,
        threads: [...bindings.entries()].map(([threadId, binding]) => ({ threadId, ...binding })),
      }
    },

    get size() { return bindings.size },
  }
}
