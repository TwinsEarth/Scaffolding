import { z as zod } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { MAIN_SESSION_MARKER } from '@deepseek-ai/dsh-agentos-core'
import type { UniverseState, UniverseView } from './types.ts'

const statusSchema = zod.enum(['unadopted', 'pending_adopt', 'active', 'paused', 'leaving', 'resuming', 'resume_failed'])

const budgetSchema = zod.object({
  dailyLimit: zod.number().int().positive(),
  taskLimit: zod.number().int().positive(),
}).strict()

const stateSchema: zod.ZodType<UniverseState> = zod.object({
  status: statusSchema,
  adoptionId: zod.string().nullable(),
  mainAgentId: zod.string().nullable(),
  missionId: zod.string().nullable(),
  tokenBudget: budgetSchema.nullable(),
  resumeError: zod.string().nullable(),
  revision: zod.number().int().nonnegative(),
}).strict()

const viewSchema: zod.ZodType<UniverseView> = zod.object({
  status: statusSchema,
  adoptionId: zod.string().optional(),
  mainAgentId: zod.string().optional(),
  missionId: zod.string().optional(),
  tokenBudget: budgetSchema.optional(),
  resumeError: zod.string().optional(),
}).strict()

/**
  * Empty `universe` projection state. Fresh and forked sessions start unadopted: inherited `universe/adopt` events never
  * auto-activate a forked session.
 * @returns initial state.
 */
export function initialUniverseState(): UniverseState {
  return {
    status: 'unadopted',
    adoptionId: null,
    mainAgentId: null,
    missionId: null,
    tokenBudget: null,
    resumeError: null,
    revision: 0,
  }
}

/**
  * Pure whole-value fold for Universe status events. Events carrying a revision lower than (or equal to with identical content) the
  * current state return the exact same state reference to suppress projection churn.
 * @param state - previous state.
 * @param event - committed session event.
 * @returns next state (same reference when unrelated or stale).
 */
export function foldUniverseEvent(state: UniverseState, event: SessionEvent): UniverseState {
  if (event.type === 'agentos/main') {
    if (event.data.marker !== MAIN_SESSION_MARKER) return state
    return state.revision === 0 ? { ...state, revision: 1 } : state
  }
  if (event.type !== 'universe/status' && event.type !== 'universe/leave' && event.type !== 'universe/adopt') {
    return state
  }
  const data = event.data
  if (data.revision < state.revision) return state

  if (event.type === 'universe/leave') {
    if (event.data.revision === state.revision && state.status === 'unadopted' && state.adoptionId === null) {
      return state
    }
    return {
      ...state,
      status: 'unadopted',
      adoptionId: null,
      missionId: null,
      resumeError: null,
      revision: event.data.revision,
    }
  }

  if (event.type === 'universe/adopt') {
    if (
      event.data.revision === state.revision
      && state.adoptionId === event.data.adoptionId
      && state.status === 'pending_adopt'
    ) {
      return state
    }
    return {
      ...state,
      status: 'pending_adopt',
      adoptionId: event.data.adoptionId,
      mainAgentId: event.data.mainAgentId,
      revision: event.data.revision,
    }
  }

  let missionId: string | null = event.data.missionId === undefined ? state.missionId : event.data.missionId
  if (missionId === '') missionId = null
  const next: UniverseState = {
    status: event.data.status,
    adoptionId: event.data.status === 'unadopted' ? null : event.data.adoptionId,
    mainAgentId: event.data.mainAgentId ?? state.mainAgentId,
    missionId,
    tokenBudget: event.data.tokenBudget ?? state.tokenBudget,
    resumeError: event.data.resumeError ?? null,
    revision: event.data.revision,
  }
  if (event.data.revision === state.revision && JSON.stringify(next) === JSON.stringify(state)) return state
  return next
}

/**
 * Convert internal fold state to the client wire view (undefined keys omitted).
 * @param state - fold state.
 * @returns client `universe` view.
 */
export function toUniverseView(state: UniverseState): UniverseView {
  return {
    status: state.status,
    ...(state.adoptionId !== null ? { adoptionId: state.adoptionId } : {}),
    ...(state.mainAgentId !== null ? { mainAgentId: state.mainAgentId } : {}),
    ...(state.missionId !== null ? { missionId: state.missionId } : {}),
    ...(state.tokenBudget !== null ? { tokenBudget: state.tokenBudget } : {}),
    ...(state.resumeError !== null ? { resumeError: state.resumeError } : {}),
  }
}

/**
  * Build the independent `universe` session projection definition (`stateVersion: 1`). Does not touch or alter the `permissions`
  * projection (`stateVersion: 2`).
 * @returns projection definition ready for `ctx.sessionProjections.register`.
 */
export function createUniverseProjectionDefinition(): Omit<ProjectionDefinition<'universe', UniverseState>, 'wire'> & {
  wire: NonNullable<ProjectionDefinition<'universe', UniverseState>['wire']>
} {
  let lastJson = ''
  let lastView: UniverseView | undefined
  return {
    key: 'universe',
    stateVersion: 1,
    stateSchema,
    init: () => initialUniverseState(),
    apply: foldUniverseEvent,
    wire: {
      viewSchema,
      view: (state: UniverseState): UniverseView => {
        const serialized = JSON.stringify(toUniverseView(state))
        if (serialized !== lastJson || lastView === undefined) {
          lastJson = serialized
          lastView = toUniverseView(state)
        }
        return lastView
      },
    },
  }
}
