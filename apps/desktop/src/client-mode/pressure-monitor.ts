/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.6 runtime pressure monitor with per-metric trends, hysteresis and an
// alarm cooldown. Commit, working set and page faults are never merged into a
// single "memory pressure" number.

export const PRESSURE_LEVELS = ['normal', 'elevated', 'critical']

export function levelFor(ratio, { elevated = 0.75, critical = 0.9 } = {}) {
  if (!Number.isFinite(Number(ratio))) return 'unknown'
  if (Number(ratio) >= critical) return 'critical'
  if (Number(ratio) >= elevated) return 'elevated'
  return 'normal'
}

export function createPressureMonitor(options = {}) {
  const now = options.now ?? Date.now
  const cooldownMs = Number(options.cooldownMs ?? 30_000)
  const hysteresis = Number(options.hysteresis ?? 0.05)
  const thresholds = { elevated: 0.75, critical: 0.9, ...(options.thresholds ?? {}) }
  const state = { commit: 'normal', workingSet: 'normal', pageFault: 'normal' }
  const lastAlarm = new Map()

  function step(metric, ratio) {
    const raw = levelFor(ratio, thresholds)
    if (raw === 'unknown') return { metric, level: 'unknown', changed: false }
    const order = { normal: 0, elevated: 1, critical: 2 }
    let next = state[metric]
    if (order[raw] > order[next]) {
      const adjusted = raw === 'critical' ? ratio >= thresholds.critical : ratio >= thresholds.elevated
      if (adjusted) next = raw
    } else if (order[raw] < order[next]) {
      const drop = next === 'critical' ? thresholds.critical - hysteresis : thresholds.elevated - hysteresis
      if (ratio <= drop) next = raw
    }
    const changed = next !== state[metric]
    state[metric] = next
    return { metric, level: next, changed }
  }

  return {
    sample(input = {}) {
      const at = now()
      const results = [
        step('commit', input.commitRatio),
        step('workingSet', input.workingSetRatio),
        step('pageFault', input.pageFaultRate),
      ]
      const alarms = []
      for (const result of results) {
        if (result.level === 'critical' && result.changed) {
          const last = lastAlarm.get(result.metric)
          if (last === undefined || at - last >= cooldownMs) {
            lastAlarm.set(result.metric, at)
            alarms.push({ metric: result.metric, level: 'critical', at })
          }
        }
      }
      return { at, metrics: { ...state }, alarms, changed: results.filter(result => result.changed).map(result => result.metric) }
    },
    snapshot() { return { ...state } },
  }
}
