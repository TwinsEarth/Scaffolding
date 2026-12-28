/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.2 config migration. A backup is taken before any write, migration is
// idempotent, and a failed step rolls back to the backup.

export const CONFIG_SCHEMA_VERSION = 2

export function createConfigStore(initial = {}) {
  let data = { ...initial }
  let schemaVersion = Number(initial.schemaVersion ?? 1)
  let backup = null

  return {
    read() { return { ...data, schemaVersion } },
    backupNow() { backup = { data: { ...data }, schemaVersion }; return { ok: true, at: Date.now() } },
    migrate() {
      if (schemaVersion >= CONFIG_SCHEMA_VERSION) return { ok: true, alreadyCurrent: true, schemaVersion }
      if (!backup) return { ok: false, code: 'backup-required' }
      const next = { ...data }
      if (next.legacyMode !== undefined && next.mode === undefined) {
        next.mode = next.legacyMode
        delete next.legacyMode
      }
      if (next.mode !== undefined && !['standard', 'performance', 'hibernate'].includes(next.mode)) {
        return { ok: false, code: 'invalid-mode', mode: next.mode, rolledBack: this.rollback() }
      }
      data = next
      schemaVersion = CONFIG_SCHEMA_VERSION
      return { ok: true, schemaVersion }
    },
    rollback() {
      if (!backup) return { ok: false, code: 'no-backup' }
      data = { ...backup.data }
      schemaVersion = backup.schemaVersion
      return { ok: true, schemaVersion }
    },
    get schemaVersion() { return schemaVersion },
  }
}
