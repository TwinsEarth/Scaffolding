/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.2 deny-first policy engine. There is no "allow everything" default and
// no caller is trusted: Main and the Broker evaluate the same rules
// independently, and every verdict carries the policy version and digest.

import { createHash } from 'node:crypto'

export const POLICY_VERSION = '2.3.0'
export const POLICY_ACTIONS = ['freeze', 'throttle', 'restore']

function ruleKey(rule) {
  return `${String(rule?.image ?? '').toLowerCase().replace(/^.*[\\/]/, '')}|${String(rule?.pathHash ?? '*').toLowerCase()}`
}

export function policyDigest(rules) {
  const material = (Array.isArray(rules) ? rules : [])
    .map(rule => `${rule.effect}:${rule.action}:${ruleKey(rule)}`)
    .sort()
    .join('\n')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

export function createDenyFirstPolicy(options = {}) {
  const rules = (Array.isArray(options.rules) ? options.rules : []).filter(rule => (
    (rule.effect === 'allow' || rule.effect === 'deny') && POLICY_ACTIONS.includes(rule.action)
  ))
  const version = String(options.version ?? POLICY_VERSION)
  const digest = policyDigest(rules)

  return {
    version,
    digest,
    rules: rules.map(rule => ({ ...rule })),

    evaluate(request = {}) {
      const { action, selection, caller } = request
      const base = { action, caller: caller ?? 'unknown', policyVersion: version, policyDigest: digest }
      if (!POLICY_ACTIONS.includes(action)) return { ...base, allowed: false, reason: 'invalid-action' }
      const key = `${String(selection?.image ?? '').toLowerCase().replace(/^.*[\\/]/, '')}|${String(selection?.pathHash ?? '').toLowerCase()}`
      if (!selection?.pathHash) return { ...base, allowed: false, reason: 'invalid-selection' }

      const matching = rules.filter(rule => rule.action === action && (ruleKey(rule) === key || rule.pathHash === '*'))
      if (matching.some(rule => rule.effect === 'deny')) return { ...base, allowed: false, reason: 'denied-by-rule' }
      if (matching.some(rule => rule.effect === 'allow')) return { ...base, allowed: true, reason: 'allowed-by-rule' }
      return { ...base, allowed: false, reason: 'default-deny' }
    },
  }
}
