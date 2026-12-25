/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.5 development release gate. This gate never publishes; it only reports
// whether the evidence pack is complete. Missing items fail closed.

export const RELEASE_GATE_ITEMS = Object.freeze([
  'unit-tests',
  'dual-platform-build',
  'real-device-check',
  'docs-updated',
  'no-secrets',
  'version-order',
  'changelog',
])

export function evaluateReleaseGate(evidence = {}) {
  const items = []
  for (const item of RELEASE_GATE_ITEMS) {
    const value = evidence[item]
    if (value === true) items.push({ item, status: 'pass' })
    else if (typeof value === 'string') items.push({ item, status: 'pass', evidence: value })
    else items.push({ item, status: 'fail', code: 'missing-evidence' })
  }
  const failed = items.filter(entry => entry.status !== 'pass').map(entry => entry.item)
  return {
    pass: failed.length === 0,
    items,
    failed,
    publishExecuted: false,
    note: '本门禁只做发布前证据检查，不执行任何发布动作',
  }
}
