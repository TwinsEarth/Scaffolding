/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, no-unused-vars, typescript/no-unnecessary-boolean-literal-compare -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/require-await -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4 train hub — Watchdog 与崩溃/断电恢复.
//
// v2.4.0–v2.4.6 / v2.4.8 / v2.4.9 are wired directly in dsh-mode.ts (watchdog
// heartbeat, ownership, journal replay, stale-entry classification, degraded
// workbench, recovery matrix). v2.4.7 (fault-injection) had no entry point at
// all: its matrix could only ever run inside a test. Here it runs on the live
// journal the controller already owns, through the same journal-v2 codec the
// controller uses for real recovery.
//
// Honesty rules kept from the module itself: these are SIMULATIONS of failure
// classes. Nothing here claims a real power loss was observed, and the payload
// says `simulated:true` all the way up to status().

import fs from 'node:fs'
import path from 'node:path'

import { packJournal, unpackJournal } from '../journal-v2.ts'
import { FAULT_SCENARIOS, simulateFault, describeFaultMatrix } from '../fault-injection.ts'
import type { TrainContext, TrainHub, TrainStatus } from './types.ts'

export const V24_VERSIONS = [
  'v2.4.0', 'v2.4.1', 'v2.4.2', 'v2.4.3', 'v2.4.4',
  'v2.4.5', 'v2.4.6', 'v2.4.7', 'v2.4.8', 'v2.4.9',
] as const

const JOURNAL_NAMES = ['dsh-mode-journal.json', 'dsh-mode-journal.json.wal']

function parse(text) {
  try { return { ok: true, value: JSON.parse(text) } } catch (error) { return { ok: false, code: 'json-invalid' } }
}

/** Adopt journal bytes exactly the way the controller's recovery path does. */
function adopt(text) {
  const parsed = parse(text)
  if (parsed.ok !== true) return { phase: 'degraded', entries: 0, code: 'json-invalid' }
  const unpacked = unpackJournal(parsed.value)
  if (unpacked?.ok !== true) return { phase: 'degraded', entries: 0, code: unpacked?.code ?? 'journal-unreadable' }
  return { phase: 'standard', entries: unpacked.entries.length, code: null, dropped: unpacked.dropped ?? 0 }
}

/**
 * The journal content the faults are injected into. A real journal on disk wins;
 * otherwise the entries are derived from the live count so a fresh install still
 * exercises the codec instead of skipping the check.
 */
function seedJournal(ctx) {
  for (const name of JOURNAL_NAMES) {
    const file = path.join(ctx.dataDir, name)
    try {
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8')
        if (text.trim().length > 0) return { text, source: name }
      }
    } catch (_unreadableJournal) { /* unreadable falls through to the derived journal */ }
  }
  const entries = []
  for (let index = 0; index < Math.max(1, Math.min(8, ctx.journalEntries || 1)); index += 1) {
    entries.push({ pid: 1000 + index, action: 'suspend', startTicks: index, image: `derived-${index}.exe`, phase: 'idle' })
  }
  return { text: JSON.stringify(packJournal(entries)), source: 'derived-from-context' }
}

export function createV24Hub() {
  let lastRun = null

  async function runMatrix(ctx) {
    const seed = seedJournal(ctx)
    const known = parse(seed.text)
    const knownEntries = known.ok === true && Array.isArray(known.value?.entries) ? known.value.entries : []

    const handlers = {
      // A WAL that survived the power loss is adopted on boot: standard.
      'vm-power-loss': async () => ({ ...adopt(seed.text), adoptedFrom: 'wal' }),
      // Main process killed: journal replay is the recovery path.
      'force-kill': async () => ({ ...adopt(seed.text), adoptedFrom: 'journal-replay' }),
      // Torn tail: the truncated file must be REFUSED, and recovery must adopt the
      // last complete snapshot instead of trusting the partial record.
      'torn-write': async () => {
        const cut = Math.max(1, Math.floor(seed.text.length / 2))
        const torn = adopt(seed.text.slice(0, cut))
        const repaired = adopt(JSON.stringify(packJournal(knownEntries)))
        return {
          phase: repaired.phase === 'standard' ? 'standard' : torn.phase,
          entries: repaired.entries,
          tornRefused: torn.phase === 'degraded',
          tornCode: torn.code ?? null,
        }
      },
      // Bytes that are not a journal: degraded with evidence, never "fine".
      'journal-corrupt': async () => adopt('\u0000\u0000not-a-journal'),
    }

    const results = []
    for (const fault of FAULT_SCENARIOS) {
      const result = await simulateFault(fault, handlers)
      results.push({ ...result, seed: seed.source })
    }
    const evidence = { simulated: true, at: ctx.now, seed: seed.source, results }
    try {
      fs.writeFileSync(path.join(ctx.dataDir, 'v24-fault-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    } catch (_evidenceWriteFailed) { /* evidence writing must not break the matrix */ }
    return { results, matrix: describeFaultMatrix(results), simulated: true, seed: seed.source, at: ctx.now, seedEntries: knownEntries.length }
  }

  return {
    train: 'v2.4',
    versions: V24_VERSIONS,
    async onInitialize(ctx) { lastRun = await runMatrix(ctx) },
    status(ctx) {
      if (!lastRun) {
        return { ok: false, code: 'fault-matrix-not-run', versions: V24_VERSIONS, scenarios: FAULT_SCENARIOS, simulated: true }
      }
      const failing = lastRun.results.filter(item => item.ok !== true).map(item => item.fault)
      return {
        ok: failing.length === 0,
        versions: V24_VERSIONS,
        faultMatrix: {
          simulated: lastRun.simulated,
          seed: lastRun.seed,
          seedEntries: lastRun.seedEntries,
          results: lastRun.results.map(item => ({
            fault: item.fault,
            ok: item.ok === true,
            code: item.code ?? null,
            phase: item.outcome?.phase ?? null,
            expectedPhase: item.expected?.finalPhase ?? null,
            tornRefused: item.outcome?.tornRefused ?? null,
          })),
          failing,
          text: lastRun.matrix,
        },
        journalEntriesSeen: ctx.journalEntries,
      }
    },
    onModeChange(mode, ctx) {
      // A committed mode change is the natural boundary to re-run the matrix on
      // the journal the controller just wrote.
      void runMatrix({ ...ctx, mode }).then((run) => { lastRun = run }).catch(() => { /* keep the previous matrix */ })
    },
  }
}
