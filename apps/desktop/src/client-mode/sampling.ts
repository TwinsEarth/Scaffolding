/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.1 sampling boundaries. Stage durations use a fixed boundary set so two
// runs are comparable; dropped samples are counted, never silently ignored.

export const STAGE_BOUNDARIES = Object.freeze(['accepted', 'preflight', 'scan', 'apply', 'journal', 'done'])

export function createStageSampler(clock = Date.now) {
  const open = new Map()
  const closed = []
  let dropped = 0

  function stageName(stage) {
    return STAGE_BOUNDARIES.includes(stage) ? stage : null
  }

  return {
    mark(operationId, stage) {
      const key = `${operationId}:${stage}`
      if (stageName(stage) === null) { dropped += 1; return { ok: false, code: 'unknown-stage', stage } }
      if (open.has(key)) { dropped += 1; return { ok: false, code: 'duplicate-stage', stage } }
      open.set(key, clock())
      return { ok: true, at: open.get(key) }
    },
    close(operationId) {
      const spans = []
      let previous = null
      for (const stage of STAGE_BOUNDARIES) {
        const at = open.get(`${operationId}:${stage}`)
        if (at === undefined) continue
        if (previous !== null) spans.push({ from: previous.stage, to: stage, ms: Math.max(0, at - previous.at) })
        previous = { stage, at }
      }
      for (const key of [...open.keys()]) if (key.startsWith(`${operationId}:`)) open.delete(key)
      closed.push({ operationId, spans })
      return { ok: true, spans }
    },
    get droppedCount() { return dropped },
    summary() { return { operations: closed.length, dropped } },
  }
}
