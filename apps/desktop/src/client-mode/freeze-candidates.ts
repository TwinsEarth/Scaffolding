/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.1 candidate enumeration. Anything system-owned, foreground, security
// related, part of DSH itself, a dependency, or not explicitly checked is
// excluded with a reason the UI can show.

export const EXCLUSION_REASONS = Object.freeze({
  system: 'system-critical',
  service: 'service',
  foreground: 'foreground-app',
  security: 'security-software',
  self: 'dsh-self',
  dependency: 'dependency',
  neverFreeze: 'never-freeze',
  unselected: 'not-selected',
  invalid: 'invalid-identity',
})

function normalizeImage(image) {
  return String(image ?? '').trim().toLowerCase().replace(/^.*[\\/]/, '')
}

export function classifyCandidate(row, context = {}) {
  if (!Number.isInteger(Number(row?.pid)) || Number(row.pid) <= 0) return { selectable: false, reason: EXCLUSION_REASONS.invalid }
  const image = normalizeImage(row.image)
  if (image === '' || !String(row.pathHash ?? '').match(/^[0-9a-f]{16,64}$/i)) return { selectable: false, reason: EXCLUSION_REASONS.invalid }

  const selfPids = new Set((context.selfPids ?? []).map(Number))
  if (selfPids.has(Number(row.pid))) return { selectable: false, reason: EXCLUSION_REASONS.self }
  if (row.isCritical === true) return { selectable: false, reason: EXCLUSION_REASONS.system }
  if (row.isService === true) return { selectable: false, reason: EXCLUSION_REASONS.service }
  if (context.foregroundPid !== undefined && Number(context.foregroundPid) === Number(row.pid)) {
    return { selectable: false, reason: EXCLUSION_REASONS.foreground }
  }
  const security = new Set((context.securityImages ?? []).map(normalizeImage))
  if (security.has(image)) return { selectable: false, reason: EXCLUSION_REASONS.security }
  const dependencies = new Set((context.dependencyPids ?? []).map(Number))
  if (dependencies.has(Number(row.pid))) return { selectable: false, reason: EXCLUSION_REASONS.dependency }

  const key = `${image}|${String(row.pathHash).toLowerCase()}`
  const selected = new Set(context.selectedKeys ?? [])
  if (!selected.has(key)) return { selectable: false, reason: EXCLUSION_REASONS.unselected }
  if (context.neverFreezeKeys && new Set(context.neverFreezeKeys).has(key)) {
    return { selectable: false, reason: EXCLUSION_REASONS.neverFreeze }
  }
  return { selectable: true, reason: null }
}

export function enumerateCandidates(rows, context = {}) {
  const selectable = []
  const excluded = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const verdict = classifyCandidate(row, context)
    if (verdict.selectable) selectable.push(row)
    else excluded.push({ pid: row?.pid, image: row?.image, reason: verdict.reason })
  }
  return { selectable, excluded, selectedCount: selectable.length, excludedCount: excluded.length }
}

/** The number of executed actions that belong to an application the user did not check. */
export function unselectedExecutions(selectedKeys, executed) {
  const selected = new Set(selectedKeys ?? [])
  return (Array.isArray(executed) ? executed : []).filter((item) => {
    const key = `${normalizeImage(item?.image)}|${String(item?.pathHash ?? '').toLowerCase()}`
    return !selected.has(key)
  }).length
}
