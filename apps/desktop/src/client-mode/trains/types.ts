// SPDX-License-Identifier: AGPL-3.0-or-later
// Composition contract for the V2 train runtimes.
//
// Why this layer exists: the mode controller (dsh-mode.ts) owns mode switching and
// must stay readable. Each train (v2.3 … v2.9) contributes real behaviour that has
// to run on the actual control path, not only inside a test file. A train hub is
// the single place where that train's library modules are driven with real
// runtime inputs (journal, data dir, real process/heap numbers) and where their
// outcome becomes observable through status().
//
// A hub is NOT a re-export shim. It must:
//   - call the train's modules with values read from the live runtime,
//   - persist whatever the module promises to persist under ctx.dataDir,
//   - surface the module's verdict in its own status() payload,
//   - fail closed: an exception inside a hub must never abort a mode change.
// The registry enforces the last rule; the first three are enforced by each
// train's wiring test (see ci/tests/trains-*.test.mjs).

export interface TrainContext {
  /** Controller-owned data directory (userData/client-mode). */
  readonly dataDir: string
  readonly platform: string
  readonly role: string
  readonly mode: string
  readonly phase: string
  readonly helperPath: string
  readonly osBuild: number
  /** Journal entries currently on disk (suspend/priority actions). */
  readonly journalEntries: number
  readonly suspended: number
  readonly now: number
  /** Absolute path of the persisted mode file, if the runtime knows it. */
  readonly modeConfigPath: string
}

export interface TrainStatus {
  readonly ok: boolean
  readonly [key: string]: unknown
}

export interface TrainHub {
  /** Train id, e.g. 'v2.9'. */
  readonly train: string
  /** Version numbers this hub is responsible for. */
  readonly versions: readonly string[]
  /** Called from the controller's status(): must return a live, computed payload. */
  status(ctx: TrainContext): TrainStatus
  /** Called once from initialize() before the first mode switch. */
  onInitialize?(ctx: TrainContext): void | Promise<void>
  /** Called after a successful mode commit. */
  onModeChange?(mode: string, ctx: TrainContext): void
  /** Called from dispose(). */
  onDispose?(ctx: TrainContext): void
}
