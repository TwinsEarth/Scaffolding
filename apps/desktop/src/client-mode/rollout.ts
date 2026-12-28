/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.7 controlled rollout. Cohort selection is deterministic per machine,
// stages never overlap, and a kill switch returns everyone to baseline.

export const ROLLOUT_STAGES = Object.freeze([0, 5, 25, 100])

export function createRollout(options = {}) {
  const stages = Array.isArray(options.stages) ? options.stages : [...ROLLOUT_STAGES]
  if (stages.some(stage => !Number.isFinite(stage) || stage < 0 || stage > 100)) {
    return { ok: false, code: 'invalid-stage' }
  }
  let stageIndex = 0
  let killed = false
  function inCohort(machineKey) {
    if (killed) return false
    const percent = stages[stageIndex]
    if (percent === 0) return false
    if (percent === 100) return true
    const hash = createHashValue(String(machineKey))
    return hash % 100 < percent
  }
  return {
    ok: true,
    get stage() { return stages[stageIndex] },
    get killed() { return killed },
    advance() {
      if (stageIndex >= stages.length - 1) return { ok: false, code: 'last-stage' }
      stageIndex += 1
      return { ok: true, stage: stages[stageIndex] }
    },
    kill(reason = 'manual') { killed = true; return { ok: true, killed, reason } },
    inCohort,
    describe() { return `stage=${stages[stageIndex]}% killed=${killed}` },
  }
}

function createHashValue(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return Math.abs(hash) % 100
}
