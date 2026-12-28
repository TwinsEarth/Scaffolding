import { isRecord } from './hash.ts'

/**
 * Staged rollout feature flags converging inside v3.2.0 (Decision 9).
 */
export interface FeatureFlags {
  /** Master switch: false disables every AgentOS capability. */
  readonly master: boolean
  /** G0: default bundle, transactional migration, Flash default profile checks. */
  readonly G0: boolean
  /** G1: fifth permission preset, Token intelligence middleware, UI bindings. */
  readonly G1: boolean
  /** G2: main agent runtime, session adoption, TaskMesh, sandbox adapters. */
  readonly G2: boolean
  /** G3: W2M fleet collaboration and cross-user AgentNet. */
  readonly G3: boolean
}

/**
 * Effective (cumulative) stage enablement: disabling an earlier stage disables downstream stages.
 */
export interface EffectiveStageFlags {
  readonly G0: boolean
  readonly G1: boolean
  readonly G2: boolean
  readonly G3: boolean
}

/**
 * Default rollout flags: code paths available for staged verification; cross-user network still needs explicit consent.
 */
export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  master: true,
  G0: true,
  G1: true,
  G2: true,
  G3: true,
}

function flagOn(value: unknown): boolean {
  return value === true
}

/**
 * Compute cumulative stage flags (`G1` requires `G0`, `G2` requires `G1`, etc.).
 * @param flags - configured feature flags.
 * @returns effective stage flags.
 */
export function effectiveStageFlags(flags: FeatureFlags): EffectiveStageFlags {
  const master = flagOn(flags.master)
  const G0 = master && flagOn(flags.G0)
  const G1 = G0 && flagOn(flags.G1)
  const G2 = G1 && flagOn(flags.G2)
  const G3 = G2 && flagOn(flags.G3)
  return { G0, G1, G2, G3 }
}

/**
 * Check whether one named rollout stage is effectively enabled.
 * @param flags - configured feature flags.
 * @param stage - stage name.
 * @returns true only when that stage and all prerequisite stages are enabled.
 */
export function stageEnabled(flags: FeatureFlags, stage: 'G0' | 'G1' | 'G2' | 'G3'): boolean {
  return effectiveStageFlags(flags)[stage]
}

/**
 * Parse a partial user/config override over default feature flags.
 * @param input - unknown config value.
 * @returns validated feature flags.
 */
export function parseFeatureFlags(input: unknown): FeatureFlags {
  if (input === undefined) return DEFAULT_FEATURE_FLAGS
  if (!isRecord(input)) return { ...DEFAULT_FEATURE_FLAGS, master: false }
  const flag = (key: keyof FeatureFlags, fallback: boolean): boolean => {
    const value = input[key]
    return typeof value === 'boolean' ? value : fallback
  }
  return {
    master: flag('master', DEFAULT_FEATURE_FLAGS.master),
    G0: flag('G0', DEFAULT_FEATURE_FLAGS.G0),
    G1: flag('G1', DEFAULT_FEATURE_FLAGS.G1),
    G2: flag('G2', DEFAULT_FEATURE_FLAGS.G2),
    G3: flag('G3', DEFAULT_FEATURE_FLAGS.G3),
  }
}
