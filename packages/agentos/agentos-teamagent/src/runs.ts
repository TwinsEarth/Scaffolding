/**
 * TeamAgent SOP run engine: node scheduling, retries, failure/rollback edges,
 * objective gates, artifacts, human gates, sub-SOPs, permissions, pause/resume
 * and controlled takeover.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/runs
 */

import { randomUUID } from 'node:crypto'
import { isAgentOsError, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import {
  createTeamArtifact,
  type TeamArtifact,
  type TeamArtifactVersion,
  type TeamToolTrace,
  type TeamUsage,
} from './artifacts.ts'
import type { TeamApproval, TeamApprovalDecisionInput, TeamApprovalStore } from './approvals.ts'
import type { TeamDirectory } from './directory.ts'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import type { TeamExecutorDefinition, TeamExecutorRegistry, TeamResolvedExecutorCommand } from './executors.ts'
import { TeamStateFile } from './io.ts'
import type { TeamPermissionGuard, TeamPermissionMode } from './permissions.ts'
import {
  priceExecutorUsage,
  SimulatedTeamExecutorPort,
  SimulatedTeamPreviewPort,
  SimulatedTeamScriptPort,
  type TeamExecutorPort,
  type TeamExecutorRequest,
  type TeamExecutorResult,
  type TeamPortArtifact,
  type TeamPreviewPort,
  type TeamPreviewResult,
  type TeamScriptPort,
  type TeamScriptResult,
} from './ports.ts'
import type { TeamArtifactContract, TeamRoleDefinition, TeamRoleLibrary } from './roles.ts'
import type { TeamSandboxManager } from './sandbox.ts'
import type { TeamSopDesigner, TeamSopEdge, TeamSopNode, TeamSopDefinition } from './sop.ts'
import type { TeamWorker, TeamWorkerRegistry } from './workers.ts'

/** Default model used when a role does not override one. */
export const DEFAULT_TEAM_RUN_MODEL = 'deepseek-chat'

/** Lifecycle status of a SOP run. */
export type TeamSopRunStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'taken_over'

/** Lifecycle status of one SOP node in a run. */
export type TeamSopNodeStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'skipped'
  | 'cancelled'
  | 'failed'

/** One execution attempt of a node. */
export interface TeamNodeAttempt {
  /** Monotonic attempt number across the run. */
  readonly attempt: number
  /** Start time. */
  readonly startedAt: string
  /** End time. */
  readonly finishedAt: string
  /** Whether the attempt succeeded. */
  readonly ok: boolean
  /** Short summary. */
  readonly summary: string
  /** Captured log output. */
  readonly output: string
  /** Optional process exit code. */
  readonly exitCode?: number | undefined
  /** Optional failure reason. */
  readonly error?: string | undefined
  /** Worker identifier when executed on a registered worker. */
  readonly workerId?: string | undefined
  /** Model used for pricing this attempt. */
  readonly model?: string | undefined
  /** Tool call trace. */
  readonly toolCalls: readonly TeamToolTrace[]
  /** Priced usage for this attempt. */
  readonly usage: TeamUsage
  /** Artifact slot names produced by this attempt. */
  readonly artifactNames: readonly string[]
}

/** Mutable-through-copy node state stored inside a run. */
export interface TeamNodeState {
  /** SOP node identifier. */
  readonly nodeId: string
  /** Current node status. */
  readonly status: TeamSopNodeStatus
  /** Attempt history. */
  readonly attempts: readonly TeamNodeAttempt[]
  /** First start time of the current execution cycle. */
  readonly startedAt?: string | undefined
  /** Completion time of the current execution cycle. */
  readonly finishedAt?: string | undefined
  /** Pending approval identifier when waiting on a human gate or permission check. */
  readonly approvalId?: string | undefined
  /** Child run identifier for sub-SOP nodes. */
  readonly childRunId?: string | undefined
  /** Whether a permission approval already granted this node in this run. */
  readonly permissionGranted?: boolean | undefined
  /** Supplemental context from an approved human gate. */
  readonly gateContext?: string | undefined
  /** Last error message. */
  readonly lastError?: string | undefined
  /** Latest artifact slot names produced by this node. */
  readonly producedArtifactNames: readonly string[]
}

/** Durable SOP run record. */
export interface TeamSopRun {
  /** Run identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** SOP identifier. */
  readonly sopId: string
  /** SOP version pinned for the run. */
  readonly sopVersion: number
  /** SOP digest when available. */
  readonly sopDigest?: string | undefined
  /** Originating shared conversation. */
  readonly conversationId?: string | undefined
  /** Bound workspace sandbox identifier. */
  readonly workspaceId?: string | undefined
  /** Requirement identifier for end-to-end delivery tracking. */
  readonly requirementId?: string | undefined
  /** Requirement text. */
  readonly input: string
  /** Additional context. */
  readonly context?: string | undefined
  /** Structured parameters. */
  readonly params?: Readonly<Record<string, string>> | undefined
  /** Initiating actor. */
  readonly actorId: string
  /** Permission mode inherited from the conversation. */
  readonly permissionMode?: TeamPermissionMode | undefined
  /** Run status. */
  readonly status: TeamSopRunStatus
  /** Status before pause, used to restore accurately. */
  readonly pausedFrom?: 'running' | 'waiting_approval' | undefined
  /** Immutable SOP definition snapshot. */
  readonly sop: TeamSopDefinition
  /** Role snapshots resolved when the run started. */
  readonly roleSnapshots: Readonly<Record<string, TeamRoleDefinition>>
  /** Optional run-level executor/model/MCP/Skill overrides inherited from chat or schedules. */
  readonly overrides?: TeamRunOverrides | undefined
  /** Node states in definition order. */
  readonly nodes: readonly TeamNodeState[]
  /** Latest artifact per slot name. */
  readonly artifacts: readonly TeamArtifact[]
  /** Full artifact version history. */
  readonly artifactHistory: readonly TeamArtifactVersion[]
  /** Failure/rollback counters keyed by node id. */
  readonly rollbacks: Readonly<Record<string, number>>
  /** Parent run linkage for sub-SOP runs. */
  readonly parentRun?: { readonly runId: string; readonly nodeId: string } | undefined
  /** Creation time. */
  readonly createdAt: string
  /** Last mutation time. */
  readonly updatedAt: string
  /** Finalization time. */
  readonly finishedAt?: string | undefined
  /** Terminal error message. */
  readonly error?: string | undefined
  /** Actor who took over the run. */
  readonly takenOverBy?: string | undefined
}

/** Run-level overrides applied to every agent role snapshot. */
export interface TeamRunOverrides {
  /** Executor identifier override. */
  readonly executorId?: string
  /** Model identifier override. */
  readonly model?: string
  /** Extra MCP tools granted for the run. */
  readonly mcpTools?: readonly string[]
  /** Extra Skills granted for the run. */
  readonly skills?: readonly string[]
}

/** Input to start a SOP run. */
export interface TeamRunStartInput {
  /** Project identifier. */
  readonly projectId: string
  /** SOP identifier. */
  readonly sopId: string
  /** Optional exact published version. */
  readonly sopVersion?: number
  /** Originating shared conversation. */
  readonly conversationId?: string
  /** Bound workspace sandbox identifier. */
  readonly workspaceId?: string
  /** Requirement identifier. */
  readonly requirementId?: string
  /** Requirement text. */
  readonly input: string
  /** Additional context. */
  readonly context?: string
  /** Structured parameters. */
  readonly params?: Record<string, string>
  /** Initiating actor. */
  readonly actorId: string
  /** Optional permission mode inherited from the conversation. */
  readonly permissionMode?: TeamPermissionMode
  /** Optional executor override for all agent roles. */
  readonly executorId?: string
  /** Optional model override for all agent roles. */
  readonly model?: string
  /** Optional extra MCP tools granted to roles. */
  readonly mcpTools?: readonly string[]
  /** Optional extra Skills granted to roles. */
  readonly skills?: readonly string[]
}

/** Run list filters. */
export interface TeamRunListFilter {
  /** Optional project filter. */
  readonly projectId?: string
  /** Optional status filter. */
  readonly status?: TeamSopRunStatus
  /** Optional conversation filter. */
  readonly conversationId?: string
  /** Optional requirement filter. */
  readonly requirementId?: string
}

/** Result of resolving an approval through the run engine. */
export interface TeamApprovalResolution {
  /** Resolved approval record. */
  readonly approval: TeamApproval
  /** Run owning the approval, after any resumed advancement. */
  readonly run?: TeamSopRun
}

/** Engine construction options. */
export interface TeamRunEngineOptions {
  /** Team directory used for membership and role authorization. */
  readonly directory: TeamDirectory
  /** SOP designer/registry. */
  readonly sops: TeamSopDesigner
  /** Role library. */
  readonly roles: TeamRoleLibrary
  /** Executor registry. */
  readonly executors: TeamExecutorRegistry
  /** Workspace manager for script execution and snapshots. */
  readonly workspaces?: TeamSandboxManager
  /** Optional worker registry. */
  readonly workers?: TeamWorkerRegistry
  /** Approval store for gates and permission checks. */
  readonly approvals: TeamApprovalStore
  /** Executor adapter port; defaults to offline simulator. */
  readonly executorPort?: TeamExecutorPort
  /** Script runner port; omitted falls back to workspace execution or simulator. */
  readonly scriptPort?: TeamScriptPort
  /** Preview builder port; defaults to offline simulator. */
  readonly previewPort?: TeamPreviewPort
  /** Permission guard used when runs carry a permission mode. */
  readonly permissionGuard?: TeamPermissionGuard
  /** Shared host audit ledger. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
  /** Maximum node executions per advance call (loop guard). */
  readonly maxStepsPerAdvance?: number
  /** Maximum failure-edge rollbacks per node. */
  readonly maxRollbacksPerNode?: number
  /** Resolve configured role/approver names into concrete member identifiers. */
  readonly resolveApprovers?: (projectId: string, approvers: readonly string[]) => readonly string[]
}

const TERMINAL_STATUSES: readonly TeamSopRunStatus[] = ['succeeded', 'failed', 'cancelled', 'taken_over']
const ZERO_USAGE: TeamUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isTerminal(status: TeamSopRunStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

function normalizeParams(value: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value ?? {})) {
    out[requireText(key, 'run.params.key')] = raw
  }
  return out
}

