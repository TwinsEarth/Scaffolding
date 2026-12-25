/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.6 self restorer: only undo what this operation actually wrote. If an
// external actor changed the value while Turbo was active, that value is kept
// and reported, never silently overwritten.

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function createSelfRestore() {
  const records = new Map()
  let sequence = 0

  return {
    record(change) {
      const { key, kind, original, applied } = change
      if (!key || !kind) return { ok: false, code: 'invalid-change' }
      if (original === undefined || applied === undefined) return { ok: false, code: 'missing-values' }
      sequence += 1
      records.set(String(key), { key: String(key), kind, original, applied, seq: sequence })
      return { ok: true, key: String(key), seq: sequence }
    },

    entries() {
      return [...records.values()].sort((a, b) => a.seq - b.seq)
    },

    /**
     * @param {{read:(key:string)=>any, write:(key:string,value:any)=>any}} io
     */
    async restore(io) {
      const restored = []
      const skipped = []
      const failed = []
      const entries = [...records.values()].sort((a, b) => b.seq - a.seq)

      for (const entry of entries) {
        const current = await io.read(entry.key)
        if (!sameValue(current, entry.applied)) {
          skipped.push({ key: entry.key, kind: entry.kind, reason: 'external-change', current })
          records.delete(entry.key)
          continue
        }
        try {
          await io.write(entry.key, entry.original)
          const readback = await io.read(entry.key)
          if (!sameValue(readback, entry.original)) {
            failed.push({ key: entry.key, kind: entry.kind, reason: 'readback-mismatch', readback })
            continue
          }
          restored.push({ key: entry.key, kind: entry.kind })
          records.delete(entry.key)
        } catch (error) {
          failed.push({ key: entry.key, kind: entry.kind, reason: String(error?.message ?? error) })
        }
      }

      return {
        ok: failed.length === 0,
        restored,
        skipped,
        failed,
        pending: records.size,
        degraded: failed.length > 0 || records.size > 0,
      }
    },

    get pending() { return records.size },
  }
}
