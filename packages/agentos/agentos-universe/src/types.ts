import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AuditLedger, FeatureFlags, LoopLimits } from '@deepseek-ai/dsh-agentos-core'
import type { TokenIntelligence, TokenBudgetPlan } from '@deepseek-ai/dsh-agentos-token'
import type { UniversePolicyGate } from '@deepseek-ai/dsh-agentos-policy'
import type { SandboxManager } from '@deepseek-ai/dsh-agentos-sandbox'
import type { TaskMesh, TaskEnvelope, TaskResult } from '@deepseek-ai/dsh-agentos-task-mesh'
import type { AgentNet } from '@deepseek-ai/dsh-agentos-network'

/**
 * Token budget snapshot persisted on session events and projections.
 */
export interface UniverseTokenBudget {
  readonly dailyLimit: number
  readonly taskLimit: number
}

/**
 * Universe takeover lifecycle states (never silently falls back to workspace-write on failure).
 */
export type UniverseStatus =
  | 'unadopted'
  | 'pending_adopt'
  | 'active'
  | 'paused'
  | 'leaving'
  | 'resuming'
  | 'resume_failed'

/**
 * Internal whole-value state folded by the `universe` session projection.
 */
export interface UniverseState {
  readonly status: UniverseStatus
  readonly adoptionId: string | null
  readonly mainAgentId: string | null
  readonly missionId: string | null
  readonly tokenBudget: UniverseTokenBudget | null
  readonly resumeError: string | null
  readonly revision: number
}

/**
 * Client-visible `universe` projection view.
 */
export interface UniverseView {
  readonly status: UniverseStatus
  readonly adoptionId?: string | undefined
  readonly mainAgentId?: string | undefined
  readonly missionId?: string | undefined
  readonly tokenBudget?: UniverseTokenBudget | undefined
  readonly resumeError?: string | undefined
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records durable Universe takeover identity and lineage after all admission
     * checks and `agent.whenIdle()` have passed; log-only (never model surface).
     */
    'universe/adopt': {
      adoptionId: string
      mainAgentId: string
      role: 'child' | 'main'
      policyVersion: string
      revision: number
      parentSessionId?: string
    }
    /**
     * Records explicit exit from the Agent Universe while preserving all prior
     * session and audit logs; log-only.
     */
    'universe/leave': {
      adoptionId: string
      reason: string
      revision: number
    }
    /**
     * Whole-value Universe status snapshot carrying monotonic `revision` so
     * fold transitions are pure and idempotent; log-only.
     */
    'universe/status': {
      adoptionId: string
      status: 'unadopted' | 'pending_adopt' | 'active' | 'paused' | 'leaving' | 'resuming' | 'resume_failed'
      revision: number
      mainAgentId?: string
      missionId?: string
      tokenBudget?: { dailyLimit: number; taskLimit: number }
      resumeError?: string
    }
    /**
     * Second of three identity markers for the hidden main Agent session
     * (`origin: 'side'` and SQLite `mainSessionId` are the other two); log-only.
     */
    'agentos/main': {
      marker: string
      adoptionId: string
      revision: number
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Current Universe takeover state and budget summary for the session. */
    universe: UniverseView
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Directive authored by the Universe main Agent for a specific child adoption. */
    'agentos.main': {
      kind: 'agentos.main'
      mainSessionId: string
      adoptionId: string
      targetSessionId?: string
    }
    /** User input forwarded from a child session up to the Universe main Agent. */
    'agentos.child-input': {
      kind: 'agentos.child-input'
      fromSessionId: string
      adoptionId: string
    }
  }
}

/**
 * A persisted or in-memory adoption record.
 */