function zeroCounter(): TeamUsage {
  return { ...ZERO_USAGE }
}

/**
 * Deterministic, audit-backed SOP run engine with durable JSON state.
 */
export class TeamSopRunEngine {
  private readonly state: TeamStateFile<{ items: TeamSopRun[] }>
  private readonly directory: TeamDirectory
  private readonly sops: TeamSopDesigner
  private readonly roles: TeamRoleLibrary
  private readonly executors: TeamExecutorRegistry
  private readonly workspaces: TeamSandboxManager | undefined
  private readonly workers: TeamWorkerRegistry | undefined
  private readonly approvals: TeamApprovalStore
  private readonly executorPort: TeamExecutorPort
  private readonly scriptPort: TeamScriptPort | undefined
  private readonly previewPort: TeamPreviewPort
  private readonly permissionGuard: TeamPermissionGuard | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly maxStepsPerAdvance: number
  private readonly maxRollbacksPerNode: number
  private readonly resolveApprovers: ((projectId: string, approvers: readonly string[]) => readonly string[]) | undefined
  private readonly simulatedScript = new SimulatedTeamScriptPort()
  private items: TeamSopRun[]

  /**
   * Open the run engine.
   * @param filePath - JSON state file path.
   * @param options - collaborator ports and registries.
   */
  constructor(filePath: string, options: TeamRunEngineOptions) {
    this.state = new TeamStateFile(filePath, 'teamagent.runs', () => ({ items: [] }))
    this.directory = options.directory
    this.sops = options.sops
    this.roles = options.roles
    this.executors = options.executors
    this.workspaces = options.workspaces
    this.workers = options.workers
    this.approvals = options.approvals
    this.executorPort = options.executorPort ?? new SimulatedTeamExecutorPort()
    this.scriptPort = options.scriptPort
    this.previewPort = options.previewPort ?? new SimulatedTeamPreviewPort()
    this.permissionGuard = options.permissionGuard
    this.audit = options.audit
    this.now = options.now ?? Date.now
    this.maxStepsPerAdvance = options.maxStepsPerAdvance ?? 80
    this.maxRollbacksPerNode = options.maxRollbacksPerNode ?? 3
    this.resolveApprovers = options.resolveApprovers
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
  }

