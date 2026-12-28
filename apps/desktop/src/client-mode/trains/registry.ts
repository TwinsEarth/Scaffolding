// SPDX-License-Identifier: AGPL-3.0-or-later
// Train runtime registry: the single composition point between the mode
// controller and the per-train hubs.
//
// Failure isolation is the point of this file. A hub that throws is recorded as
// { ok: false, error } and the mode controller keeps working — the UI must never
// lose mode switching because a secondary train subsystem is unhappy.

import type { TrainContext, TrainHub, TrainStatus } from './types.ts'
import { createV23Hub } from './v23.ts'
import { createV24Hub } from './v24.ts'
import { createV25Hub } from './v25.ts'
import { createV26Hub } from './v26.ts'
import { createV27Hub } from './v27.ts'
import { createV28Hub } from './v28.ts'
import { createV29Hub } from './v29.ts'

export type { TrainContext, TrainHub, TrainStatus } from './types.ts'

export interface TrainRuntime {
  readonly hubs: readonly TrainHub[]
  status(ctx: TrainContext): Record<string, TrainStatus>
  initialize(ctx: TrainContext): Promise<void>
  modeChanged(mode: string, ctx: TrainContext): void
  dispose(ctx: TrainContext): void
}

function codeOf(error: unknown): string {
  const value = error as { code?: unknown; message?: unknown } | null
  const code = value?.code ?? value?.message ?? error
  return String(code).slice(0, 120)
}

export function createTrainRuntime(overrides: readonly TrainHub[] = []): TrainRuntime {
  const hubs: TrainHub[] = overrides.length > 0
    ? [...overrides]
    : [createV23Hub(), createV24Hub(), createV25Hub(), createV26Hub(), createV27Hub(), createV28Hub(), createV29Hub()]

  return {
    hubs,
    status(ctx) {
      const out: Record<string, TrainStatus> = {}
      for (const hub of hubs) {
        try {
          out[hub.train] = hub.status(ctx)
        } catch (error) {
          out[hub.train] = { ok: false, error: codeOf(error), versions: hub.versions }
        }
      }
      return out
    },
    async initialize(ctx) {
      for (const hub of hubs) {
        if (!hub.onInitialize) continue
        try {
          await hub.onInitialize(ctx)
        } catch (_initFailed) {
          // status() reports the failure; initialization must not block a mode switch
        }
      }
    },
    modeChanged(mode, ctx) {
      for (const hub of hubs) {
        if (!hub.onModeChange) continue
        try {
          hub.onModeChange(mode, ctx)
        } catch (_modeChangeFailed) {
          // A failed mode-change hook must not block the switch; status() reports it.
        }
      }
    },
    dispose(ctx) {
      for (const hub of hubs) {
        if (!hub.onDispose) continue
        try {
          hub.onDispose(ctx)
        } catch (_disposeFailed) {
          // A failed dispose hook must not abort teardown; status() reports it.
        }
      }
    },
  }
}
