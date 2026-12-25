/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.4 evidence bundle export. A bundle is a manifest plus hashes plus an
// explicit NOT_RUN list; a bundle without reproducible commands is rejected.

import { createHash } from 'node:crypto'

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function buildEvidenceBundle(input = {}) {
  const files = Array.isArray(input.files) ? input.files : []
  const commands = Array.isArray(input.commands) ? input.commands : []
  if (commands.length === 0) return { ok: false, code: 'missing-commands' }
  const entries = files.map(file => ({
    name: String(file.name),
    sha256: sha256(file.content ?? ''),
    bytes: Buffer.byteLength(String(file.content ?? ''), 'utf8'),
  }))
  const manifest = {
    createdAt: input.createdAt ?? new Date().toISOString(),
    platform: input.platform ?? 'unknown',
    versions: Array.isArray(input.versions) ? input.versions : [],
    entries,
    commands: commands.map(String),
    notRun: Array.isArray(input.notRun) ? input.notRun.map(String) : [],
  }
  return { ok: true, manifest, manifestSha256: sha256(JSON.stringify(manifest)) }
}

export function verifyEvidenceBundle(bundle = {}) {
  if (!bundle.ok || !bundle.manifest) return { ok: false, code: 'invalid-bundle' }
  const recomputed = sha256(JSON.stringify(bundle.manifest))
  if (recomputed !== bundle.manifestSha256) return { ok: false, code: 'manifest-hash-mismatch' }
  return { ok: true, entries: bundle.manifest.entries.length, notRun: bundle.manifest.notRun.length }
}
