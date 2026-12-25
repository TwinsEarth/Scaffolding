/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.8 audit of all 99 planned versions (9 Phase 0 + 90 train versions).
// Missing versions and trains without evidence stay visible; the audit never
// fills gaps with assumptions.

export const TRAIN_MILESTONES = Object.freeze([
  'v2.0.9', 'v2.1.0', 'v2.2.0', 'v2.3.0', 'v2.4.0', 'v2.5.0', 'v2.6.0', 'v2.7.0', 'v2.8.0', 'v2.9.0',
])

export function expectedVersions() {
  const versions = []
  for (let patch = 1; patch <= 9; patch += 1) versions.push(`v2.0.${patch}`)
  for (let minor = 1; minor <= 9; minor += 1) {
    for (let patch = 0; patch <= 9; patch += 1) versions.push(`v2.${minor}.${patch}`)
  }
  return versions
}

export function auditVersionCoverage(input = {}) {
  const expected = expectedVersions()
  const implemented = new Set((Array.isArray(input.implemented) ? input.implemented : []).map(String))
  const tested = new Set((Array.isArray(input.tested) ? input.tested : []).map(String))
  const missing = expected.filter(version => !implemented.has(version))
  const untested = expected.filter(version => implemented.has(version) && !tested.has(version))
  const milestones = TRAIN_MILESTONES.map(version => ({ version, hasMilestoneEvidence: Boolean(input.milestones?.[version]) }))
  return {
    expectedCount: expected.length,
    implementedCount: expected.length - missing.length,
    missing,
    untested,
    milestones,
    complete: missing.length === 0 && untested.length === 0 && milestones.every(entry => entry.hasMilestoneEvidence),
  }
}
