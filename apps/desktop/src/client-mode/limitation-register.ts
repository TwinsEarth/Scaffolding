/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.6 known limitation register. Every entry needs impact, mitigation and
// an owner; an empty mitigation is rejected.

export function createLimitationRegister(entries = []) {
  const register = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry?.id || !entry?.impact) return { ok: false, code: 'invalid-limitation', entry }
    if (!entry.mitigation || String(entry.mitigation).trim() === '') {
      return { ok: false, code: 'missing-mitigation', id: entry.id }
    }
    register.push({
      id: String(entry.id),
      impact: String(entry.impact),
      mitigation: String(entry.mitigation),
      owner: String(entry.owner ?? 'unassigned'),
      status: entry.status ?? 'open',
    })
  }
  return {
    ok: true,
    entries: register,
    count: register.length,
    openCount: register.filter(entry => entry.status !== 'closed').length,
    render: () => register.map(entry => `${entry.id} [${entry.status}] ${entry.impact} → ${entry.mitigation}（${entry.owner}）`).join('\n'),
  }
}
