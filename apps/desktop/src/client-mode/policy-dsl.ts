/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.0 policy document with version, digest and default deny. Unknown
// actions or fields make the whole document invalid.

import { createHash } from 'node:crypto'

export const POLICY_ACTIONS = ['throttle', 'freeze', 'trim-working-set', 'reprioritize-self', 'pause-worker']
export const POLICY_EFFECTS = ['allow', 'deny']

export function createPolicyDocument(input = {}) {
  const rules = Array.isArray(input.rules) ? input.rules : []
  const seen = new Set()
  const normalized = []
  for (const rule of rules) {
    const id = String(rule?.id ?? '')
    if (!/^[a-z0-9-]{3,64}$/.test(id)) return { ok: false, code: 'invalid-rule-id', id }
    if (seen.has(id)) return { ok: false, code: 'duplicate-rule-id', id }
    seen.add(id)
    if (!POLICY_ACTIONS.includes(rule.action)) return { ok: false, code: 'unsupported-action', id }
    if (!POLICY_EFFECTS.includes(rule.effect)) return { ok: false, code: 'unsupported-effect', id }
    normalized.push({
      id,
      action: rule.action,
      effect: rule.effect,
      match: rule.match && typeof rule.match === 'object' ? { ...rule.match } : {},
      window: rule.window ?? null,
    })
  }
  const version = String(input.version ?? '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, code: 'invalid-policy-version' }
  const body = { version, defaultEffect: 'deny', rules: normalized }
  return { ok: true, policy: { ...body, digest: createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16) } }
}

export function verifyPolicyDigest(policy) {
  const body = { version: policy.version, defaultEffect: policy.defaultEffect, rules: policy.rules }
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16)
  return digest === policy.digest
}
