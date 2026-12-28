/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.1 LTS support matrix. A version outside its support window and an
// unsupported platform are refused explicitly instead of best-effort.

export const LTS_PLATFORMS = Object.freeze(['win32', 'darwin'])

export function createSupportMatrix(entries = []) {
  const versions = (Array.isArray(entries) ? entries : []).map(entry => ({
    version: String(entry.version),
    from: String(entry.from ?? ''),
    until: String(entry.until ?? ''),
    platforms: Array.isArray(entry.platforms) ? entry.platforms : [...LTS_PLATFORMS],
  }))
  return {
    lookup(version) { return versions.find(entry => entry.version === version) ?? null },
    supports(version, platform, atDate) {
      const entry = versions.find(item => item.version === version)
      if (!entry) return { ok: false, code: 'version-not-listed' }
      if (!entry.platforms.includes(platform)) return { ok: false, code: 'platform-unsupported', platform }
      const at = String(atDate ?? '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) return { ok: false, code: 'invalid-date' }
      if (entry.until && at > entry.until) return { ok: false, code: 'support-expired', until: entry.until }
      return { ok: true, version, platform, until: entry.until }
    },
    list() { return versions.map(entry => ({ ...entry, platforms: [...entry.platforms] })) },
  }
}
