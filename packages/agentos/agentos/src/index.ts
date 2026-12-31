/**
 * AgentOS host plugin entry (`@deepseek-ai/dsh-agentos`).
 * Exports only Cordis plugin protocol fields (`name`, `inject`, `Config`, `apply`)
 * and type-only exports; runtime services live in `./runtime.ts`.
 * @module @deepseek-ai/dsh-agentos
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AgentOsRuntime } from './runtime.ts'
import { registerTokenPolicyRoutes } from './token-policy-http.ts'
import { registerMeshRoutes } from './mesh-http.ts'

export type { TokenPolicyHttpPayload } from './token-policy-http.ts'

/** Plugin name registered in the Cordis registry. */
export const name = 'agentos'

/** Host services required before mounting AgentOS hooks. */
export const inject = ['agents', 'sessions', 'tools', 'permissionPresets', 'sessionProjections']

/**
 * Configuration schema for the AgentOS host plugin.
 */
export interface Config {
  /** Data directory for audit, Token policy, sandboxes, TaskMesh and network state; defaults under `.scaffold/agentos`. */
  dataDir: string
  /** Master feature flag for all AgentOS capabilities (Decision 9). */
  featureMaster: boolean
  /** Stage G0 flag: red lines, audit ledger and transactional profile foundation. */
  featureG0: boolean
  /** Stage G1 flag: fifth permission preset `agent-universe` and Token intelligence hooks. */
  featureG1: boolean
  /** Stage G2 flag: session adoption, main Agent runtime and sandbox sinks. */
  featureG2: boolean
  /** Stage G3 flag: TaskMesh external rewards and AgentNet cross-user network. */
  featureG3: boolean
  /** Enable LayerFS 2.0 Agent tools on macOS (v3.3.0 Beta; Windows is not supported). */
  featureLayerFs?: boolean
  /** Enable Memory Runtime bridge (v3.4.6 Beta P0-1; default off, enabled by the AgentOS bundle). */
  featureMemoryRuntime?: boolean
  /** Context window used to cap recall at 5% occupancy. */
  memoryContextWindowTokens?: number
  /** Fixed recall token budget (further capped at 5% of the context window). */
  memoryRecallTokenBudget?: number
  /** Maximum recalled memory records per turn. */
  memoryRecallTopK?: number
  /** Periodic memory maintenance interval in milliseconds (0 disables; default 1 hour). */
  memoryMaintenanceIntervalMs?: number
  /** Maximum number of concurrently active sandboxes. */
  maxConcurrentSandboxes: number
  /** Timeout in milliseconds for session adoption and resume confirmation. */
  adoptionTimeoutMs: number
  /** Whether the mounted runtime bootstraps the local mothership node and leader lease (default true). */
  meshAutoLeader?: boolean
}

/** Schemastery schema validating `Config` with safe defaults. */
export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
  featureMaster: z.boolean().default(true),
  featureG0: z.boolean().default(true),
  featureG1: z.boolean().default(true),
  featureG2: z.boolean().default(true),
  featureG3: z.boolean().default(true),
  featureLayerFs: z.boolean().default(true),
  featureMemoryRuntime: z.boolean().default(false),
  memoryContextWindowTokens: z.number().default(128_000),
  memoryRecallTokenBudget: z.number().default(800),
  memoryRecallTopK: z.number().default(12),
  memoryMaintenanceIntervalMs: z.number().default(3_600_000),
  maxConcurrentSandboxes: z.number().default(8),
  adoptionTimeoutMs: z.number().default(15_000),
  meshAutoLeader: z.boolean().default(true),
})

const DEFAULT_CONFIG: Config = {
  dataDir: '',
  featureMaster: true,
  featureG0: true,
  featureG1: true,
  featureG2: true,
  featureG3: true,
  featureLayerFs: true,
  featureMemoryRuntime: false,
  memoryContextWindowTokens: 128_000,
  memoryRecallTokenBudget: 800,
  memoryRecallTopK: 12,
  memoryMaintenanceIntervalMs: 3_600_000,
  maxConcurrentSandboxes: 8,
  adoptionTimeoutMs: 15_000,
  meshAutoLeader: true,
}

/**
 * Mount the AgentOS host plugin on a Cordis context.
 * @param ctx - Cordis plugin context.
 * @param config - validated plugin configuration.
 * @returns promise resolving once the AgentOS runtime is mounted.
 */
export async function apply(ctx: Context, config: Config = DEFAULT_CONFIG): Promise<void> {
  const dataDir = config.dataDir !== '' ? config.dataDir : `${process.cwd()}/.scaffold/agentos`
  const runtime = new AgentOsRuntime(ctx, {
    dataDir,
    maxConcurrentSandboxes: config.maxConcurrentSandboxes,
    adoptionTimeoutMs: config.adoptionTimeoutMs,
    meshAutoLeader: config.meshAutoLeader ?? true,
    featureLayerFs: config.featureLayerFs ?? true,
    featureMemoryRuntime: config.featureMemoryRuntime ?? false,
    memoryRuntime: {
      contextWindowTokens: config.memoryContextWindowTokens ?? 128_000,
      recallTokenBudget: config.memoryRecallTokenBudget ?? 800,
      recallTopK: config.memoryRecallTopK ?? 12,
      maintenanceIntervalMs: config.memoryMaintenanceIntervalMs ?? 3_600_000,
    },
    flags: {
      master: config.featureMaster,
      G0: config.featureG0,
      G1: config.featureG1,
      G2: config.featureG2,
      G3: config.featureG3,
    },
  })
  await runtime.mount()
  registerTokenPolicyRoutes(ctx, runtime)
  registerMeshRoutes(ctx, runtime)
}
