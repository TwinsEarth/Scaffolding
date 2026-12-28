/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.1 policy evaluation: explicit deny wins over allow, unmatched requests
// fall back to deny, and matching respects the declared time window.

export function withinWindow(window, atMinutes) {
  if (!window) return true
  const [start, end] = Array.isArray(window) ? window : []
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(atMinutes)) return false
  if (start <= end) return atMinutes >= start && atMinutes < end
  return atMinutes >= start || atMinutes < end
}

function ruleMatches(rule, request) {
  const match = rule.match ?? {}
  for (const [key, value] of Object.entries(match)) {
    if (request[key] !== value) return false
  }
  return withinWindow(rule.window, request.atMinutes ?? 0)
}

export function evaluatePolicy(policy, request = {}) {
  if (!policy || !Array.isArray(policy.rules)) return { ok: false, code: 'invalid-policy' }
  if (!request.action) return { ok: false, code: 'missing-action' }
  const matching = policy.rules.filter(rule => rule.action === request.action && ruleMatches(rule, request))
  const deny = matching.find(rule => rule.effect === 'deny')
  if (deny) return { ok: true, allowed: false, reason: 'explicit-deny', ruleId: deny.id }
  const allow = matching.find(rule => rule.effect === 'allow')
  if (allow) return { ok: true, allowed: true, reason: 'explicit-allow', ruleId: allow.id }
  return { ok: true, allowed: false, reason: 'default-deny', ruleId: null }
}
