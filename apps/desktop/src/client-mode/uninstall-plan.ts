/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.3 uninstall cleanliness. User data is preserved unless deletion is
// explicitly requested; leftovers are reported, never silently removed.

export const UNINSTALL_AREAS = Object.freeze({
  program: { remove: true, requiresConfirm: false },
  cache: { remove: true, requiresConfirm: false },
  logs: { remove: false, requiresConfirm: true },
  userData: { remove: false, requiresConfirm: true },
  restorePoint: { remove: false, requiresConfirm: true },
})

export function planUninstall(input = {}) {
  const removeConfirmed = new Set(Array.isArray(input.confirmed) ? input.confirmed : [])
  const plan = []
  const blocked = []
  for (const [area, rule] of Object.entries(UNINSTALL_AREAS)) {
    if (!rule.remove && !removeConfirmed.has(area)) {
      plan.push({ area, action: 'keep' })
      continue
    }
    if (rule.requiresConfirm && !removeConfirmed.has(area)) {
      blocked.push({ area, reason: 'confirmation-required' })
      plan.push({ area, action: 'keep' })
      continue
    }
    plan.push({ area, action: 'remove' })
  }
  return { ok: blocked.length === 0, plan, blocked }
}

export function scanLeftovers(paths = [], known = []) {
  const knownSet = new Set((Array.isArray(known) ? known : []).map(String))
  const leftovers = (Array.isArray(paths) ? paths : []).map(String).filter(path => !knownSet.has(path))
  return { leftovers, clean: leftovers.length === 0 }
}
