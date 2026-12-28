/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.4 security checklist. Secrets must not reach the bundle, admin rights
// are optional, and every check reports evidence instead of a bare pass.

const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /(password|passwd|token)\s*[:=]\s*["'][^"']+["']/i,
  /-----BEGIN (RSA |OPENSSH )?PRIVATE KEY-----/,
]

export function scanSecrets(text) {
  const content = String(text ?? '')
  const hits = SECRET_PATTERNS.filter(pattern => pattern.test(content)).length
  return { clean: hits === 0, hits }
}

export function runSecurityChecklist(input = {}) {
  const checks = [
    { id: 'bundle-no-secrets', ok: scanSecrets(input.bundleText).clean, evidence: input.bundlePath ?? 'NOT_RUN' },
    { id: 'no-admin-required', ok: input.requiresAdminByDefault !== true, evidence: input.requiresAdminByDefault === true ? 'requires admin' : 'optional elevation only' },
    { id: 'no-unsigned-binary', ok: input.unsignedBinaries !== true, evidence: input.signing ?? 'NOT_RUN' },
    { id: 'audit-chain-present', ok: input.auditChainVerified === true, evidence: input.auditChainEvidence ?? 'NOT_RUN' },
  ]
  return { ok: checks.every(check => check.ok), checks, failed: checks.filter(check => !check.ok).map(check => check.id) }
}
