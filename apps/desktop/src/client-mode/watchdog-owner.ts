/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.1 watchdog single ownership. A restarted main process must re-use the
// live owner id instead of starting a second watchdog, and an orphaned owner
// record must be detectable.
//
// This is ownership state, not an external process: it does not survive the
// main process by itself. The external supervisor is a separate limitation
// (docs/DSH-MODE-V2-V2.4-SEMANTICS.md).

export const WATCHDOG_OWNER_SCOPE = 'in-process-ownership'

export function createWatchdogOwnership(options = {}) {
  const now = options.now ?? Date.now
  let owner = null
  let lastSeenAt = null

  return {
    scope: WATCHDOG_OWNER_SCOPE,
    survivesMainExit: false,
    acquire(ownerId) {
      if (owner !== null) return { ok: false, code: 'already-owned', owner }
      owner = String(ownerId)
      lastSeenAt = now()
      return { ok: true, owner }
    },
    touch(ownerId) {
      if (owner !== String(ownerId)) return { ok: false, code: 'not-owner' }
      lastSeenAt = now()
      return { ok: true }
    },
    release(ownerId) {
      if (owner !== String(ownerId)) return { ok: false, code: 'not-owner' }
      owner = null
      lastSeenAt = null
      return { ok: true }
    },
    /** A restarted main uses the same owner id and does not spawn a second Watchdog. */
    onMainRestart(ownerId) {
      if (owner === String(ownerId)) { lastSeenAt = now(); return { ok: true, reused: true } }
      return this.acquire(ownerId)
    },
    orphaned(graceMs = 30_000) {
      if (owner === null || lastSeenAt === null) return { orphaned: false, reason: 'no-owner' }
      if (now() - lastSeenAt > graceMs) return { orphaned: true, owner, ageMs: now() - lastSeenAt }
      return { orphaned: false, reason: 'recent-contact' }
    },
    get currentOwner() { return owner },
  }
}
