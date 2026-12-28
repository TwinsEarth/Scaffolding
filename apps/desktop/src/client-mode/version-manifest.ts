/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.0 version manifest as the single ordering source. Downgrades and
// duplicate versions are rejected; release state is read, never written.

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ''))
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  return 0
}

export function verifyVersionManifest(manifest = {}) {
  const entries = Array.isArray(manifest.versions) ? manifest.versions : []
  if (entries.length === 0) return { ok: false, code: 'empty-manifest' }
  const seen = new Set()
  let previous = null
  for (const entry of entries) {
    if (!parseVersion(entry)) return { ok: false, code: 'invalid-version', entry }
    if (seen.has(entry)) return { ok: false, code: 'duplicate-version', entry }
    seen.add(entry)
    if (previous !== null && compareVersions(previous, entry) !== -1) {
      return { ok: false, code: 'out-of-order', previous, entry }
    }
    previous = entry
  }
  return { ok: true, count: entries.length, latest: entries[entries.length - 1] }
}

export function assertNoDowngrade(current, next) {
  const comparison = compareVersions(current, next)
  if (comparison === null) return { ok: false, code: 'invalid-version' }
  if (comparison > 0) return { ok: false, code: 'downgrade-refused', current, next }
  return { ok: true }
}
