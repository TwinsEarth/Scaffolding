/**
 * Frozen identifiers and limits fixed by the user's 9 confirmed decisions (2026-12-23)
 * and the v3.2.0 AgentOS design specification.
 */

/**
 * Machine value of the fifth permission preset.
 */
export const AGENT_UNIVERSE_PRESET = 'agent-universe' as const

/**
 * Display badge shared by all locales for the Agent Universe preset.
 */
export const AGENT_UNIVERSE_BADGE = 'OS' as const

/**
 * Hidden session classification marker for the system main Agent session.
 */
export const MAIN_SESSION_MARKER = 'agentos:main' as const

/**
 * Session origin used for the hidden main Agent session so normal session lists omit it.
 */
export const MAIN_SESSION_ORIGIN = 'side' as const

/**
 * Message source kind stamped on main-Agent directives to child sessions.
 */
export const MAIN_MESSAGE_SOURCE_KIND = 'agentos.main' as const

/**
 * Pinned Wengcheng plugin package name and exact version (Decision 8).
 */
export const FANG_PLUGIN_NAME = '@twinsearth/fang-dsh-plugin' as const
/**
 * FANG_PLUGIN_VERSION contract.
 */
export const FANG_PLUGIN_VERSION = '3.13.5' as const

/**
 * Pinned W2M joint-fleet plugin package name and exact version (Decision 8).
 */
export const W2M_PLUGIN_NAME = '@twinsearth/w2m-dsh-plugin' as const
/**
 * W2M_PLUGIN_VERSION contract.
 */
export const W2M_PLUGIN_VERSION = '3.10.1' as const

/**
 * Plugins explicitly excluded from Scaffold default bundles and default profiles.
 */
export const FORBIDDEN_DEFAULT_PLUGIN_NAMES = [
  '@twinsearth/timemachine-dsh-plugin',
  '@twinsearth/ai-prison-dsh-plugin',
  '@twinsearth/dsh-2xray',
  'dshmarket',
  '@twinsearth/dsh-im',
] as const

/**
 * Default model selection (R1 / Decision 1): DeepSeek Flash through official provider.
 */
export const DEFAULT_MODEL_PROVIDER = 'deepseek-official' as const
/**
 * DEFAULT_MODEL_NAME contract.
 */
export const DEFAULT_MODEL_NAME = 'deepseek-flash' as const

/**
 * Confirmed default Token budgets (Decision 1, overriding design draft 2M/200k).
 */
export const DEFAULT_DAILY_TOKEN_LIMIT = 10_000_000 as const
/**
 * DEFAULT_TASK_TOKEN_LIMIT contract.
 */
export const DEFAULT_TASK_TOKEN_LIMIT = 1_000_000 as const
/**
 * DEFAULT_OUTPUT_RESERVE_TOKENS contract.
 */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 8_192 as const

/**
 * Loop safety ceilings from design section 8 (config may tighten but never exceed).
 */
export const LOOP_LIMIT_CEILINGS = {
  maxConcurrentChildAgents: 8,
  maxConcurrentWengchengAvatars: 4,
  maxTaskSteps: 32,
  maxStepRetries: 3,
  maxExternalParallelTasks: 3,
  maxSubtaskDepth: 2,
} as const

/**
 * Loop limit shape.
 */
export interface LoopLimits {
  readonly maxConcurrentChildAgents: number
  readonly maxConcurrentWengchengAvatars: number
  readonly maxTaskSteps: number
  readonly maxStepRetries: number
  readonly maxExternalParallelTasks: number
  readonly maxSubtaskDepth: number
}

/**
 * Normalize loop limits so settings can only tighten (never widen) the authoritative ceilings.
 * @param override - partial user settings.
 * @returns loop limits within `[1, ceiling]` for every dimension.
 */
export function normalizeLoopLimits(override?: Partial<LoopLimits>): LoopLimits {
  const bound = (key: keyof LoopLimits): number => {
    const raw = override?.[key]
    const value = raw !== undefined && Number.isFinite(raw) ? Math.floor(raw) : LOOP_LIMIT_CEILINGS[key]
    return Math.max(1, Math.min(LOOP_LIMIT_CEILINGS[key], value))
  }
  return {
    maxConcurrentChildAgents: bound('maxConcurrentChildAgents'),
    maxConcurrentWengchengAvatars: bound('maxConcurrentWengchengAvatars'),
    maxTaskSteps: bound('maxTaskSteps'),
    maxStepRetries: bound('maxStepRetries'),
    maxExternalParallelTasks: bound('maxExternalParallelTasks'),
    maxSubtaskDepth: bound('maxSubtaskDepth'),
  }
}
