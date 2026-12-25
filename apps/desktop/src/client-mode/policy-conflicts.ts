/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.8 policy conflict detection. Two rules that match the same request and
// disagree are reported; precedence is never silently invented.

export function detectPolicyConflicts(policy) {
  const rules = Array.isArray(policy?.rules) ? policy.rules : []
  const conflicts = []
  for (let left = 0; left < rules.length; left += 1) {
    for (let right = left + 1; right < rules.length; right += 1) {
      const a = rules[left]
      const b = rules[right]
      if (a.action !== b.action) continue
      if (a.effect === b.effect) continue
      const aKeys = Object.keys(a.match ?? {})
      const bKeys = Object.keys(b.match ?? {})
      const compatible = aKeys.every(key => !bKeys.includes(key) || a.match[key] === b.match[key])
      const reverseCompatible = bKeys.every(key => !aKeys.includes(key) || a.match[key] === b.match[key])
      const windowOverlap = windowsOverlap(a.window, b.window)
      if (compatible && reverseCompatible && windowOverlap) {
        conflicts.push({ left: a.id, right: b.id, action: a.action, effects: [a.effect, b.effect] })
      }
    }
  }
  return { ok: conflicts.length === 0, conflicts }
}

function windowsOverlap(left, right) {
  if (!left || !right) return true
  const [ls, le] = left
  const [rs, re] = right
  if (![ls, le, rs, re].every(Number.isFinite)) return true
  const normalize = ([start, end]) => (start <= end ? [[start, end]] : [[start, 1440], [0, end]])
  const leftSegments = normalize([ls, le])
  const rightSegments = normalize([rs, re])
  return leftSegments.some(([a, b]) => rightSegments.some(([c, d]) => a < d && c < b))
}
