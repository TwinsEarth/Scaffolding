/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.5 startup Journal replay. Entries are replayed in reverse order, marked
// complete per operation, and the process always boots back to standard mode.

export function replayJournal(entries, options = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter(entry => entry && entry.phase !== 'completed')
  const reversed = [...list].reverse()
  const replayed = []
  const skipped = []
  const seenOperations = new Set()

  for (const entry of reversed) {
    const key = `${entry?.pid}|${entry?.startTicks}|${entry?.action ?? 'suspend'}`
    if (seenOperations.has(key)) { skipped.push({ ...entry, reason: 'already-replayed-in-this-run' }); continue }
    seenOperations.add(key)
    replayed.push(entry)
  }

  return {
    ok: true,
    bootMode: 'standard',
    replayed,
    skipped,
    order: reversed.map(entry => entry?.pid),
    completed: replayed.map(entry => ({ ...entry, phase: 'completed' })),
    budgetMs: Number(options.budgetMs ?? 30_000),
  }
}

export function isReplayIdempotent(previous, next) {
  const key = entry => `${entry?.pid}|${entry?.startTicks}|${entry?.action ?? 'suspend'}`
  const a = new Set((previous ?? []).map(key))
  const b = new Set((next ?? []).map(key))
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}
