/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.7 own-service SCM pause/resume. Only services this product owns and
// that explicitly declare pause support; system services are refused even if
// they appear in a request.

export const SYSTEM_SERVICE_BLOCKLIST = ['svchost', 'lsass', 'services', 'winlogon', 'csrss', 'smss', 'wininit']

export function createServiceController(declared = []) {
  const registry = new Map()
  for (const item of Array.isArray(declared) ? declared : []) {
    registry.set(String(item.name).toLowerCase(), {
      name: String(item.name),
      own: item.own === true,
      supportsPause: item.supportsPause === true,
    })
  }

  function resolve(name) {
    const key = String(name ?? '').toLowerCase()
    if (SYSTEM_SERVICE_BLOCKLIST.includes(key)) return { ok: false, code: 'system-service-refused' }
    const entry = registry.get(key)
    if (!entry) return { ok: false, code: 'unknown-service' }
    if (!entry.own) return { ok: false, code: 'not-own-service' }
    if (!entry.supportsPause) return { ok: false, code: 'pause-unsupported' }
    return { ok: true, service: entry }
  }

  return {
    planPause(name) {
      const resolved = resolve(name)
      if (!resolved.ok) return resolved
      return { ok: true, service: resolved.service.name, next: 'pausing', rollback: 'start' }
    },
    applyPause(name, readback) {
      const resolved = resolve(name)
      if (!resolved.ok) return resolved
      if (readback !== 'paused') return { ok: false, code: 'readback-mismatch', readback: readback ?? 'unknown' }
      return { ok: true, service: resolved.service.name, state: 'paused' }
    },
    planResume(name) {
      const resolved = resolve(name)
      if (!resolved.ok) return resolved
      return { ok: true, service: resolved.service.name, next: 'running' }
    },
    list() { return [...registry.values()].map(item => ({ ...item })) },
  }
}
