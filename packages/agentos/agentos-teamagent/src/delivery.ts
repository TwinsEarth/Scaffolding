/**
 * TeamAgent requirement-to-delivery loop: requirement tracking, MR/PR creation,
 * status refresh, merge detection, direct merge, tracker adapters for GitHub /
 * GitLab / Gitee / Gongfeng, and integration-batch merging with conflict self-healing.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/delivery
 */

import { randomUUID } from 'node:crypto'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import type { TeamApproval, TeamApprovalStore } from './approvals.ts'
import type { TeamDirectory } from './directory.ts'
import { TeamStateFile } from './io.ts'
import type { TeamPermissionMode } from './permissions.ts'
import type { TeamSopRunEngine, TeamSopRun } from './runs.ts'

/** Supported tracker providers. */
export type TeamTrackerProvider = 'github' | 'gitlab' | 'gitee' | 'gongfeng' | 'generic'

/** MR/PR lifecycle status. */
export type TeamMrStatus = 'open' | 'merged' | 'closed'

/** Requirement lifecycle status. */
export type TeamRequirementStatus =
  | 'open'
  | 'in_progress'
  | 'waiting_approval'
  | 'ready_for_delivery'
  | 'mr_open'
  | 'merged'
  | 'closed'
  | 'failed'
  | 'cancelled'

/** Remote MR/PR payload returned by a tracker adapter. */
export interface TeamTrackerPullRequest {
  /** Provider-specific identifier. */
  readonly id: string
  /** Numeric PR/MR number. */
  readonly number: number
  /** Title. */
  readonly title: string
  /** Optional description. */
  readonly description?: string | undefined
  /** Web URL. */
  readonly url: string
  /** Source branch. */
  readonly sourceBranch: string
  /** Target branch. */
  readonly targetBranch: string
  /** Status. */
  readonly status: TeamMrStatus
  /** Optional merge commit hash. */
  readonly mergeCommit?: string
}

/** Input to create a remote MR/PR. */
export interface TeamTrackerCreateMergeRequestInput {
  /** Project identifier. */
  readonly projectId: string
  /** Optional repository slug/URL. */
  readonly repo?: string
  /** MR title. */
  readonly title: string
  /** MR description. */
  readonly description: string
  /** Source branch. */
  readonly sourceBranch: string
  /** Target branch. */
  readonly targetBranch: string
}

/** Input to fetch one remote MR/PR. */
export interface TeamTrackerGetMergeRequestInput {
  /** Project identifier. */
  readonly projectId: string
  /** Optional repository slug/URL. */
  readonly repo?: string
  /** MR number. */
  readonly number: number
}

/** Input to merge one remote MR/PR. */
export interface TeamTrackerMergeMergeRequestInput extends TeamTrackerGetMergeRequestInput {
  /** Optional merge commit message. */
  readonly message?: string
}

/** Remote tracker adapter port (GitHub, GitLab, Gitee, Gongfeng...). */
export interface TeamTrackerAdapter {
  /** Provider identifier. */
  readonly provider: TeamTrackerProvider
  /** Create a PR/MR. */
  createMergeRequest(input: TeamTrackerCreateMergeRequestInput): Promise<TeamTrackerPullRequest>
  /** Fetch current PR/MR state. */
  getMergeRequest(input: TeamTrackerGetMergeRequestInput): Promise<TeamTrackerPullRequest>
  /** Merge a PR/MR. */
  mergeMergeRequest(input: TeamTrackerMergeMergeRequestInput): Promise<TeamTrackerPullRequest>
}

/** Deterministic offline tracker adapter used for tests and local mode. */
export class SimulatedTeamTrackerAdapter implements TeamTrackerAdapter {
  /** Provider identifier. */
  readonly provider: TeamTrackerProvider
  private readonly requests = new Map<number, TeamTrackerPullRequest>()
  private nextNumber = 1

  /**
   * Create a simulated adapter for one provider.
   * @param provider - provider identifier.
   */
  constructor(provider: TeamTrackerProvider) {
    this.provider = provider
  }

  /**
   * Create an open simulated MR.
   * @param input - MR fields.
   * @returns created MR.
   */
  createMergeRequest(input: TeamTrackerCreateMergeRequestInput): Promise<TeamTrackerPullRequest> {
    const number = this.nextNumber
    this.nextNumber += 1
    const request: TeamTrackerPullRequest = {
      id: `${this.provider}:${input.projectId}:${number}`,
      number,
      title: input.title,
      url: `https://${this.provider}.simulated.local/${input.projectId}/${input.repo ?? 'repo'}/pull/${number}`,
      description: input.description,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      status: 'open',
    }
    this.requests.set(number, request)
    return Promise.resolve(request)
  }

  /**
   * Fetch a simulated MR.
   * @param input - lookup input.
   * @returns MR snapshot.
   */
  getMergeRequest(input: TeamTrackerGetMergeRequestInput): Promise<TeamTrackerPullRequest> {
    const found = this.requests.get(input.number)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `模拟 ${this.provider} MR 不存在：${input.number}`, { number: input.number })
    return Promise.resolve(found)
  }

  /**
   * Merge a simulated MR.
   * @param input - merge input.
   * @returns merged MR.
   */
  mergeMergeRequest(input: TeamTrackerMergeMergeRequestInput): Promise<TeamTrackerPullRequest> {
    const found = this.requests.get(input.number)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `模拟 ${this.provider} MR 不存在：${input.number}`, { number: input.number })
    const merged: TeamTrackerPullRequest = {
      ...found,
      status: 'merged',
      mergeCommit: `simulated-${this.provider}-${found.number}`,
    }
    this.requests.set(input.number, merged)
    return Promise.resolve(merged)
  }

  /**
   * Test helper: mark an existing simulated MR as closed without merge.
   * @param number - MR number.
   */
  closeMergeRequest(number: number): void {
    const found = this.requests.get(number)
    if (found !== undefined) this.requests.set(number, { ...found, status: 'closed' })
  }
}