  /**
   * Create and advance a new SOP run until it finishes or waits for human input.
   * @param input - run start input.
   * @returns latest run snapshot.
   */
  async start(input: TeamRunStartInput): Promise<TeamSopRun> {
    const projectId = requireText(input.projectId, 'run.projectId')
    const sopId = requireText(input.sopId, 'run.sopId')
    const requirement = requireText(input.input, 'run.input')
    const actorId = requireText(input.actorId, 'run.actorId')
    this.directory.requireCapability(projectId, actorId, 'run')
    const sop = this.sops.resolvePublished(sopId, input.sopVersion)
    const roleSnapshots = this.buildRoleSnapshots(sop)
    const overrides = this.normalizeOverrides(input)
    this.applyOverrides(roleSnapshots, overrides)
    const stamp = new Date(this.now()).toISOString()
    const id = `run_${randomUUID()}`
    const run: TeamSopRun = {
      id,
      projectId,
      sopId: sop.id,
      sopVersion: sop.version,
      ...(sop.digest !== undefined ? { sopDigest: sop.digest } : {}),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
      input: requirement,
      ...(input.context !== undefined ? { context: input.context } : {}),
      ...(input.params !== undefined ? { params: normalizeParams(input.params) } : {}),
      actorId,
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      status: 'running',
      sop,
      roleSnapshots,
      ...(overrides !== undefined ? { overrides } : {}),
      nodes: sop.nodes.map(node => ({ nodeId: node.id, status: 'pending', attempts: [], producedArtifactNames: [] })),
      artifacts: [],
      artifactHistory: [],
      rollbacks: {},
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.items.push(run)
    this.persist()
    this.audit?.append('teamagent.run.start', {
      runId: id,
      projectId,
      sopId: sop.id,
      sopVersion: sop.version,
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      requirementId: input.requirementId,
      actorId,
    }, actorId)
    return this.advanceInternal(id)
  }

  /**
   * Get one run by identifier.
   * @param runId - run identifier.
   * @returns run snapshot.
   */
  get(runId: string): TeamSopRun {
    const found = this.items.find(item => item.id === runId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `运行不存在：${runId}`, { runId })
    return found
  }

  /**
   * List runs matching an optional filter, newest first.
   * @param filter - optional filters.
   * @returns matching runs.
   */
  list(filter: TeamRunListFilter = {}): readonly TeamSopRun[] {
    return this.items
      .filter((run) => {
        if (filter.projectId !== undefined && run.projectId !== filter.projectId) return false
        if (filter.status !== undefined && run.status !== filter.status) return false
        if (filter.conversationId !== undefined && run.conversationId !== filter.conversationId) return false
        if (filter.requirementId !== undefined && run.requirementId !== filter.requirementId) return false
        return true
      })
      .slice()
      .reverse()
  }

  /**
   * Advance a run until it completes or blocks on a gate.
   * @param runId - run identifier.
   * @returns latest run snapshot after sub-SOP parent synchronization.
   */
  async advance(runId: string): Promise<TeamSopRun> {
    const run = await this.advanceInternal(runId)
    await this.syncParent(runId)
    return this.get(run.id)
  }

  /**
   * Pause a running or waiting run without losing its state.
   * @param runId - run identifier.
   * @param actorId - actor pausing the run.
   * @returns paused run.
   */
  pause(runId: string, actorId: string): TeamSopRun {
    const run = this.get(runId)
    if (run.status !== 'running' && run.status !== 'waiting_approval') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `运行当前状态不可暂停：${run.status}`, { runId })
    }
    const pausedFrom: 'running' | 'waiting_approval' = run.status === 'running' ? 'running' : 'waiting_approval'
    const stamp = new Date(this.now()).toISOString()
    const next: TeamSopRun = { ...run, status: 'paused', pausedFrom, updatedAt: stamp }
    this.saveRun(next)
    this.audit?.append('teamagent.run.pause', { runId, actorId, pausedFrom }, requireText(actorId, 'run.actorId'))
    return next
  }

  /**
   * Resume a paused run and continue advancement.
   * @param runId - run identifier.
   * @param actorId - actor resuming the run.
   * @returns advanced run.
   */
  async resume(runId: string, actorId: string): Promise<TeamSopRun> {
    const run = this.get(runId)
    if (run.status !== 'paused') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `运行当前状态不可恢复：${run.status}`, { runId })
    }
    const actor = requireText(actorId, 'run.actorId')
    const restoredFrom = run.pausedFrom ?? 'running'
    if (restoredFrom === 'waiting_approval') {
      const waitingPending = run.nodes.some((node) => {
        if (node.status !== 'waiting_approval' || node.approvalId === undefined) return false
        const approval = this.approvals.get(node.approvalId)
        return approval.status === 'pending'
      })
      if (waitingPending) {
        const restored: TeamSopRun = { ...run, status: 'waiting_approval', pausedFrom: undefined, updatedAt: new Date(this.now()).toISOString() }
        this.saveRun(restored)
        this.audit?.append('teamagent.run.resume', { runId, actorId: actor, restored: 'waiting_approval' }, actor)
        return restored
      }
    }
    const next: TeamSopRun = { ...run, status: 'running', pausedFrom: undefined, updatedAt: new Date(this.now()).toISOString() }
    this.saveRun(next)
    this.audit?.append('teamagent.run.resume', { runId, actorId: actor }, actor)
    return this.advance(runId)
  }

  /**
   * Terminate the remaining pipeline and hand the workspace outcomes to the actor.
   * @param runId - run identifier.
   * @param actorId - actor taking over.
   * @returns taken-over run.
   */
  takeover(runId: string, actorId: string): TeamSopRun {
    const run = this.get(runId)
    if (isTerminal(run.status)) {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `运行已结束，无法接管：${run.status}`, { runId })
    }
    const actor = requireText(actorId, 'run.actorId')
    this.cancelPendingApprovals(runId, actor)
    const stamp = new Date(this.now()).toISOString()
    const next: TeamSopRun = {
      ...run,
      status: 'taken_over',
      takenOverBy: actor,
      pausedFrom: undefined,
      finishedAt: stamp,
      updatedAt: stamp,
      nodes: run.nodes.map((node) => {
        if (node.status === 'pending' || node.status === 'running' || node.status === 'waiting_approval') {
          return { ...node, status: 'skipped', approvalId: undefined, finishedAt: stamp }
        }
        return node
      }),
    }
    this.saveRun(next)
    this.audit?.append('teamagent.run.takeover', { runId, actorId: actor, workspaceId: run.workspaceId }, actor)
    return next
  }

  /**
   * Cancel an active run and all its pending approvals.
   * @param runId - run identifier.
   * @param actorId - actor cancelling the run.
   * @param reason - optional cancellation reason.
   * @returns cancelled run.
   */
  cancel(runId: string, actorId: string, reason?: string): TeamSopRun {
    const run = this.get(runId)
    if (isTerminal(run.status)) {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `运行已结束，无法取消：${run.status}`, { runId })
    }
    const actor = requireText(actorId, 'run.actorId')
    this.cancelPendingApprovals(runId, actor)
    const stamp = new Date(this.now()).toISOString()
    const next: TeamSopRun = {
      ...run,
      status: 'cancelled',
      pausedFrom: undefined,
      finishedAt: stamp,
      updatedAt: stamp,
      ...(reason !== undefined ? { error: reason } : {}),
      nodes: run.nodes.map((node) => {
        if (node.status === 'pending' || node.status === 'running' || node.status === 'waiting_approval') {
          return { ...node, status: 'cancelled', approvalId: undefined, finishedAt: stamp }
        }
        return node
      }),
    }
    this.saveRun(next)
    this.audit?.append('teamagent.run.cancel', { runId, actorId: actor, reason }, actor)
    return next
  }

  /**
   * Resolve a pending approval and advance the owning run accordingly.
   * @param approvalId - approval identifier.
   * @param input - approver decision.
   * @returns resolved approval and owning run snapshot.
   */
  async decideApproval(approvalId: string, input: TeamApprovalDecisionInput): Promise<TeamApprovalResolution> {
    const approval = this.approvals.get(approvalId)
    if (approval.runId === undefined) {
      const decided = this.approvals.decide(approvalId, input)
      return { approval: decided }
    }
    const run = this.get(approval.runId)
    const node = run.nodes.find(item => item.approvalId === approvalId)
    if (node === undefined) {
      const decided = this.approvals.decide(approvalId, input)
      return { approval: decided, run: this.get(run.id) }
    }
    if (approval.kind === 'human_gate' && input.action === 'request_changes') {
      const spec = this.nodeSpec(run, node.nodeId)
      if (this.rollbackTarget(run, node.nodeId) === undefined) {
        failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `人工门节点 ${node.nodeId} 没有配置回退边，无法打回重做`, { runId: run.id, nodeId: node.nodeId })
      }
      if (spec === undefined) failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `运行快照缺少节点 ${node.nodeId}`, { runId: run.id })
    }
    const decided = this.approvals.decide(approvalId, input)
    const decision = decided.decision
    if (decision === undefined) failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `审批缺少决定记录：${approvalId}`, { approvalId })
    const wasPaused = run.status === 'paused'
    const stamp = new Date(this.now()).toISOString()
    if (decision.action === 'approve') {
      if (approval.kind === 'permission') {
        let updated = this.updateNode(run, node.nodeId, current => ({
          ...current,
          status: 'pending',
          approvalId: undefined,
          permissionGranted: true,
          lastError: undefined,
        }))
        updated = {
          ...updated,
          status: wasPaused ? 'paused' : 'running',
          pausedFrom: wasPaused ? 'running' : undefined,
          updatedAt: stamp,
        }
        this.saveRun(updated)
        this.audit?.append('teamagent.permission.approved', { approvalId, runId: run.id, nodeId: node.nodeId, actorId: decision.actorId }, decision.actorId)
      } else {
        let updated = this.updateNode(run, node.nodeId, current => ({
          ...current,
          status: 'succeeded',
          approvalId: undefined,
          finishedAt: stamp,
          gateContext: decision.context ?? decision.comment,
          lastError: undefined,
        }))
        updated = {
          ...updated,
          status: wasPaused ? 'paused' : 'running',
          pausedFrom: wasPaused ? 'running' : undefined,
          updatedAt: stamp,
        }
        this.saveRun(updated)
        this.audit?.append('teamagent.gate.approved', {
          approvalId,
          runId: run.id,
          nodeId: node.nodeId,
          actorId: decision.actorId,
          contextProvided: decision.context !== undefined || decision.comment.length > 0,
        }, decision.actorId)
      }
    } else if (decision.action === 'reject') {
      const message = `审批被拒绝：${decision.comment}`
      let updated = this.updateNode(run, node.nodeId, current => ({
        ...current,
        status: 'failed',
        approvalId: undefined,
        finishedAt: stamp,
        lastError: message,
      }))
      updated = {
        ...updated,
        status: 'failed',
        error: message,
        finishedAt: stamp,
        pausedFrom: undefined,
        updatedAt: stamp,
      }
      this.saveRun(updated)
      this.cancelPendingApprovals(run.id, decision.actorId)
      this.audit?.append('teamagent.gate.rejected', { approvalId, runId: run.id, nodeId: node.nodeId, actorId: decision.actorId }, decision.actorId)
    } else if (approval.kind === 'human_gate') {
      const target = this.rollbackTarget(run, node.nodeId)
      if (target === undefined) failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `人工门节点 ${node.nodeId} 没有配置回退边`, { runId: run.id })
      const count = (run.rollbacks[node.nodeId] ?? 0) + 1
      if (count > this.maxRollbacksPerNode) {
        failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `人工门回退次数超过上限：${node.nodeId}`, { runId: run.id, nodeId: node.nodeId })
      }
      let updated = this.resetForRollback(run, target)
      updated = this.updateNode(updated, node.nodeId, current => ({
        ...current,
        status: 'pending',
        approvalId: undefined,
        gateContext: undefined,
        lastError: `人工门打回：${decision.comment}`,
        finishedAt: undefined,
      }))
      updated = {
        ...updated,
        status: wasPaused ? 'paused' : 'running',
        pausedFrom: wasPaused ? 'running' : undefined,
        rollbacks: { ...updated.rollbacks, [node.nodeId]: count },
        updatedAt: stamp,
      }
      this.saveRun(updated)
      this.audit?.append('teamagent.gate.request_changes', {
        approvalId,
        runId: run.id,
        nodeId: node.nodeId,
        target,
        actorId: decision.actorId,
        rollbackCount: count,
      }, decision.actorId)
    } else {
      const message = `权限审批要求补充调整：${decision.comment}`
      let updated = this.updateNode(run, node.nodeId, current => ({
        ...current,
        status: 'failed',
        approvalId: undefined,
        finishedAt: stamp,
        lastError: message,
      }))
      updated = { ...updated, status: 'failed', error: message, finishedAt: stamp, pausedFrom: undefined, updatedAt: stamp }
      this.saveRun(updated)
      this.cancelPendingApprovals(run.id, decision.actorId)
      this.audit?.append('teamagent.permission.rejected', { approvalId, runId: run.id, nodeId: node.nodeId, actorId: decision.actorId }, decision.actorId)
      return { approval: decided, run: this.get(run.id) }
    }
    if (!wasPaused) {
      await this.advance(run.id)
    } else {
      await this.syncParent(run.id)
    }
    return { approval: decided, run: this.get(run.id) }
  }

  private async advanceInternal(runId: string): Promise<TeamSopRun> {
    for (let step = 0; step < this.maxStepsPerAdvance; step += 1) {
      let run = this.get(runId)
      if (run.status === 'pending') {
        run = this.saveRun({ ...run, status: 'running', updatedAt: new Date(this.now()).toISOString() })
      }
      if (run.status !== 'running') return run
      const ready = this.findReadyNode(run)
      if (ready === undefined) {
        const waiting = run.nodes.find(node => node.status === 'waiting_approval')
        if (waiting !== undefined) {
          return this.saveRun({ ...run, status: 'waiting_approval', updatedAt: new Date(this.now()).toISOString() })
        }
        const allDone = run.nodes.every(node => node.status === 'succeeded' || node.status === 'skipped')
        if (allDone) return this.finalizeRun(run, 'succeeded')
        const blocked = run.nodes
          .filter(node => node.status !== 'succeeded' && node.status !== 'skipped')
          .map(node => `${node.nodeId}:${node.status}`)
          .join(', ')
        return this.finalizeRun(run, 'failed', `存在无法满足依赖的节点：${blocked}`)
      }
      const spec = this.nodeSpec(run, ready.nodeId)
      if (spec === undefined) {
        return this.finalizeRun(run, 'failed', `运行快照缺少节点定义：${ready.nodeId}`)
      }
      run = this.updateNode(run, ready.nodeId, node => ({
        ...node,
        status: 'running',
        startedAt: node.startedAt ?? new Date(this.now()).toISOString(),
        lastError: undefined,
      }))
      run = { ...run, updatedAt: new Date(this.now()).toISOString() }
      this.saveRun(run)
      await this.executeNode(run.id, spec)
    }
    const run = this.get(runId)
    return this.finalizeRun(run, 'failed', `单次推进超过 ${this.maxStepsPerAdvance} 步，疑似回退循环`)
  }

  private async executeNode(runId: string, spec: TeamSopNode): Promise<void> {
    if (spec.type === 'agent') {
      await this.executeAgentNode(runId, spec)
      return
    }
    if (spec.type === 'script') {
      await this.executeScriptNode(runId, spec)
      return
    }
    if (spec.type === 'preview') {
      await this.executePreviewNode(runId, spec)
      return
    }
    if (spec.type === 'human_gate') {
      this.executeHumanGate(runId, spec)
      return
    }
    await this.executeSubSopNode(runId, spec)
  }

  private async executeAgentNode(runId: string, spec: TeamSopNode): Promise<void> {
    let run = this.get(runId)
    const allowed = await this.ensurePermission(runId, spec, `edit code: ${spec.name} ${spec.instruction ?? ''}`)
    if (!allowed) return
    const role = spec.roleId !== undefined ? run.roleSnapshots[spec.roleId] : undefined
    if (role === undefined) {
      this.routeFailure(this.get(runId), spec.id, spec, `角色快照缺失：${spec.roleId ?? '(none)'}`)
      return
    }
    if (!this.executors.has(role.executorId)) {
      this.routeFailure(this.get(runId), spec.id, spec, `执行器不可用：${role.executorId}`)
      return
    }
    const maxAttempts = spec.retryLimit + 1
    const model = role.model ?? DEFAULT_TEAM_RUN_MODEL
    let lastError = ''
    for (let cycleAttempt = 1; cycleAttempt <= maxAttempts; cycleAttempt += 1) {
      run = this.get(runId)
      const current = this.nodeOf(run, spec.id)
      const startedAt = new Date(this.now()).toISOString()
      run = this.updateNode(run, spec.id, node => ({ ...node, status: 'running', startedAt: node.startedAt ?? startedAt }))
      this.saveRun(run)
      const inputs = this.collectInputs(run, spec)
      const instruction = this.buildInstruction(run, spec, role, inputs)
      let executorDef: TeamExecutorDefinition
      let resolved: TeamResolvedExecutorCommand
      let result: TeamExecutorResult = { ok: false, summary: '执行器未执行', output: '', artifacts: [] }
      const workerState = this.acquireWorker()
      try {
        try {
          executorDef = this.executors.get(role.executorId)
          resolved = this.executors.resolveCommand(role.executorId, instruction)
        } catch (error) {
          lastError = errorMessage(error)
          result = {
            ok: false,
            summary: '执行器不可用',
            output: '',
            artifacts: [],
            error: lastError,
          }
          const finishedAt = new Date(this.now()).toISOString()
          run = this.get(runId)
          const failureAttempt: TeamNodeAttempt = {
            attempt: current.attempts.length + 1,
            startedAt,
            finishedAt,
            ok: false,
            summary: result.summary,
            output: '',
            error: lastError,
            model,
            ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
            toolCalls: [],
            usage: zeroCounter(),
            artifactNames: [],
          }
          run = this.updateNode(run, spec.id, node => ({ ...node, status: 'pending', lastError, attempts: [...node.attempts, failureAttempt] }))
          run = { ...run, updatedAt: finishedAt }
          this.saveRun(run)
          this.audit?.append('teamagent.node.attempt_failed', { runId, nodeId: spec.id, attempt: failureAttempt.attempt, error: lastError }, run.actorId)
          continue
        }
        if (workerState.error !== undefined) {
          result = { ok: false, summary: '无可用执行机', output: '', artifacts: [], error: workerState.error }
        } else {
          const request: TeamExecutorRequest = {
            runId,
            nodeId: spec.id,
            projectId: run.projectId,
            ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
            role,
            executor: executorDef,
            resolvedCommand: resolved,
            model: role.model ?? DEFAULT_TEAM_RUN_MODEL,
            instruction,
            inputs,
            artifactContracts: spec.produces,
            ...(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : {}),
            ...(run.permissionMode !== undefined ? { permissionMode: run.permissionMode } : {}),
          }
          try {
            result = await this.executorPort.execute(request)
          } catch (error) {
            result = { ok: false, summary: '执行器异常', output: '', artifacts: [], error: errorMessage(error) }
          }
        }
      } finally {
        this.releaseWorker(workerState.worker)
      }
      const finishedAt = new Date(this.now()).toISOString()
      const usage = priceExecutorUsage(model, result.usage)
      let failureReason = ''
      if (!result.ok) {
        failureReason = result.error ?? (result.summary.length > 0 ? result.summary : `退出码 ${result.exitCode ?? 1}`)
      } else {
        for (const contract of spec.produces) {
          if (!contract.required) continue
          if (!result.artifacts.some(item => item.name === contract.name)) {
            failureReason = `缺少必需产物：${contract.name}`
            break
          }
        }
      }
      const toolCalls = result.toolCalls ?? []
      if (failureReason.length === 0) {
        run = this.get(runId)
        const applied = this.applyArtifacts(run, spec, result.artifacts, role.id, finishedAt)
        run = applied.run
        const successAttempt: TeamNodeAttempt = {
          attempt: this.nodeOf(run, spec.id).attempts.length + 1,
          startedAt,
          finishedAt,
          ok: true,
          summary: result.summary,
          output: result.output,
          ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
          ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
          model,
          toolCalls,
          usage,
          artifactNames: applied.names,
        }
        run = this.updateNode(run, spec.id, node => ({
          ...node,
          status: 'succeeded',
          finishedAt,
          approvalId: undefined,
          lastError: undefined,
          attempts: [...node.attempts, successAttempt],
          producedArtifactNames: [...new Set([...node.producedArtifactNames, ...applied.names])],
        }))
        run = { ...run, updatedAt: finishedAt }
        this.saveRun(run)
        this.audit?.append('teamagent.node.succeed', {
          runId,
          nodeId: spec.id,
          roleId: role.id,
          executorId: role.executorId,
          model,
          attempt: successAttempt.attempt,
          workerId: workerState.worker?.id,
        }, run.actorId)
        return
      }
      lastError = failureReason
      run = this.get(runId)
      const failureAttempt: TeamNodeAttempt = {
        attempt: this.nodeOf(run, spec.id).attempts.length + 1,
        startedAt,
        finishedAt,
        ok: false,
        summary: result.summary,
        output: result.output,
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        error: failureReason,
        ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
        model,
        toolCalls,
        usage,
        artifactNames: [],
      }
      run = this.updateNode(run, spec.id, node => ({
        ...node,
        status: 'pending',
        lastError,
        attempts: [...node.attempts, failureAttempt],
      }))
      run = { ...run, updatedAt: finishedAt }
      this.saveRun(run)
      this.audit?.append('teamagent.node.attempt_failed', {
        runId,
        nodeId: spec.id,
        attempt: failureAttempt.attempt,
        error: failureReason,
        exitCode: result.exitCode,
      }, run.actorId)
    }
    this.routeFailure(this.get(runId), spec.id, spec, lastError.length > 0 ? lastError : '节点执行失败')
  }

  private async executeScriptNode(runId: string, spec: TeamSopNode): Promise<void> {
    const allowed = await this.ensurePermission(runId, spec, `run command: ${spec.script ?? ''}`)
    if (!allowed) return
    const maxAttempts = spec.retryLimit + 1
    let lastError = ''
    for (let cycleAttempt = 1; cycleAttempt <= maxAttempts; cycleAttempt += 1) {
      let run = this.get(runId)
      const startedAt = new Date(this.now()).toISOString()
      run = this.updateNode(run, spec.id, node => ({ ...node, status: 'running', startedAt: node.startedAt ?? startedAt }))
      this.saveRun(run)
      const inputs = this.collectInputs(run, spec)
      const workerState = this.acquireWorker()
      let result: TeamScriptResult
      try {
        if (workerState.error !== undefined) {
          result = { exitCode: 1, stdout: '', stderr: workerState.error, timedOut: false }
        } else {
          result = await this.runScript(run, spec, inputs)
        }
      } catch (error) {
        result = { exitCode: 1, stdout: '', stderr: errorMessage(error), timedOut: false }
      } finally {
        this.releaseWorker(workerState.worker)
      }
      const finishedAt = new Date(this.now()).toISOString()
      const ok = result.exitCode === 0 && !result.timedOut
      if (ok) {
        const payloads: TeamPortArtifact[] = spec.produces.map(contract => ({
          name: contract.name,
          kind: contract.kind,
          content: `# ${contract.name}\n\n- command: \`${spec.script ?? ''}\`\n- exitCode: ${result.exitCode}\n\n## stdout\n\n${result.stdout}\n\n## stderr\n\n${result.stderr}\n`,
          summary: `exit code ${result.exitCode}`,
        }))
        const applied = this.applyArtifacts(run, spec, payloads, undefined, finishedAt)
        run = applied.run
        const attempt: TeamNodeAttempt = {
          attempt: this.nodeOf(run, spec.id).attempts.length + 1,
          startedAt,
          finishedAt,
          ok: true,
          summary: `脚本通过（exit ${result.exitCode}）`,
          output: `${result.stdout}\n${result.stderr}`.trim(),
          exitCode: result.exitCode,
          ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
          toolCalls: [{ tool: 'script', summary: `exit ${result.exitCode}`, ok: true, at: finishedAt }],
          usage: zeroCounter(),
          artifactNames: applied.names,
        }
        run = this.updateNode(run, spec.id, node => ({
          ...node,
          status: 'succeeded',
          finishedAt,
          approvalId: undefined,
          lastError: undefined,
          attempts: [...node.attempts, attempt],
          producedArtifactNames: [...new Set([...node.producedArtifactNames, ...applied.names])],
        }))
        run = { ...run, updatedAt: finishedAt }
        this.saveRun(run)
        this.audit?.append('teamagent.node.script_succeed', { runId, nodeId: spec.id, exitCode: result.exitCode, attempt: attempt.attempt }, run.actorId)
        return
      }
      lastError = result.timedOut ? `脚本执行超时：${spec.script ?? ''}` : `脚本退出码 ${result.exitCode}：${result.stderr.slice(0, 500)}`
      run = this.get(runId)
      const attempt: TeamNodeAttempt = {
        attempt: this.nodeOf(run, spec.id).attempts.length + 1,
        startedAt,
        finishedAt,
        ok: false,
        summary: result.timedOut ? '脚本超时' : `脚本失败（exit ${result.exitCode}）`,
        output: `${result.stdout}\n${result.stderr}`.trim(),
        exitCode: result.exitCode,
        error: lastError,
        ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
        toolCalls: [{ tool: 'script', summary: `exit ${result.exitCode}`, ok: false, at: finishedAt }],
        usage: zeroCounter(),
        artifactNames: [],
      }
      run = this.updateNode(run, spec.id, node => ({
        ...node,
        status: 'pending',
        lastError,
        attempts: [...node.attempts, attempt],
      }))
      run = { ...run, updatedAt: finishedAt }
      this.saveRun(run)
      this.audit?.append('teamagent.node.script_failed', { runId, nodeId: spec.id, exitCode: result.exitCode, timedOut: result.timedOut, attempt: attempt.attempt }, run.actorId)
    }
    this.routeFailure(this.get(runId), spec.id, spec, lastError.length > 0 ? lastError : '脚本节点失败')
  }

  private async runScript(run: TeamSopRun, spec: TeamSopNode, inputs: Readonly<Record<string, TeamArtifact>>): Promise<TeamScriptResult> {
    const script = spec.script ?? ''
    if (this.scriptPort !== undefined) {
      return this.scriptPort.run({
        runId: run.id,
        nodeId: spec.id,
        script,
        shell: spec.scriptShell ?? 'bash',
        ...(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : {}),
        ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        inputs,
      })
    }
    if (this.workspaces !== undefined && run.workspaceId !== undefined) {
      const result = await this.workspaces.exec(run.workspaceId, script, spec.timeoutMs)
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut }
    }
    return this.simulatedScript.run({
      runId: run.id,
      nodeId: spec.id,
      script,
      shell: spec.scriptShell ?? 'bash',
      ...(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
      inputs,
    })
  }

  private async executePreviewNode(runId: string, spec: TeamSopNode): Promise<void> {
    const allowed = await this.ensurePermission(runId, spec, `build preview: ${spec.preview?.command ?? ''}`)
    if (!allowed) return
    const maxAttempts = spec.retryLimit + 1
    let lastError = ''
    for (let cycleAttempt = 1; cycleAttempt <= maxAttempts; cycleAttempt += 1) {
      let run = this.get(runId)
      const startedAt = new Date(this.now()).toISOString()
      run = this.updateNode(run, spec.id, node => ({ ...node, status: 'running', startedAt: node.startedAt ?? startedAt }))
      this.saveRun(run)
      const inputs = this.collectInputs(run, spec)
      const workerState = this.acquireWorker()
      let result: TeamPreviewResult
      try {
        if (workerState.error !== undefined) {
          result = { ok: false, output: '', error: workerState.error }
        } else {
          result = await this.previewPort.build({
            runId,
            nodeId: spec.id,
            command: spec.preview?.command ?? '',
            inputs,
            ...(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : {}),
          })
        }
      } catch (error) {
        result = { ok: false, output: '', error: errorMessage(error) }
      } finally {
        this.releaseWorker(workerState.worker)
      }
      const finishedAt = new Date(this.now()).toISOString()
      if (result.ok) {
        const payloads: TeamPortArtifact[] = spec.produces.map(contract => ({
          name: contract.name,
          kind: contract.kind,
          content: `# ${contract.name}\n\n- command: \`${spec.preview?.command ?? ''}\`\n- url: ${result.url ?? ''}\n\n${result.output}\n`,
          summary: result.url ?? 'preview built',
        }))
        const applied = this.applyArtifacts(run, spec, payloads, undefined, finishedAt)
        run = applied.run
        const attempt: TeamNodeAttempt = {
          attempt: this.nodeOf(run, spec.id).attempts.length + 1,
          startedAt,
          finishedAt,
          ok: true,
          summary: '预览构建成功',
          output: result.output,
          ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
          toolCalls: [{ tool: 'preview', summary: result.url ?? spec.preview?.command ?? 'preview', ok: true, at: finishedAt }],
          usage: zeroCounter(),
          artifactNames: applied.names,
        }
        run = this.updateNode(run, spec.id, node => ({
          ...node,
          status: 'succeeded',
          finishedAt,
          approvalId: undefined,
          lastError: undefined,
          attempts: [...node.attempts, attempt],
          producedArtifactNames: [...new Set([...node.producedArtifactNames, ...applied.names])],
        }))
        run = { ...run, updatedAt: finishedAt }
        this.saveRun(run)
        this.audit?.append('teamagent.node.preview_succeed', { runId, nodeId: spec.id, url: result.url, attempt: attempt.attempt }, run.actorId)
        return
      }
      lastError = result.error ?? '预览构建失败'
      run = this.get(runId)
      const attempt: TeamNodeAttempt = {
        attempt: this.nodeOf(run, spec.id).attempts.length + 1,
        startedAt,
        finishedAt,
        ok: false,
        summary: '预览构建失败',
        output: result.output,
        error: lastError,
        ...(workerState.worker !== undefined ? { workerId: workerState.worker.id } : {}),
        toolCalls: [{ tool: 'preview', summary: spec.preview?.command ?? 'preview', ok: false, at: finishedAt }],
        usage: zeroCounter(),
        artifactNames: [],
      }
      run = this.updateNode(run, spec.id, node => ({ ...node, status: 'pending', lastError, attempts: [...node.attempts, attempt] }))
      run = { ...run, updatedAt: finishedAt }
      this.saveRun(run)
      this.audit?.append('teamagent.node.preview_failed', { runId, nodeId: spec.id, error: lastError, attempt: attempt.attempt }, run.actorId)
    }
    this.routeFailure(this.get(runId), spec.id, spec, lastError.length > 0 ? lastError : '预览节点失败')
  }

  private executeHumanGate(runId: string, spec: TeamSopNode): void {
    let run = this.get(runId)
    const gate = spec.gate
    if (gate === undefined) {
      this.routeFailure(run, spec.id, spec, '人工门节点缺少 gate 配置')
      return
    }
    const resolvedApprovers = this.resolveApprovers !== undefined
      ? this.resolveApprovers(run.projectId, gate.approvers)
      : gate.approvers
    const approval = this.approvals.request({
      projectId: run.projectId,
      kind: 'human_gate',
      title: gate.title,
      instructions: gate.instructions,
      approvers: resolvedApprovers,
      runId: run.id,
      nodeId: spec.id,
      ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
      requestedBy: run.actorId,
      subject: { sopId: run.sopId, sopVersion: run.sopVersion, nodeId: spec.id, input: run.input },
    })
    run = this.updateNode(run, spec.id, node => ({
      ...node,
      status: 'waiting_approval',
      approvalId: approval.id,
      lastError: undefined,
    }))
    run = { ...run, status: 'waiting_approval', updatedAt: new Date(this.now()).toISOString() }
    this.saveRun(run)
    this.audit?.append('teamagent.node.waiting_gate', {
      runId,
      nodeId: spec.id,
      approvalId: approval.id,
      approvers: gate.approvers,
    }, run.actorId)
  }

  private async executeSubSopNode(runId: string, spec: TeamSopNode): Promise<void> {
    let parent = this.get(runId)
    const ref = spec.subSop
    if (ref === undefined) {
      this.routeFailure(parent, spec.id, spec, '子 SOP 节点缺少 subSop 配置')
      return
    }
    let childSop: TeamSopDefinition
    let childRoles: Record<string, TeamRoleDefinition>
    try {
      if (ref.version !== undefined) childSop = this.sops.resolvePublished(ref.sopId, ref.version)
      else childSop = this.sops.resolvePublished(ref.sopId)
      childRoles = this.buildRoleSnapshots(childSop)
      if (parent.overrides !== undefined) this.applyOverrides(childRoles, parent.overrides)
    } catch (error) {
      this.routeFailure(parent, spec.id, spec, `子 SOP 不可用：${errorMessage(error)}`)
      return
    }
    const stamp = new Date(this.now()).toISOString()
    const inputs = this.collectInputs(parent, spec)
    const inputParts: string[] = [parent.input]
    if (spec.instruction !== undefined && spec.instruction.length > 0) inputParts.push(spec.instruction)
    for (const [name, artifact] of Object.entries(inputs)) {
      inputParts.push(`## 上游产物 ${name}\n\n${artifact.content}`)
    }
    const childId = `run_${randomUUID()}`
    const child: TeamSopRun = {
      id: childId,
      projectId: parent.projectId,
      sopId: childSop.id,
      sopVersion: childSop.version,
      ...(childSop.digest !== undefined ? { sopDigest: childSop.digest } : {}),
      ...(parent.conversationId !== undefined ? { conversationId: parent.conversationId } : {}),
      ...(parent.workspaceId !== undefined ? { workspaceId: parent.workspaceId } : {}),
      ...(parent.requirementId !== undefined ? { requirementId: parent.requirementId } : {}),
      input: inputParts.join('\n\n'),
      ...(parent.context !== undefined ? { context: parent.context } : {}),
      ...(parent.params !== undefined ? { params: parent.params } : {}),
      actorId: parent.actorId,
      ...(parent.permissionMode !== undefined ? { permissionMode: parent.permissionMode } : {}),
      status: 'pending',
      sop: childSop,
      roleSnapshots: childRoles,
      ...(parent.overrides !== undefined ? { overrides: parent.overrides } : {}),
      nodes: childSop.nodes.map(node => ({ nodeId: node.id, status: 'pending', attempts: [], producedArtifactNames: [] })),
      artifacts: [],
      artifactHistory: [],
      rollbacks: {},
      parentRun: { runId: parent.id, nodeId: spec.id },
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.items.push(child)
    this.persist()
    parent = this.updateNode(parent, spec.id, node => ({
      ...node,
      status: 'waiting_approval',
      childRunId: childId,
      approvalId: undefined,
      lastError: undefined,
    }))
    parent = { ...parent, status: 'waiting_approval', updatedAt: stamp }
    this.saveRun(parent)
    this.audit?.append('teamagent.node.sub_sop_started', { runId: parent.id, nodeId: spec.id, childRunId: childId, childSopId: childSop.id, childSopVersion: childSop.version }, parent.actorId)
    const childResult = await this.advanceInternal(childId)
    if (childResult.status === 'succeeded') {
      this.completeParentFromChild(this.get(parent.id), spec.id, childResult)
      return
    }
    if (childResult.status === 'failed' || childResult.status === 'cancelled' || childResult.status === 'taken_over') {
      this.handleChildFailure(this.get(parent.id), spec.id, childResult)
      return
    }
  }

  private async ensurePermission(runId: string, spec: TeamSopNode, operation: string): Promise<boolean> {
    const run = this.get(runId)
    const node = this.nodeOf(run, spec.id)
    if (run.permissionMode === undefined || this.permissionGuard === undefined || node.permissionGranted === true) {
      return true
    }
    const assessment = await this.permissionGuard.evaluate({
      projectId: run.projectId,
      conversationId: run.conversationId ?? `run:${run.id}`,
      actorId: run.actorId,
      operation,
      mode: run.permissionMode,
      authorized: this.directory.can(run.projectId, run.actorId, 'run'),
    })
    if (assessment.decision === 'allow') return true
    if (assessment.decision === 'deny') {
      this.routeFailure(this.get(runId), spec.id, spec, `权限拒绝：${assessment.summary}`)
      return false
    }
    let next = this.get(runId)
    const approval = this.approvals.request({
      projectId: next.projectId,
      kind: 'permission',
      title: `权限确认：${spec.name}`,
      instructions: `${assessment.summary}\n${assessment.reasons.join('; ')}`,
      runId: next.id,
      nodeId: spec.id,
      ...(next.conversationId !== undefined ? { conversationId: next.conversationId } : {}),
      requestedBy: next.actorId,
      subject: { operation, mode: next.permissionMode, risk: assessment.risk, assessmentId: assessment.id },
    })
    next = this.updateNode(next, spec.id, nodeState => ({
      ...nodeState,
      status: 'waiting_approval',
      approvalId: approval.id,
      lastError: undefined,
    }))
    next = { ...next, status: 'waiting_approval', updatedAt: new Date(this.now()).toISOString() }
    this.saveRun(next)
    this.audit?.append('teamagent.node.waiting_permission', {
      runId,
      nodeId: spec.id,
      approvalId: approval.id,
      assessmentId: assessment.id,
      risk: assessment.risk,
    }, next.actorId)
    return false
  }

  private collectInputs(run: TeamSopRun, spec: TeamSopNode): Record<string, TeamArtifact> {
    const inputs: Record<string, TeamArtifact> = {}
    for (const name of spec.consumes) {
      const artifact = run.artifacts.find(item => item.name === name)
      if (artifact !== undefined) inputs[name] = artifact
    }
    return inputs
  }

  private buildInstruction(
    run: TeamSopRun,
    spec: TeamSopNode,
    role: TeamRoleDefinition,
    inputs: Readonly<Record<string, TeamArtifact>>,
  ): string {
    const lines: string[] = []
    lines.push(`# 需求\n\n${run.input}`)
    if (run.context !== undefined && run.context.trim().length > 0) lines.push(`## 补充上下文\n\n${run.context}`)
    if (run.params !== undefined && Object.keys(run.params).length > 0) {
      lines.push(`## 参数\n\n${Object.entries(run.params).map(([key, value]) => `- ${key}: ${value}`).join('\n')}`)
    }
    lines.push(`## 当前节点\n\n${spec.name}（${spec.id}）`)
    if (spec.instruction !== undefined && spec.instruction.length > 0) lines.push(spec.instruction)
    const roleLines: string[] = [`角色：${role.name}（${role.id}）`, role.systemPrompt]
    if (role.rules.length > 0) roleLines.push(`规则：\n${role.rules.map(rule => `- ${rule}`).join('\n')}`)
    if (role.skills.length > 0) roleLines.push(`Skills：${role.skills.join(', ')}`)
    if (role.mcpTools.length > 0) roleLines.push(`MCP 工具：${role.mcpTools.join(', ')}`)
    if (role.executorId.length > 0) roleLines.push(`执行器：${role.executorId}`)
    if (role.model !== undefined) roleLines.push(`模型：${role.model}`)
    lines.push(`## 角色定义\n\n${roleLines.join('\n\n')}`)
    const inputEntries = Object.entries(inputs)
    if (inputEntries.length > 0) {
      for (const [name, artifact] of inputEntries) {
        lines.push(`## 上游产物 ${name}（${artifact.kind}）\n\n${artifact.content}`)
      }
    }
    const gateContexts = run.nodes
      .filter(node => node.status === 'succeeded' && node.gateContext !== undefined && node.gateContext.trim().length > 0)
      .map(node => `- ${node.nodeId}: ${node.gateContext ?? ''}`)
    if (gateContexts.length > 0) lines.push(`## 人工审批补充上下文\n\n${gateContexts.join('\n')}`)
    return lines.join('\n\n')
  }

  private applyArtifacts(
    run: TeamSopRun,
    spec: TeamSopNode,
    payloads: readonly TeamPortArtifact[],
    roleId: string | undefined,
    createdAt: string,
  ): { readonly run: TeamSopRun; readonly names: readonly string[] } {
    let next = run
    const names: string[] = []
    for (const contract of spec.produces) {
      const payload = payloads.find(item => item.name === contract.name)
      if (payload === undefined) continue
      const versions = next.artifactHistory.filter(item => item.name === contract.name).length
      const version = versions + 1
      const artifact = createTeamArtifact({
        name: contract.name,
        kind: contract.kind,
        content: payload.content,
        runId: next.id,
        nodeId: spec.id,
        ...(roleId !== undefined ? { roleId } : {}),
        version,
        createdAt,
        ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
      })
      const historyEntry: TeamArtifactVersion = {
        name: artifact.name,
        runId: next.id,
        nodeId: spec.id,
        version: artifact.version,
        digest: artifact.digest,
        content: artifact.content,
        createdAt,
      }
      next = {
        ...next,
        artifacts: [...next.artifacts.filter(item => item.name !== artifact.name), artifact],
        artifactHistory: [...next.artifactHistory, historyEntry],
      }
      names.push(artifact.name)
    }
    return { run: next, names }
  }

  private findReadyNode(run: TeamSopRun): TeamNodeState | undefined {
    for (const state of run.nodes) {
      if (state.status !== 'pending') continue
      const spec = this.nodeSpec(run, state.nodeId)
      if (spec === undefined) continue
      const deps = new Set<string>(spec.dependsOn)
      for (const edge of run.sop.edges) {
        if (edge.kind === 'next' && edge.to === spec.id) deps.add(edge.from)
      }
      let ready = true
      for (const dep of deps) {
        const depState = run.nodes.find(item => item.nodeId === dep)
        if (depState === undefined || depState.status !== 'succeeded') {
          ready = false
          break
        }
      }
      if (ready) return state
    }
    return undefined
  }

  private routeFailure(run: TeamSopRun, nodeId: string, spec: TeamSopNode, error: string): TeamSopRun {
    const edge = run.sop.edges.find(item => item.kind === 'failure' && item.from === nodeId)
    if (edge === undefined) {
      return this.failRun(run, nodeId, error)
    }
    const count = run.rollbacks[nodeId] ?? 0
    if (count >= this.maxRollbacksPerNode) {
      return this.failRun(run, nodeId, `${error}；失败回退次数超过上限（${this.maxRollbacksPerNode}）`)
    }
    const stamp = new Date(this.now()).toISOString()
    let next = this.resetForRollback(run, edge.to)
    next = this.updateNode(next, nodeId, node => ({
      ...node,
      status: 'pending',
      approvalId: undefined,
      childRunId: undefined,
      finishedAt: undefined,
      lastError: error,
    }))
    next = {
      ...next,
      status: 'running',
      pausedFrom: undefined,
      rollbacks: { ...next.rollbacks, [nodeId]: count + 1 },
      updatedAt: stamp,
    }
    this.saveRun(next)
    this.audit?.append('teamagent.node.failure_rollback', {
      runId: run.id,
      nodeId,
      target: edge.to,
      rollbackCount: count + 1,
      error,
    }, run.actorId)
    void spec
    return next
  }

  private failRun(run: TeamSopRun, nodeId: string, error: string): TeamSopRun {
    const stamp = new Date(this.now()).toISOString()
    let next = this.updateNode(run, nodeId, node => ({
      ...node,
      status: 'failed',
      approvalId: undefined,
      childRunId: undefined,
      finishedAt: stamp,
      lastError: error,
    }))
    next = {
      ...next,
      status: 'failed',
      pausedFrom: undefined,
      error: `${nodeId}: ${error}`,
      finishedAt: stamp,
      updatedAt: stamp,
    }
    this.saveRun(next)
    this.cancelPendingApprovals(run.id, 'system')
    this.audit?.append('teamagent.run.failed', { runId: run.id, nodeId, error }, run.actorId)
    return next
  }

  private finalizeRun(run: TeamSopRun, status: 'succeeded' | 'failed', error?: string): TeamSopRun {
    const stamp = new Date(this.now()).toISOString()
    const next: TeamSopRun = {
      ...run,
      status,
      pausedFrom: undefined,
      updatedAt: stamp,
      finishedAt: stamp,
      ...(error !== undefined ? { error } : {}),
    }
    this.saveRun(next)
    if (status === 'failed') {
      this.cancelPendingApprovals(run.id, 'system')
      this.audit?.append('teamagent.run.failed', { runId: run.id, error }, run.actorId)
    } else {
      this.audit?.append('teamagent.run.succeed', { runId: run.id, sopId: run.sopId, sopVersion: run.sopVersion }, run.actorId)
    }
    return next
  }

  private rollbackTarget(run: TeamSopRun, nodeId: string): string | undefined {
    const edge = run.sop.edges.find(item => item.kind === 'rollback' && item.from === nodeId)
    return edge?.to
  }

  private resetForRollback(run: TeamSopRun, targetNodeId: string): TeamSopRun {
    const affected = this.descendantSet(run, targetNodeId)
    const nodes = run.nodes.map((node) => {
      if (!affected.has(node.nodeId)) return node
      return {
        ...node,
        status: 'pending' as const,
        approvalId: undefined,
        childRunId: undefined,
        gateContext: undefined,
        lastError: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        producedArtifactNames: [],
      }
    })
    return {
      ...run,
      nodes,
      artifacts: run.artifacts.filter(artifact => !affected.has(artifact.nodeId)),
      updatedAt: new Date(this.now()).toISOString(),
    }
  }

  private descendantSet(run: TeamSopRun, rootId: string): Set<string> {
    const adjacency = new Map<string, string[]>()
    for (const node of run.sop.nodes) adjacency.set(node.id, [])
    for (const edge of run.sop.edges) {
      if (edge.kind === 'next') adjacency.get(edge.from)?.push(edge.to)
    }
    for (const node of run.sop.nodes) {
      for (const dep of node.dependsOn) adjacency.get(dep)?.push(node.id)
    }
    const affected = new Set<string>([rootId])
    const queue = [rootId]
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined) continue
      for (const next of adjacency.get(current) ?? []) {
        if (affected.has(next)) continue
        affected.add(next)
        queue.push(next)
      }
    }
    return affected
  }

  private completeParentFromChild(parent: TeamSopRun, nodeId: string, child: TeamSopRun): TeamSopRun {
    const spec = this.nodeSpec(parent, nodeId)
    if (spec === undefined) return parent
    const stamp = new Date(this.now()).toISOString()
    const payloads: TeamPortArtifact[] = spec.produces.map((contract: TeamArtifactContract) => {
      const childArtifact = child.artifacts.find(item => item.name === contract.name)
      if (childArtifact !== undefined) {
        return {
          name: contract.name,
          kind: contract.kind,
          content: childArtifact.content,
          ...(childArtifact.summary !== undefined ? { summary: childArtifact.summary } : {}),
        }
      }
      const summary = child.artifacts.map(item => `- ${item.name}: ${item.summary ?? item.digest.slice(0, 12)}`).join('\n')
      return {
        name: contract.name,
        kind: contract.kind,
        content: `# ${contract.name}\n\n- childRunId: ${child.id}\n- sop: ${child.sopId}@${child.sopVersion}\n- status: ${child.status}\n\n${summary}\n`,
        summary: `子 SOP ${child.sopId}@${child.sopVersion} 完成`,
      }
    })
    const applied = this.applyArtifacts(parent, spec, payloads, undefined, stamp)
    let next = applied.run
    const attempt: TeamNodeAttempt = {
      attempt: this.nodeOf(next, nodeId).attempts.length + 1,
      startedAt: stamp,
      finishedAt: stamp,
      ok: true,
      summary: `子 SOP ${child.sopId}@${child.sopVersion} 完成`,
      output: `childRunId=${child.id}; artifacts=${child.artifacts.map(item => item.name).join(',')}`,
      toolCalls: [{ tool: 'sub_sop', summary: child.id, ok: true, at: stamp }],
      usage: zeroCounter(),
      artifactNames: applied.names,
    }
    next = this.updateNode(next, nodeId, node => ({
      ...node,
      status: 'succeeded',
      finishedAt: stamp,
      approvalId: undefined,
      childRunId: undefined,
      lastError: undefined,
      attempts: [...node.attempts, attempt],
      producedArtifactNames: [...new Set([...node.producedArtifactNames, ...applied.names])],
    }))
    next = { ...next, status: 'running', updatedAt: stamp }
    this.saveRun(next)
    this.audit?.append('teamagent.node.sub_sop_succeeded', { runId: parent.id, nodeId, childRunId: child.id }, parent.actorId)
    return next
  }

  private handleChildFailure(parent: TeamSopRun, nodeId: string, child: TeamSopRun): TeamSopRun {
    const spec = this.nodeSpec(parent, nodeId)
    if (spec === undefined) return this.failRun(parent, nodeId, `子 SOP 失败：${child.id}`)
    const detail = child.error ?? child.status
    let next = this.updateNode(parent, nodeId, node => ({
      ...node,
      childRunId: undefined,
      lastError: `子 SOP ${child.sopId}@${child.sopVersion} ${child.status}: ${detail}`,
    }))
    next = { ...next, status: 'running', pausedFrom: undefined, updatedAt: new Date(this.now()).toISOString() }
    return this.routeFailure(next, nodeId, spec, `子 SOP ${child.sopId}@${child.sopVersion} ${child.status}: ${detail}`)
  }

  private async syncParent(childRunId: string): Promise<void> {
    const child = this.get(childRunId)
    const parentRef = child.parentRun
    if (parentRef === undefined) return
    const parent = this.get(parentRef.runId)
    const parentNode = parent.nodes.find(node => node.nodeId === parentRef.nodeId)
    if (parentNode === undefined || parentNode.childRunId !== child.id) return
    if (parentNode.status !== 'waiting_approval') return
    const parentSpec = this.nodeSpec(parent, parentRef.nodeId)
    if (parentSpec === undefined) return
    if (child.status === 'succeeded') {
      this.completeParentFromChild(parent, parentRef.nodeId, child)
      await this.advance(parent.id)
      return
    }
    if (child.status === 'failed' || child.status === 'cancelled' || child.status === 'taken_over') {
      const updated = this.handleChildFailure(parent, parentRef.nodeId, child)
      if (updated.status === 'running') await this.advance(parent.id)
    }
  }

  private cancelPendingApprovals(runId: string, actorId: string): void {
    for (const approval of this.approvals.pending()) {
      if (approval.runId === runId) {
        this.approvals.cancel(approval.id, actorId)
      }
    }
  }

  private normalizeOverrides(input: {
    readonly executorId?: string
    readonly model?: string
    readonly mcpTools?: readonly string[]
    readonly skills?: readonly string[]
  }): TeamRunOverrides | undefined {
    const executorId = input.executorId?.trim()
    const model = input.model?.trim()
    const mcpTools = input.mcpTools !== undefined ? uniqueTextList(input.mcpTools, 'run.mcpTools') : undefined
    const skills = input.skills !== undefined ? uniqueTextList(input.skills, 'run.skills') : undefined
    if (executorId === undefined && model === undefined && mcpTools === undefined && skills === undefined) return undefined
    if (executorId !== undefined && !this.executors.has(executorId)) {
      failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `执行器不可用：${executorId}`, { executorId })
    }
    return {
      ...(executorId !== undefined && executorId.length > 0 ? { executorId } : {}),
      ...(model !== undefined && model.length > 0 ? { model } : {}),
      ...(mcpTools !== undefined ? { mcpTools } : {}),
      ...(skills !== undefined ? { skills } : {}),
    }
  }

  private applyOverrides(roleSnapshots: Record<string, TeamRoleDefinition>, overrides: TeamRunOverrides | undefined): void {
    if (overrides === undefined) return
    for (const [roleId, role] of Object.entries(roleSnapshots)) {
      let next = role
      if (overrides.executorId !== undefined) next = { ...next, executorId: overrides.executorId }
      if (overrides.model !== undefined) next = { ...next, model: overrides.model }
      const mcpTools = overrides.mcpTools !== undefined
        ? [...new Set([...next.mcpTools, ...overrides.mcpTools])]
        : next.mcpTools
      const skills = overrides.skills !== undefined
        ? [...new Set([...next.skills, ...overrides.skills])]
        : next.skills
      roleSnapshots[roleId] = { ...next, mcpTools, skills }
    }
  }

  private buildRoleSnapshots(sop: TeamSopDefinition): Record<string, TeamRoleDefinition> {
    const snapshots: Record<string, TeamRoleDefinition> = {}
    for (const node of sop.nodes) {
      if (node.type !== 'agent') continue
      const roleId = node.roleId
      if (roleId === undefined) failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `Agent 节点缺少 roleId：${node.id}`, { nodeId: node.id })
      const role = this.roles.find(roleId)
      if (role === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `角色不存在：${roleId}`, { roleId, nodeId: node.id })
      if (!this.executors.has(role.executorId)) {
        failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `执行器不可用：${role.executorId}`, { executorId: role.executorId, roleId })
      }
      snapshots[roleId] = role
    }
    return snapshots
  }

  private acquireWorker(): { readonly worker?: TeamWorker; readonly error?: string } {
    if (this.workers === undefined || this.workers.list().length === 0) return {}
    const selected = this.workers.select()
    if (selected === undefined) return { error: '没有可用执行机' }
    return { worker: this.workers.acquire(selected.id) }
  }

  private releaseWorker(worker: TeamWorker | undefined): void {
    if (worker === undefined) return
    this.workers?.release(worker.id)
  }

  private nodeSpec(run: TeamSopRun, nodeId: string): TeamSopNode | undefined {
    return run.sop.nodes.find(node => node.id === nodeId)
  }

  private nodeOf(run: TeamSopRun, nodeId: string): TeamNodeState {
    const found = run.nodes.find(node => node.nodeId === nodeId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `运行中缺少节点状态：${nodeId}`, { runId: run.id, nodeId })
    return found
  }

  private updateNode(run: TeamSopRun, nodeId: string, updater: (node: TeamNodeState) => TeamNodeState): TeamSopRun {
    return {
      ...run,
      nodes: run.nodes.map(node => (node.nodeId === nodeId ? updater(node) : node)),
    }
  }

  private saveRun(next: TeamSopRun): TeamSopRun {
    const exists = this.items.some(item => item.id === next.id)
    if (exists) this.items = this.items.map(item => (item.id === next.id ? next : item))
    else this.items.push(next)
    this.persist()
    return next
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }

  /**
   * Expose whether an error is a typed AgentOS error for callers handling engine failures.
   * @param error - caught error.
   * @returns true when the error is an AgentOsError.
   */
  static isTeamAgentError(error: unknown): boolean {
    return isAgentOsError(error)
  }
}

/**
 * Find all edges leaving a node for inspection and tests.
 * @param run - run snapshot.
 * @param nodeId - source node identifier.
 * @returns outgoing edges.
 */
export function outgoingEdges(run: TeamSopRun, nodeId: string): readonly TeamSopEdge[] {
  return run.sop.edges.filter(edge => edge.from === nodeId)
}