export interface AdoptionRecord {
  readonly sessionId: string
  readonly adoptionId: string
  readonly role: 'child' | 'main'
  readonly status: UniverseStatus
  readonly mainSessionId: string | undefined
  readonly parentSessionId: string | undefined
  readonly policyVersion: string
  readonly tokenBudget: UniverseTokenBudget | null
  readonly missionId: string | undefined
  readonly revision: number
  readonly resumeError: string | undefined
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Mission lifecycle states from design section 5.
 */
export type MissionState =
  | 'draft'
  | 'planning'
  | 'running'
  | 'waiting'
  | 'reviewing'
  | 'completed'
  | 'blocked_user'
  | 'failed'
  | 'cancelled'

/**
 * Exact nine-field Mission step audit payload (section 11.2).
 */
export interface MissionStepAudit {
  readonly missionId: string
  readonly taskId: string
  readonly step: number
  readonly actionKind: string
  readonly model: string
  readonly budgetBefore: number
  readonly budgetAfter: number
  readonly policyDecision: string
  readonly toolCallId: string
  readonly resultDigest: string
}

/**
 * Deterministic retrospective generated when a Mission reaches a terminal state.
 */
export interface MissionRetrospective {
  readonly missionId: string
  readonly finalState: 'completed' | 'failed' | 'cancelled'
  readonly stepCount: number
  readonly totalBudgetConsumed: number
  readonly actionKinds: string[]
  readonly summary: string
  readonly generatedAt: string
}

/**
 * Persisted Mission record.
 */
export interface MissionRecord {
  readonly missionId: string
  readonly sessionId: string
  readonly state: MissionState
  readonly title: string
  readonly goal: string
  readonly tokenPlan: TokenBudgetPlan
  readonly steps: MissionStepAudit[]
  readonly retrospective: MissionRetrospective | null
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Host capability bridge injected by the Cordis plugin or a test harness.
 */
export interface UniverseHostBridge {
  /** Append a log-only session event to a live Session. */
  appendEvent?(sessionId: string, type: string, data: Record<string, unknown>): void
  /** Create the hidden main Agent session with `origin: 'side'` and no `agentPreset`, returning its ids. */
  createMainAgent?(input: {
    marker: string
    cwd: string
    setupMarker: (agentSessionId: string) => void
  }): Promise<{ sessionId: string; agentId: string }>
  /** Create a new child Agent session (never auto-adopted silently; entered into Universe explicitly afterwards). */
  createChildSession?(input: { cwd: string; title: string }): Promise<{ sessionId: string }>
  /** Resolve when the target session's live Agent becomes idle (honoring optional abort signal). */
  whenAgentIdle?(sessionId: string, signal: AbortSignal): Promise<void>
  /** Forward non-main child input messages to the main Agent session. */
  forwardChildInputToMain?(input: { mainSessionId: string; fromSessionId: string; adoptionId: string; texts: string[] }): void
  /** Deliver a main-Agent directive message into a child session (carries `agentos.main` source). */
  deliverMainDirective?(input: { targetSessionId: string; text: string; adoptionId: string; mainSessionId: string }): void
  /** Read log events for a session (only invoked after cross-session ACL passes). */
  readSessionEvents?(sessionId: string, limit?: number): Promise<readonly unknown[]> | readonly unknown[]
  /** Host user-approval prompt for a G2 action; resolves `{ approved: true }` only on explicit human approval. */
  requestUserConfirmation?(input: { kind: string; summary: string; details: Record<string, unknown> }): Promise<{ approved: boolean }>
  /** Read cwd of a live session. */
  getSessionCwd?(sessionId: string): string | undefined
  /** Explicit user-initiated leave callback to restore session permission preset to `workspace-write`. */
  onExplicitLeave?(sessionId: string): void
}

/**
 * Options for constructing import('./universe.ts').UniverseController.
 */
export interface UniverseControllerOptions {
  readonly dataDir: string
  readonly cwd: string
  readonly audit: AuditLedger
  readonly tokens: TokenIntelligence
  readonly policy: UniversePolicyGate
  readonly sandbox: SandboxManager
  readonly mesh: TaskMesh
  readonly network: AgentNet
  readonly flags?: FeatureFlags
  readonly health?: () => { ok: boolean; detail?: string }
  readonly now?: () => number
  readonly host?: UniverseHostBridge
  readonly limits?: Partial<LoopLimits>
  readonly adoptionTimeoutMs?: number
  readonly w2m?: import('./w2m.ts').W2mAdapterOptions | undefined
}

/**
 * Routed message view used by the pure pre-step router.
 */
export interface RoutedMessage {
  readonly source?: unknown
  readonly text?: string
  readonly raw?: unknown
}

/**
 * Pure pre-step routing decision (host maps to `PreStepDecision`).
 */
export type PreStepRoute<T> =
  | { readonly action: 'next' }
  | { readonly action: 'reject'; readonly reason: string }
  | {
    readonly action: 'route'
    readonly enterMessages: readonly T[]
    readonly forwardTexts: readonly string[]
  }

/**
 * Caller identity supplied by the tool wrapper (never trusted from model args).
 */
export interface ToolCallerContext {
  readonly callerSessionId: string
  readonly invocationId: string
  readonly toolCallId?: string
}

/**
 * Pure tool specification for the 27 main-Agent-only tools.
 */
export interface AgentOsToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly requiredStage: 'G0' | 'G1' | 'G2' | 'G3'
  readonly execute: (args: Record<string, unknown>, caller: ToolCallerContext) => Promise<Record<string, unknown>>
}

export type { SessionId, TaskEnvelope, TaskResult }