/**
 * Registry of tracker adapters with simulated defaults for all supported providers.
 */
export class TeamTrackerRegistry {
  private readonly adapters = new Map<TeamTrackerProvider, TeamTrackerAdapter>()

  /**
   * Create a tracker registry.
   * @param adapters - custom adapters overriding simulated defaults.
   */
  constructor(adapters: readonly TeamTrackerAdapter[] = []) {
    const providers: readonly TeamTrackerProvider[] = ['github', 'gitlab', 'gitee', 'gongfeng', 'generic']
    for (const provider of providers) {
      this.adapters.set(provider, new SimulatedTeamTrackerAdapter(provider))
    }
    for (const adapter of adapters) {
      this.adapters.set(adapter.provider, adapter)
    }
  }

  /**
   * Resolve an adapter by provider.
   * @param provider - provider identifier.
   * @returns adapter.
   */
  get(provider: TeamTrackerProvider): TeamTrackerAdapter {
    const found = this.adapters.get(provider)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的代码托管平台：${provider}`)
    return found
  }

  /**
   * List registered providers.
   * @returns provider identifiers.
   */
  providers(): readonly TeamTrackerProvider[] {
    return [...this.adapters.keys()]
  }
}

/** Requirement record tracked end-to-end. */
export interface TeamRequirement {
  /** Requirement identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Title. */
  readonly title: string
  /** Detailed description. */
  readonly description: string
  /** Current lifecycle status. */
  readonly status: TeamRequirementStatus
  /** Optional priority. */
  readonly priority?: 'low' | 'medium' | 'high' | undefined
  /** Labels. */
  readonly labels: readonly string[]
  /** Author member identifier. */
  readonly authorId: string
  /** Originating shared conversation. */
  readonly conversationId?: string | undefined
  /** Latest dispatched SOP run. */
  readonly runId?: string | undefined
  /** Working branch name. */
  readonly branch?: string | undefined
  /** Target base branch. */
  readonly targetBranch: string
  /** Latest primary MR identifier. */
  readonly mrId?: string | undefined
  /** Requirement source. */
  readonly source: 'manual' | 'tracker' | 'schedule'
  /** External tracker issue identifier when imported. */
  readonly externalId?: string | undefined
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
  /** Merge time. */
  readonly mergedAt?: string | undefined
  /** Close time. */
  readonly closedAt?: string | undefined
}

/** Input to create a tracked requirement. */
export interface TeamRequirementInput {
  /** Project identifier. */
  readonly projectId: string
  /** Title. */
  readonly title: string
  /** Description. */
  readonly description?: string
  /** Author member identifier. */
  readonly authorId: string
  /** Optional priority. */
  readonly priority?: 'low' | 'medium' | 'high'
  /** Optional labels. */
  readonly labels?: readonly string[]
  /** Optional target branch (defaults to project default branch). */
  readonly targetBranch?: string
  /** Optional originating conversation. */
  readonly conversationId?: string
  /** Source kind (defaults to manual). */
  readonly source?: 'manual' | 'tracker' | 'schedule'
  /** Optional external tracker issue id. */
  readonly externalId?: string
}

/** Input to dispatch a requirement into a SOP run. */
export interface TeamRequirementDispatchInput {
  /** Actor dispatching the requirement. */
  readonly actorId: string
  /** SOP to execute. */
  readonly sopId: string
  /** Optional exact SOP version. */
  readonly sopVersion?: number
  /** Optional conversation scope. */
  readonly conversationId?: string
  /** Optional workspace identifier. */
  readonly workspaceId?: string
  /** Optional permission mode. */
  readonly permissionMode?: TeamPermissionMode
  /** Optional executor override for the dispatched run. */
  readonly executorId?: string
  /** Optional model override for the dispatched run. */
  readonly model?: string
  /** Optional extra MCP tools granted to the dispatched run. */
  readonly mcpTools?: readonly string[]
  /** Optional extra Skills granted to the dispatched run. */
  readonly skills?: readonly string[]
}

/** Persisted delivery MR record. */
export interface TeamDeliveryMergeRequest {
  /** Internal MR identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Owning requirement identifier or `batch:<id>` for summary MRs. */
  readonly requirementId: string
  /** Originating run identifier. */
  readonly runId?: string | undefined
  /** Provider. */
  readonly provider: TeamTrackerProvider
  /** Repository slug/URL. */
  readonly repo?: string | undefined
  /** Provider-specific MR identifier. */
  readonly externalId: string
  /** Numeric MR number. */
  readonly number: number
  /** Title. */
  readonly title: string
  /** Description. */
  readonly description: string
  /** Web URL. */
  readonly url: string
  /** Source branch. */
  readonly sourceBranch: string
  /** Target branch. */
  readonly targetBranch: string
  /** MR status. */
  readonly status: TeamMrStatus
  /** Optional merge commit. */
  readonly mergeCommit?: string | undefined
  /** Creator identifier. */
  readonly authorId: string
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
  /** Merge time. */
  readonly mergedAt?: string | undefined
}

/** Input to create a delivery MR. */
export interface TeamCreateMergeRequestInput {
  /** Requirement identifier. */
  readonly requirementId: string
  /** Member creating the MR. */
  readonly actorId: string
  /** Source branch. */
  readonly sourceBranch: string
  /** Target branch override. */
  readonly targetBranch?: string
  /** Tracker provider override. */
  readonly provider?: TeamTrackerProvider
  /** Repository slug/URL override. */
  readonly repo?: string
  /** Title override. */
  readonly title?: string
  /** Description override. */
  readonly description?: string
  /** Originating run override. */
  readonly runId?: string
}

/** Result of refreshing one MR. */
export interface TeamMergeRefreshResult {
  /** Updated MR record. */
  readonly mr: TeamDeliveryMergeRequest
  /** Updated requirement when the MR belongs to a requirement. */
  readonly requirement?: TeamRequirement
}

/** Local git merge request used by integration batches. */
export interface TeamGitMergeRequest {
  /** Project identifier. */
  readonly projectId: string
  /** Source branch being merged. */
  readonly sourceBranch: string
  /** Target integration branch. */
  readonly targetBranch: string
  /** Optional merge message. */
  readonly message?: string
}

/** Local git merge result. */
export type TeamGitMergeResult =
  | { readonly ok: true; readonly commit?: string }
  | { readonly ok: false; readonly conflict: { readonly files: readonly string[]; readonly summary: string } }

/** Local git merge port. */
export interface TeamGitMergePort {
  /** Merge a source branch into a target branch. */
  mergeBranch(request: TeamGitMergeRequest): Promise<TeamGitMergeResult>
}

/** Deterministic local git merge simulator with optional queued conflicts. */
export class SimulatedTeamGitMergePort implements TeamGitMergePort {
  private readonly pendingConflicts = new Map<string, Array<{ files: readonly string[]; summary: string }>>()

  /**
   * Queue a one-shot conflict for a source/target branch pair.
   * @param sourceBranch - source branch.
   * @param targetBranch - target branch.
   * @param conflict - conflict context.
   */
  queueConflict(sourceBranch: string, targetBranch: string, conflict: { files: readonly string[]; summary: string }): void {
    const key = this.key(sourceBranch, targetBranch)
    const queue = this.pendingConflicts.get(key) ?? []
    queue.push(conflict)
    this.pendingConflicts.set(key, queue)
  }

  /**
   * Simulate a branch merge, consuming a queued conflict when present.
   * @param request - merge request.
   * @returns merge result.
   */
  mergeBranch(request: TeamGitMergeRequest): Promise<TeamGitMergeResult> {
    const key = this.key(request.sourceBranch, request.targetBranch)
    const queue = this.pendingConflicts.get(key)
    if (queue !== undefined && queue.length > 0) {
      const conflict = queue.shift()
      if (conflict !== undefined) {
        return Promise.resolve({ ok: false, conflict })
      }
    }
    return Promise.resolve({ ok: true, commit: `merge-${request.sourceBranch}-into-${request.targetBranch}`.replaceAll(/[^a-zA-Z0-9_-]/gu, '-') })
  }

  private key(sourceBranch: string, targetBranch: string): string {
    return `${sourceBranch}->${targetBranch}`
  }
}

/** Input to merge a batch of MRs into an integration branch. */
export interface TeamIntegrationBatchInput {
  /** Project identifier. */
  readonly projectId: string
  /** Integration branch. */
  readonly integrationBranch: string
  /** Target branch for the summary MR (defaults to project default branch). */
  readonly targetBranch?: string
  /** Primary MR identifiers to merge in order. */
  readonly mrIds: readonly string[]
  /** Member requesting the batch. */
  readonly actorId: string
  /** Repair SOP used for conflict self-healing (defaults to `bugfix-delivery`). */
  readonly repairSopId?: string
}

/** One MR step inside an integration batch. */
export interface TeamBatchMergeStep {
  /** MR identifier. */
  readonly mrId: string
  /** Owning requirement identifier. */
  readonly requirementId: string
  /** Step status. */
  readonly status: 'pending' | 'merged' | 'conflict' | 'failed'
  /** Detail or conflict summary. */
  readonly detail?: string | undefined
  /** Repair SOP run identifier. */
  readonly repairRunId?: string | undefined
  /** Merge commit. */
  readonly commit?: string | undefined
}

/** Integration merge batch state. */
export interface TeamIntegrationBatch {
  /** Batch identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Integration branch receiving MR merges. */
  readonly integrationBranch: string
  /** Target branch for the summary MR. */
  readonly targetBranch: string
  /** Primary MR identifiers. */
  readonly mrIds: readonly string[]
  /** Repair SOP identifier. */
  readonly repairSopId: string
  /** Batch status. */
  readonly status: 'merging' | 'conflict' | 'completed' | 'failed'
  /** Ordered merge steps. */
  readonly steps: readonly TeamBatchMergeStep[]
  /** Summary MR created after all steps merge. */
  readonly summaryMr?: {
    readonly provider: TeamTrackerProvider
    readonly id: string
    readonly number: number
    readonly url: string
    readonly title: string
    readonly status: TeamMrStatus
  } | undefined
  /** Creator identifier. */
  readonly createdBy: string
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Delivery service options. */
export interface TeamDeliveryServiceOptions {
  /** Team directory. */
  readonly directory: TeamDirectory
  /** SOP run engine. */
  readonly runs: TeamSopRunEngine
  /** Tracker registry; defaults to simulated adapters for all providers. */
  readonly trackers?: TeamTrackerRegistry
  /** Local git merge port; defaults to simulator. */
  readonly gitMerge?: TeamGitMergePort
  /** Optional approval store for merge approvals. */
  readonly approvals?: TeamApprovalStore
  /** Shared host audit ledger. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
}

const PROVIDERS: readonly TeamTrackerProvider[] = ['github', 'gitlab', 'gitee', 'gongfeng', 'generic']

function isTerminalRequirement(status: TeamRequirementStatus): boolean {
  return status === 'merged' || status === 'closed' || status === 'cancelled'
}

/**
 * Requirement-to-delivery service with MR tracking, merge detection and
 * integration-batch conflict repair.
 */
export class TeamDeliveryService {
  private readonly state: TeamStateFile<{
    requirements: TeamRequirement[]
    mergeRequests: TeamDeliveryMergeRequest[]
    batches: TeamIntegrationBatch[]
  }>
  private readonly directory: TeamDirectory
  private readonly runs: TeamSopRunEngine
  private readonly trackers: TeamTrackerRegistry
  private readonly gitMerge: TeamGitMergePort
  private readonly approvals: TeamApprovalStore | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private data: { requirements: TeamRequirement[]; mergeRequests: TeamDeliveryMergeRequest[]; batches: TeamIntegrationBatch[] }

  /**
   * Open the delivery service.
   * @param filePath - JSON state file path.
   * @param options - collaborators and ports.
   */
  constructor(filePath: string, options: TeamDeliveryServiceOptions) {
    this.state = new TeamStateFile(filePath, 'teamagent.delivery', () => ({ requirements: [], mergeRequests: [], batches: [] }))
    this.directory = options.directory
    this.runs = options.runs
    this.trackers = options.trackers ?? new TeamTrackerRegistry()
    this.gitMerge = options.gitMerge ?? new SimulatedTeamGitMergePort()
    this.approvals = options.approvals
    this.audit = options.audit
    this.now = options.now ?? Date.now
    const loaded = this.state.load()
    this.data = {
      requirements: Array.isArray(loaded.requirements) ? loaded.requirements : [],
      mergeRequests: Array.isArray(loaded.mergeRequests) ? loaded.mergeRequests : [],
      batches: Array.isArray(loaded.batches) ? loaded.batches : [],
    }
  }

  /**
   * Create a tracked requirement.
   * @param input - requirement details.
   * @returns created requirement.
   */
  createRequirement(input: TeamRequirementInput): TeamRequirement {
    const project = this.directory.getProject(requireText(input.projectId, 'requirement.projectId'))
    const authorId = requireText(input.authorId, 'requirement.authorId')
    this.directory.requireCapability(project.id, authorId, 'chat')
    const stamp = new Date(this.now()).toISOString()
    const requirement: TeamRequirement = {
      id: `req_${randomUUID()}`,
      projectId: project.id,
      title: requireText(input.title, 'requirement.title'),
      description: input.description?.trim() ?? '',
      status: 'open',
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      labels: uniqueTextList(input.labels ?? [], 'requirement.labels'),
      authorId,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      targetBranch: input.targetBranch?.trim() || project.defaultBranch,
      source: input.source ?? 'manual',
      ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.requirements.push(requirement)
    this.persist()
    this.audit?.append('teamagent.requirement.create', { requirementId: requirement.id, projectId: project.id, authorId, source: requirement.source }, authorId)
    return requirement
  }

  /**
   * Get a requirement by identifier.
   * @param requirementId - requirement identifier.
   * @returns requirement.
   */
  getRequirement(requirementId: string): TeamRequirement {
    const found = this.data.requirements.find(item => item.id === requirementId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `需求不存在：${requirementId}`, { requirementId })
    return found
  }

  /**
   * List requirements with optional filters.
   * @param filter - optional project/status filter.
   * @returns requirements in creation order.
   */
  listRequirements(filter: { readonly projectId?: string; readonly status?: TeamRequirementStatus } = {}): readonly TeamRequirement[] {
    return this.data.requirements.filter((item) => {
      if (filter.projectId !== undefined && item.projectId !== filter.projectId) return false
      if (filter.status !== undefined && item.status !== filter.status) return false
      return true
    })
  }

  /**
   * Dispatch a requirement into a published SOP run.
   * @param requirementId - requirement identifier.
   * @param input - dispatch settings.
   * @returns updated requirement and started run.
   */
  async dispatchRequirement(
    requirementId: string,
    input: TeamRequirementDispatchInput,
  ): Promise<{ readonly requirement: TeamRequirement; readonly run: TeamSopRun }> {
    const requirement = this.getRequirement(requirementId)
    if (isTerminalRequirement(requirement.status)) {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `需求已结束，不能派发：${requirement.status}`, { requirementId })
    }
    const actorId = requireText(input.actorId, 'requirement.actorId')
    this.directory.requireCapability(requirement.projectId, actorId, 'run')
    const branch = requirement.branch ?? `teamagent/${requirement.id.slice(-8)}`
    const runInput = [`# ${requirement.title}`, requirement.description].filter(part => part.trim().length > 0).join('\n\n')
    const conversationId = input.conversationId ?? requirement.conversationId
    const run = await this.runs.start({
      projectId: requirement.projectId,
      sopId: input.sopId,
      ...(input.sopVersion !== undefined ? { sopVersion: input.sopVersion } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      requirementId: requirement.id,
      input: runInput,
      actorId,
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      ...(input.executorId !== undefined ? { executorId: input.executorId } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.mcpTools !== undefined ? { mcpTools: input.mcpTools } : {}),
      ...(input.skills !== undefined ? { skills: input.skills } : {}),
    })
    const requirementStatus = this.statusFromRun(run.status)
    const updated: TeamRequirement = {
      ...requirement,
      status: requirementStatus,
      runId: run.id,
      branch,
      ...(conversationId !== undefined ? { conversationId } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    }
    this.replaceRequirement(updated)
    this.persist()
    this.audit?.append('teamagent.requirement.dispatch', { requirementId, runId: run.id, sopId: run.sopId, runStatus: run.status }, actorId)
    return { requirement: updated, run }
  }

  /**
   * Synchronize a requirement status from its run state.
   * @param runId - run identifier.
   * @param actorId - actor performing sync.
   * @returns updated requirement when linked.
   */
  syncRequirementFromRun(runId: string, actorId: string): TeamRequirement | undefined {
    const run = this.runs.get(runId)
    const requirement = this.data.requirements.find(item => item.runId === runId || item.id === run.requirementId)
    if (requirement === undefined) return undefined
    const status = this.statusFromRun(run.status)
    if (status === requirement.status) return requirement
    const stamp = new Date(this.now()).toISOString()
    const next: TeamRequirement = {
      ...requirement,
      status,
      updatedAt: stamp,
    }
    this.replaceRequirement(next)
    this.persist()
    this.audit?.append('teamagent.requirement.sync', { requirementId: requirement.id, runId, status }, actorId)
    return next
  }

  /**
   * Create a PR/MR through the selected tracker adapter.
   * @param input - MR creation input.
   * @returns persisted MR record and updated requirement.
   */
  async createMergeRequest(
    input: TeamCreateMergeRequestInput,
  ): Promise<{ readonly mr: TeamDeliveryMergeRequest; readonly requirement: TeamRequirement }> {
    const requirement = this.getRequirement(input.requirementId)
    const actorId = requireText(input.actorId, 'mr.actorId')
    this.directory.requireCapability(requirement.projectId, actorId, 'run')
    const sourceBranch = requireText(input.sourceBranch, 'mr.sourceBranch')
    const targetBranch = requireText(input.targetBranch ?? requirement.targetBranch, 'mr.targetBranch')
    const provider = input.provider ?? 'github'
    if (!PROVIDERS.includes(provider)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的代码托管平台：${provider}`)
    const adapter = this.trackers.get(provider)
    const title = input.title?.trim() || requirement.title
    const description = input.description?.trim() || requirement.description
    const remote = await adapter.createMergeRequest({
      projectId: requirement.projectId,
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      title,
      description,
      sourceBranch,
      targetBranch,
    })
    const stamp = new Date(this.now()).toISOString()
    const runId = input.runId ?? requirement.runId
    const mr: TeamDeliveryMergeRequest = {
      id: `mr_${randomUUID()}`,
      projectId: requirement.projectId,
      requirementId: requirement.id,
      ...(runId !== undefined ? { runId } : {}),
      provider,
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      externalId: remote.id,
      number: remote.number,
      title: remote.title,
      description,
      url: remote.url,
      sourceBranch: remote.sourceBranch,
      targetBranch: remote.targetBranch,
      status: remote.status,
      ...(remote.mergeCommit !== undefined ? { mergeCommit: remote.mergeCommit } : {}),
      authorId: actorId,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.mergeRequests.push(mr)
    const updatedRequirement: TeamRequirement = {
      ...requirement,
      status: remote.status === 'merged' ? 'merged' : 'mr_open',
      branch: sourceBranch,
      mrId: mr.id,
      updatedAt: stamp,
      ...(remote.status === 'merged' ? { mergedAt: stamp } : {}),
    }
    this.replaceRequirement(updatedRequirement)
    this.persist()
    this.audit?.append('teamagent.mr.create', { mrId: mr.id, requirementId: requirement.id, provider, number: remote.number, url: remote.url }, actorId)
    return { mr, requirement: updatedRequirement }
  }

  /**
   * List persisted MR records.
   * @param filter - optional project or status filter.
   * @returns MR records.
   */
  listMergeRequests(filter: {
    readonly projectId?: string
    readonly status?: TeamMrStatus
    readonly requirementId?: string
  } = {}): readonly TeamDeliveryMergeRequest[] {
    return this.data.mergeRequests.filter((mr) => {
      if (filter.projectId !== undefined && mr.projectId !== filter.projectId) return false
      if (filter.status !== undefined && mr.status !== filter.status) return false
      if (filter.requirementId !== undefined && mr.requirementId !== filter.requirementId) return false
      return true
    })
  }

  /**
   * Get one MR by internal identifier.
   * @param mrId - MR identifier.
   * @returns MR record.
   */
  getMergeRequest(mrId: string): TeamDeliveryMergeRequest {
    const found = this.data.mergeRequests.find(item => item.id === mrId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `MR 不存在：${mrId}`, { mrId })
    return found
  }

  /**
   * Refresh MR state from the remote tracker and update merge requirement status.
   * @param mrId - MR identifier.
   * @param actorId - actor performing refresh.
   * @returns updated MR and requirement.
   */
  async refreshMergeRequest(mrId: string, actorId: string): Promise<TeamMergeRefreshResult> {
    const mr = this.getMergeRequest(mrId)
    this.directory.requireMember(mr.projectId, actorId)
    if (mr.status !== 'open') return this.withRequirement(mr)
    const adapter = this.trackers.get(mr.provider)
    const remote = await adapter.getMergeRequest({
      projectId: mr.projectId,
      ...(mr.repo !== undefined ? { repo: mr.repo } : {}),
      number: mr.number,
    })
    const stamp = new Date(this.now()).toISOString()
    const updated: TeamDeliveryMergeRequest = {
      ...mr,
      status: remote.status,
      ...(remote.mergeCommit !== undefined ? { mergeCommit: remote.mergeCommit } : {}),
      updatedAt: stamp,
      ...(remote.status === 'merged' ? { mergedAt: stamp } : {}),
    }
    this.data.mergeRequests = this.data.mergeRequests.map(item => (item.id === mr.id ? updated : item))
    const requirement = this.applyMrStatus(updated, stamp)
    this.persist()
    this.audit?.append('teamagent.mr.refresh', { mrId, status: updated.status }, actorId)
    return { mr: updated, ...(requirement !== undefined ? { requirement } : {}) }
  }

  /**
   * Poll all open MRs for a project and detect merges.
   * @param projectId - optional project filter.
   * @param actorId - actor performing detection.
   * @returns refresh results for previously open MRs.
   */
  async detectMerges(projectId: string | undefined, actorId: string): Promise<readonly TeamMergeRefreshResult[]> {
    const open = this.data.mergeRequests.filter(mr => mr.status === 'open' && (projectId === undefined || mr.projectId === projectId))
    const results: TeamMergeRefreshResult[] = []
    for (const mr of open) {
      results.push(await this.refreshMergeRequest(mr.id, actorId))
    }
    return results
  }

  /**
   * Reject direct merges that bypass the merge approval inbox.
   * @param mrId - MR identifier.
   * @param actorId - actor attempting a direct merge.
   * @param message - optional merge message (ignored because approval is mandatory).
   * @returns never completes without an approved merge approval.
   */
  mergeMergeRequest(mrId: string, actorId: string, message?: string): Promise<TeamMergeRefreshResult> {
    void message
    const mr = this.getMergeRequest(mrId)
    this.audit?.append('teamagent.mr.merge_denied', { mrId: mr.id, actorId, reason: 'merge_approval_required' }, actorId)
    failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `合并必须通过审批：${mrId}`, { mrId, actorId })
  }

  /**
   * Perform the tracker merge after a merge approval has been validated.
   * @param mrId - MR identifier.
   * @param actorId - actor with merge capability.
   * @param message - merge message.
   * @returns merged MR and requirement.
   */
  private async performApprovedMerge(mrId: string, actorId: string, message: string): Promise<TeamMergeRefreshResult> {
    const mr = this.getMergeRequest(mrId)
    this.directory.requireCapability(mr.projectId, actorId, 'merge')
    if (mr.status === 'merged') return this.withRequirement(mr)
    if (mr.status === 'closed') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `MR 已关闭，无法合并：${mrId}`, { mrId })
    }
    const adapter = this.trackers.get(mr.provider)
    const remote = await adapter.mergeMergeRequest({
      projectId: mr.projectId,
      ...(mr.repo !== undefined ? { repo: mr.repo } : {}),
      number: mr.number,
      message,
    })
    const stamp = new Date(this.now()).toISOString()
    const updated: TeamDeliveryMergeRequest = {
      ...mr,
      status: remote.status,
      ...(remote.mergeCommit !== undefined ? { mergeCommit: remote.mergeCommit } : {}),
      mergedAt: stamp,
      updatedAt: stamp,
    }
    this.data.mergeRequests = this.data.mergeRequests.map(item => (item.id === mr.id ? updated : item))
    const requirement = this.applyMrStatus(updated, stamp)
    this.persist()
    this.audit?.append('teamagent.mr.merge', { mrId, actorId, number: updated.number, provider: updated.provider }, actorId)
    return { mr: updated, ...(requirement !== undefined ? { requirement } : {}) }
  }

  /**
   * Request a merge approval in the unified needs-review inbox.
   * @param mrId - MR identifier.
   * @param actorId - requester with merge capability.
   * @param approvers - optional approver identifiers.
   * @returns pending approval.
   */
  requestMergeApproval(mrId: string, actorId: string, approvers: readonly string[] = []): TeamApproval {
    const mr = this.getMergeRequest(mrId)
    this.directory.requireCapability(mr.projectId, actorId, 'merge')
    if (this.approvals === undefined) failTeam('AGENTOS_TEAMAGENT_INVALID', '未配置审批存储')
    return this.approvals.request({
      projectId: mr.projectId,
      kind: 'merge',
      title: `合并 MR #${mr.number}：${mr.title}`,
      instructions: `请确认 ${mr.sourceBranch} → ${mr.targetBranch} 的合并。`,
      approvers: [...approvers],
      requestedBy: actorId,
      subject: { mrId, number: mr.number, provider: mr.provider, url: mr.url },
    })
  }

  /**
   * Merge an MR after its merge approval has been approved.
   * @param approvalId - approval identifier.
   * @param mrId - MR identifier.
   * @param actorId - merging actor.
   * @returns merged MR and requirement.
   */
  async mergeApprovedMergeRequest(approvalId: string, mrId: string, actorId: string): Promise<TeamMergeRefreshResult> {
    if (this.approvals === undefined) failTeam('AGENTOS_TEAMAGENT_INVALID', '未配置审批存储')
    const mr = this.getMergeRequest(mrId)
    const approval = this.approvals.get(approvalId)
    if (approval.kind !== 'merge' || approval.status !== 'approved'
      || approval.projectId !== mr.projectId || approval.subject?.['mrId'] !== mrId) {
      failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `合并审批尚未通过或与目标 MR 不匹配：${approvalId}`, { approvalId, mrId })
    }
    return this.performApprovedMerge(mrId, actorId, `approved by ${actorId} via ${approvalId}`)
  }

