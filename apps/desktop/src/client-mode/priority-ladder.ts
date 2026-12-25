// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.3 priority ladder. Only relative levels between high and low are
// accepted; there is no preemption and no realtime class.

export const PRIORITY_LADDER = Object.freeze(['low', 'below-normal', 'normal', 'above-normal', 'high'])
const PRIORITY_ORDER = Object.freeze({ low: 0, 'below-normal': 1, normal: 2, 'above-normal': 3, high: 4 })
export const FORBIDDEN_CLASSES = ['realtime', 'high-priority', 'idle-critical']

export function planPriorityStep(input = {}) {
  const target = String(input.target ?? '')
  if (FORBIDDEN_CLASSES.includes(target)) return { ok: false, code: 'forbidden-priority-class', target }
  if (!PRIORITY_LADDER.includes(input.from) || !PRIORITY_LADDER.includes(input.to)) {
    return { ok: false, code: 'unsupported-priority', from: input.from ?? null, to: input.to ?? null }
  }
  if (input.preempt === true) return { ok: false, code: 'preemption-not-supported' }
  const direction = PRIORITY_ORDER[input.to] - PRIORITY_ORDER[input.from]
  return { ok: true, direction: direction === 0 ? 'unchanged' : direction > 0 ? 'raise' : 'lower', from: input.from, to: input.to, preemptive: false }
}

export function describePriorityLadder() {
  return `允许档位：${PRIORITY_LADDER.join(' < ')}；不支持 realtime、不支持抢占`
}