  /**
   * Merge a batch of MRs into an integration branch, auto-repairing conflicts through a SOP.
   * @param input - batch merge input.
   * @returns batch state, completed or waiting for repair approval.
   */
  async mergeIntegrationBatch(input: TeamIntegrationBatchInput): Promise<TeamIntegrationBatch> {
    const project = this.directory.getProject(requireText(input.projectId, 'batch.projectId'))
    const actorId = requireText(input.actorId, 'batch.actorId')
    this.directory.requireCapability(project.id, actorId, 'merge')
    const integrationBranch = requireText(input.integrationBranch, 'batch.integrationBranch')
    const targetBranch = input.targetBranch?.trim() || project.defaultBranch
    if (integrationBranch === targetBranch) failTeam('AGENTOS_TEAMAGENT_INVALID', '集成分支不能与目标分支相同')
    const mrIds = uniqueTextList(input.mrIds, 'batch.mrIds')
    if (mrIds.length === 0) failTeam('AGENTOS_TEAMAGENT_INVALID', '集成批次至少需要一个 MR')
    for (const mrId of mrIds) {
      const mr = this.getMergeRequest(mrId)
      if (mr.projectId !== project.id) failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', 'MR 不属于当前项目', { mrId })
    }
    const stamp = new Date(this.now()).toISOString()
    const batch: TeamIntegrationBatch = {
      id: `batch_${randomUUID()}`,
      projectId: project.id,
      integrationBranch,
      targetBranch,
      mrIds,
      repairSopId: input.repairSopId?.trim() || 'bugfix-delivery',
      status: 'merging',
      steps: mrIds.map((mrId) => {
        const mr = this.getMergeRequest(mrId)
        return { mrId, requirementId: mr.requirementId, status: 'pending' as const }
      }),
      createdBy: actorId,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.batches.push(batch)
    this.persist()
    this.audit?.append('teamagent.batch.start', { batchId: batch.id, projectId: project.id, integrationBranch, mrIds }, actorId)
    return this.advanceBatch(batch, actorId)
  }

  /**
   * Continue an integration batch after repair runs finish or are approved.
   * @param batchId - batch identifier.
   * @param actorId - actor continuing the batch.
   * @returns updated batch.
   */
  async continueIntegrationBatch(batchId: string, actorId: string): Promise<TeamIntegrationBatch> {
    const batch = this.getBatch(batchId)
    this.directory.requireCapability(batch.projectId, actorId, 'merge')
    if (batch.status === 'completed') return batch
    const resumed: TeamIntegrationBatch = { ...batch, status: 'merging', updatedAt: new Date(this.now()).toISOString() }
    this.replaceBatch(resumed)
    this.persist()
    return this.advanceBatch(resumed, actorId)
  }

  /**
   * Get an integration batch.
   * @param batchId - batch identifier.
   * @returns batch.
   */
  getBatch(batchId: string): TeamIntegrationBatch {
    const found = this.data.batches.find(item => item.id === batchId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `集成批次不存在：${batchId}`, { batchId })
    return found
  }

  /**
   * List integration batches for a project.
   * @param projectId - optional project filter.
   * @returns batches.
   */
  listBatches(projectId?: string): readonly TeamIntegrationBatch[] {
    return this.data.batches.filter(batch => projectId === undefined || batch.projectId === projectId)
  }

  private async advanceBatch(initial: TeamIntegrationBatch, actorId: string): Promise<TeamIntegrationBatch> {
    let batch = initial
    for (let index = 0; index < batch.steps.length; index += 1) {
      const step = batch.steps[index]
      if (step === undefined || step.status === 'merged') continue
      const mr = this.getMergeRequest(step.mrId)
      if (step.repairRunId !== undefined) {
        const repairRun = this.runs.get(step.repairRunId)
        if (repairRun.status === 'succeeded') {
          const retried = await this.tryMerge(mr, batch.integrationBranch)
          if (retried.ok) {
            batch = this.updateStep(batch, index, { ...step, status: 'merged', commit: retried.commit, detail: `冲突已由修复运行 ${repairRun.id} 自愈` })
            this.saveBatch(batch)
            continue
          }
          batch = this.updateStep(batch, index, { ...step, status: 'conflict', detail: retried.conflict.summary })
          batch = { ...batch, status: 'conflict', updatedAt: new Date(this.now()).toISOString() }
          this.saveBatch(batch)
          return batch
        }
        if (repairRun.status === 'failed' || repairRun.status === 'cancelled' || repairRun.status === 'taken_over') {
          batch = this.updateStep(batch, index, { ...step, status: 'failed', detail: `修复运行 ${repairRun.id} 状态：${repairRun.status}` })
          batch = { ...batch, status: 'failed', updatedAt: new Date(this.now()).toISOString() }
          this.saveBatch(batch)
          return batch
        }
        batch = this.updateStep(batch, index, { ...step, status: 'conflict', detail: `修复运行 ${repairRun.id} 状态：${repairRun.status}，等待审批或完成` })
        batch = { ...batch, status: 'conflict', updatedAt: new Date(this.now()).toISOString() }
        this.saveBatch(batch)
        return batch
      }
      const merged = await this.tryMerge(mr, batch.integrationBranch)
      if (merged.ok) {
        batch = this.updateStep(batch, index, { ...step, status: 'merged', commit: merged.commit })
        this.saveBatch(batch)
        continue
      }
      const repairRun = await this.runs.start({
        projectId: batch.projectId,
        sopId: batch.repairSopId,
        input: [
          '# 解决集成合并冲突',
          `源分支：${mr.sourceBranch} → 集成分支：${batch.integrationBranch}`,
          `冲突摘要：${merged.conflict.summary}`,
          `冲突文件：${merged.conflict.files.join(', ') || '(unknown)'}`,
          '请修复冲突并确保编译与单测门禁全部通过。',
        ].join('\n'),
        actorId,
        ...(mr.runId !== undefined ? { requirementId: mr.requirementId } : {}),
      })
      const repairStep: TeamBatchMergeStep = { ...step, status: 'conflict', repairRunId: repairRun.id, detail: merged.conflict.summary }
      batch = this.updateStep(batch, index, repairStep)
      this.saveBatch(batch)
      if (repairRun.status === 'succeeded') {
        const retried = await this.tryMerge(mr, batch.integrationBranch)
        if (retried.ok) {
          batch = this.updateStep(batch, index, { ...repairStep, status: 'merged', commit: retried.commit, detail: `冲突已由修复运行 ${repairRun.id} 自愈` })
          this.saveBatch(batch)
          continue
        }
        batch = this.updateStep(batch, index, { ...repairStep, status: 'conflict', detail: retried.conflict.summary })
        batch = { ...batch, status: 'conflict', updatedAt: new Date(this.now()).toISOString() }
        this.saveBatch(batch)
        return batch
      }
      batch = { ...batch, status: 'conflict', updatedAt: new Date(this.now()).toISOString() }
      this.saveBatch(batch)
      return batch
    }
    const firstMr = this.getMergeRequest(batch.mrIds[0] ?? '')
    const adapter = this.trackers.get(firstMr.provider)
    const summary = await adapter.createMergeRequest({
      projectId: batch.projectId,
      ...(firstMr.repo !== undefined ? { repo: firstMr.repo } : {}),
      title: `集成批次 ${batch.id.slice(-8)}：${batch.integrationBranch} → ${batch.targetBranch}`,
      description: `集成批次 ${batch.id} 已自动合入 ${batch.steps.length} 个 MR 并通过冲突自愈。`,
      sourceBranch: batch.integrationBranch,
      targetBranch: batch.targetBranch,
    })
    const stamp = new Date(this.now()).toISOString()
    const summaryRecord: TeamDeliveryMergeRequest = {
      id: `mr_${randomUUID()}`,
      projectId: batch.projectId,
      requirementId: `batch:${batch.id}`,
      provider: firstMr.provider,
      ...(firstMr.repo !== undefined ? { repo: firstMr.repo } : {}),
      externalId: summary.id,
      number: summary.number,
      title: summary.title,
      description: summary.description ?? '',
      url: summary.url,
      sourceBranch: summary.sourceBranch,
      targetBranch: summary.targetBranch,
      status: summary.status,
      authorId: actorId,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.mergeRequests.push(summaryRecord)
    const completed: TeamIntegrationBatch = {
      ...batch,
      status: 'completed',
      summaryMr: {
        provider: firstMr.provider,
        id: summaryRecord.id,
        number: summary.number,
        url: summary.url,
        title: summary.title,
        status: summary.status,
      },
      updatedAt: stamp,
    }
    this.saveBatch(completed)
    this.audit?.append('teamagent.batch.completed', {
      batchId: batch.id,
      integrationBranch: batch.integrationBranch,
      summaryMrId: summaryRecord.id,
      summaryUrl: summary.url,
    }, actorId)
    return completed
  }

  private async tryMerge(mr: TeamDeliveryMergeRequest, integrationBranch: string): Promise<TeamGitMergeResult> {
    return this.gitMerge.mergeBranch({
      projectId: mr.projectId,
      sourceBranch: mr.sourceBranch,
      targetBranch: integrationBranch,
      message: `Merge ${mr.sourceBranch} into ${integrationBranch} (${mr.id})`,
    })
  }

  private statusFromRun(status: TeamSopRun['status']): TeamRequirementStatus {
    if (status === 'succeeded') return 'ready_for_delivery'
    if (status === 'failed') return 'failed'
    if (status === 'cancelled' || status === 'taken_over') return 'cancelled'
    if (status === 'waiting_approval' || status === 'paused') return 'waiting_approval'
    return 'in_progress'
  }

  private applyMrStatus(mr: TeamDeliveryMergeRequest, stamp: string): TeamRequirement | undefined {
    if (mr.requirementId.startsWith('batch:')) return undefined
    const requirement = this.data.requirements.find(item => item.id === mr.requirementId)
    if (requirement === undefined) return undefined
    let next: TeamRequirement
    if (mr.status === 'merged') {
      next = { ...requirement, status: 'merged', mrId: mr.id, mergedAt: stamp, updatedAt: stamp }
    } else if (mr.status === 'closed') {
      next = { ...requirement, status: 'closed', mrId: mr.id, closedAt: stamp, updatedAt: stamp }
    } else {
      next = { ...requirement, status: 'mr_open', mrId: mr.id, updatedAt: stamp }
    }
    this.replaceRequirement(next)
    return next
  }

  private withRequirement(mr: TeamDeliveryMergeRequest): TeamMergeRefreshResult {
    if (mr.requirementId.startsWith('batch:')) return { mr }
    const requirement = this.data.requirements.find(item => item.id === mr.requirementId)
    return requirement === undefined ? { mr } : { mr, requirement }
  }

  private replaceRequirement(next: TeamRequirement): void {
    this.data.requirements = this.data.requirements.map(item => (item.id === next.id ? next : item))
  }

  private updateStep(batch: TeamIntegrationBatch, index: number, step: TeamBatchMergeStep): TeamIntegrationBatch {
    return {
      ...batch,
      steps: batch.steps.map((item, itemIndex) => (itemIndex === index ? step : item)),
      updatedAt: new Date(this.now()).toISOString(),
    }
  }

  private replaceBatch(next: TeamIntegrationBatch): void {
    this.data.batches = this.data.batches.map(item => (item.id === next.id ? next : item))
  }

  private saveBatch(next: TeamIntegrationBatch): void {
    this.replaceBatch(next)
    this.persist()
  }

  private persist(): void {
    this.state.save(this.data)
  }
}
