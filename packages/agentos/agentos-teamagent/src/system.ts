/**
 * TeamAgent system facade: assembles directory, executors, roles, SOPs, sandbox,
 * workers, permissions, approvals, runs, chat, delivery, schedules, insights,
 * evolution, notifications, local installer, OpenAPI description and MCP tools.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/system
 */

import { join } from 'node:path'
import { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { TeamApprovalStore } from './approvals.ts'
import { TeamChatService, type TeamMainBotHandler } from './chat.ts'
import { TeamDeliveryService, type TeamGitMergePort, type TeamTrackerRegistry } from './delivery.ts'
import { TeamDirectory } from './directory.ts'
import { TeamEvolutionService } from './evolution.ts'
import { TeamExecutorRegistry } from './executors.ts'
import { TeamInsightsService } from './insights.ts'
import {
  detectTeamLocalHosts,
  formatTeamLocalInstallResult,
  installTeamLocalFlow,
  listTeamLocalHosts,
  TEAM_LOCAL_CLI_DESCRIPTOR,
  uninstallTeamLocalFlow,
} from './local.ts'
import { TeamNotificationBot } from './notifications.ts'
import { TeamPermissionGuard, type TeamIndependentReviewer } from './permissions.ts'
import type { TeamExecutorPort, TeamPreviewPort, TeamScriptPort } from './ports.ts'
import { TeamRoleLibrary } from './roles.ts'
import { TeamSopRunEngine } from './runs.ts'
import {
  DockerSocketTeamSandboxDriver,
  TeamSandboxManager,
  type TeamSandboxDriver,
} from './sandbox.ts'
import { TeamScheduleService } from './schedules.ts'
import { TeamSopDesigner } from './sop.ts'
import { TeamWorkerRegistry } from './workers.ts'

/** Construction options for the assembled TeamAgent system. */
export interface TeamAgentSystemOptions {
  /** Directory that owns `teamagent.*.json` state slices. */
  readonly stateDir: string
  /** Shared audit ledger; an in-memory ledger is created when omitted. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
  /** Executor adapter port (defaults to offline simulator). */
  readonly executorPort?: TeamExecutorPort
  /** Script runner port (defaults to workspace execution/simulator). */
  readonly scriptPort?: TeamScriptPort
  /** Preview builder port (defaults to offline simulator). */
  readonly previewPort?: TeamPreviewPort
  /** Sandbox driver (defaults to Docker Socket driver). */
  readonly sandboxDriver?: TeamSandboxDriver
  /** Docker socket path used when no explicit driver is supplied. */
  readonly dockerSocketPath?: string
  /** Tracker registry for delivery adapters (defaults to simulated providers). */
  readonly trackers?: TeamTrackerRegistry
  /** Local git merge port for integration batches (defaults to simulator). */
  readonly gitMerge?: TeamGitMergePort
  /** Optional independent no-tool reviewer for `auto-review` permission decisions. */
  readonly independentReviewer?: TeamIndependentReviewer
  /** Optional custom Main Bot handler for chat. */
  readonly mainBotHandler?: TeamMainBotHandler
  /** Max pending approvals per project before scheduled tasks skip (default 3). */
  readonly maxPendingApprovalsPerProject?: number
  /** Max active runs per project before scheduled tasks skip (default 3). */
  readonly maxActiveRunsPerProject?: number
}

/** Admin console translations (zh-CN / en-US). */
export interface TeamAdminMessages {
  /** Console title. */
  readonly title: string
  /** Projects nav. */
  readonly projects: string
  /** Members nav. */
  readonly members: string
  /** Chat nav. */
  readonly chat: string
  /** SOP designer nav. */
  readonly sops: string
  /** Roles nav. */
  readonly roles: string
  /** Runs nav. */
  readonly runs: string
  /** Approvals inbox nav. */
  readonly approvals: string
  /** Schedules nav. */
  readonly schedules: string
  /** Templates nav. */
  readonly templates: string
  /** Insights nav. */
  readonly insights: string
  /** Evolution nav. */
  readonly evolution: string
  /** Settings nav. */
  readonly settings: string
  /** Theme label. */
  readonly theme: string
  /** Language label. */
  readonly language: string
  /** Save action. */
  readonly save: string
  /** Cancel action. */
  readonly cancel: string
  /** Approve action. */
  readonly approve: string
  /** Reject action. */
  readonly reject: string
  /** Request changes action. */
  readonly requestChanges: string
  /** Pause action. */
  readonly pause: string
  /** Resume action. */
  readonly resume: string
  /** Takeover action. */
  readonly takeover: string
}

/** Built-in admin console translations. */
export const TEAM_ADMIN_TRANSLATIONS: Readonly<Record<'zh-CN' | 'en-US', TeamAdminMessages>> = {
  'zh-CN': {
    title: 'TeamAgent 团队协作控制台',
    projects: '项目',
    members: '成员',
    chat: '共享会话',
    sops: 'SOP 设计器',
    roles: '角色',
    runs: '运行',
    approvals: '待我审批',
    schedules: '定时任务',
    templates: '任务模板市场',
    insights: '洞察与成本',
    evolution: 'RSI 复盘',
    settings: '设置',
    theme: '主题',
    language: '语言',
    save: '保存',
    cancel: '取消',
    approve: '批准',
    reject: '驳回',
    requestChanges: '打回修改',
    pause: '暂停',
    resume: '恢复',
    takeover: '接管',
  },
  'en-US': {
    title: 'TeamAgent Collaboration Console',
    projects: 'Projects',
    members: 'Members',
    chat: 'Shared Chat',
    sops: 'SOP Designer',
    roles: 'Roles',
    runs: 'Runs',
    approvals: 'Needs Review',
    schedules: 'Schedules',
    templates: 'Task Template Market',
    insights: 'Insights & Cost',
    evolution: 'RSI Review',
    settings: 'Settings',
    theme: 'Theme',
    language: 'Language',
    save: 'Save',
    cancel: 'Cancel',
    approve: 'Approve',
    reject: 'Reject',
    requestChanges: 'Request changes',
    pause: 'Pause',
    resume: 'Resume',
    takeover: 'Take over',
  },
}

/**
 * Return admin console messages for a locale.
 * @param locale - `zh-CN` or `en-US`.
 * @returns localized messages.
 */
export function getTeamAdminMessages(locale: 'zh-CN' | 'en-US'): TeamAdminMessages {
  return TEAM_ADMIN_TRANSLATIONS[locale]
}

const OPENAPI_PATHS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  '/healthz': { get: { summary: 'Service health', responses: { '200': { description: 'ok' } } } },
  '/api/v1/auth/register': { post: { summary: 'Register account', responses: { '200': { description: 'registered' } } } },
  '/api/v1/auth/login': { post: { summary: 'Login with account/password', responses: { '200': { description: 'session token' } } } },
  '/api/v1/auth/logout': { post: { summary: 'Logout session', responses: { '204': { description: 'logged out' } } } },
  '/api/v1/projects': { get: { summary: 'List projects' }, post: { summary: 'Create project' } },
  '/api/v1/projects/{projectId}/members': { get: { summary: 'List members' }, post: { summary: 'Add or update member' } },
  '/api/v1/executors': { get: { summary: 'List the 10 built-in coding-agent executors' } },
  '/api/v1/roles': { get: { summary: 'List reusable roles' }, post: { summary: 'Create role' } },
  '/api/v1/roles/{roleId}': { patch: { summary: 'Update role (new version)' }, delete: { summary: 'Remove custom role' } },
  '/api/v1/sops': { get: { summary: 'List SOPs' }, post: { summary: 'Create SOP draft' } },
  '/api/v1/sops/{sopId}/draft': { post: { summary: 'Create draft version' } },
  '/api/v1/sops/{sopId}/publish': { post: { summary: 'Publish validated version' } },
  '/api/v1/runs': { get: { summary: 'List SOP runs' }, post: { summary: 'Start SOP run' } },
  '/api/v1/runs/{runId}': { get: { summary: 'Get run with node states and artifacts' } },
  '/api/v1/runs/{runId}/pause': { post: { summary: 'Pause run at safe boundary' } },
  '/api/v1/runs/{runId}/resume': { post: { summary: 'Resume paused run' } },
  '/api/v1/runs/{runId}/takeover': { post: { summary: 'Stop automation and take over workspace' } },
  '/api/v1/runs/{runId}/cancel': { post: { summary: 'Cancel run' } },
  '/api/v1/runs/{runId}/advance': { post: { summary: 'Advance run steps' } },
  '/api/v1/approvals': { get: { summary: 'Unified needs-review inbox' } },
  '/api/v1/approvals/{approvalId}/comments': { post: { summary: 'Add context to approval' } },
  '/api/v1/approvals/{approvalId}/decide': { post: { summary: 'Approve, reject or request changes' } },
  '/api/v1/chat/conversations': { get: { summary: 'List shared conversations' }, post: { summary: 'Create conversation with executor/model/permissionMode' } },
  '/api/v1/chat/conversations/{conversationId}/messages': { get: { summary: 'List messages' }, post: { summary: 'Queue or process message' } },
  '/api/v1/chat/conversations/{conversationId}/steer': { post: { summary: 'Interrupt active turn and send immediately' } },
  '/api/v1/chat/conversations/{conversationId}/files/{fileId}': { get: { summary: 'Preview or download generated file' } },
  '/api/v1/requirements': { get: { summary: 'List requirements' }, post: { summary: 'Create requirement' } },
  '/api/v1/requirements/{requirementId}/dispatch': { post: { summary: 'Dispatch requirement to SOP' } },
  '/api/v1/merge-requests': { get: { summary: 'List MRs' }, post: { summary: 'Create MR' } },
  '/api/v1/merge-requests/{mergeRequestId}/refresh': { post: { summary: 'Refresh MR status from tracker' } },
  '/api/v1/merge-requests/{mergeRequestId}/merge': { post: { summary: 'Merge branch through approved flow' } },
  '/api/v1/integration-batches': { post: { summary: 'Merge integration batch with conflict self-heal' } },
  '/api/v1/templates': { get: { summary: 'List task template market' }, post: { summary: 'Create template draft' } },
  '/api/v1/templates/{templateId}/publish': { post: { summary: 'Publish template version' } },
  '/api/v1/schedules': { get: { summary: 'List AI schedules' }, post: { summary: 'Create AI schedule' } },
  '/api/v1/schedules/{scheduleId}/toggle': { post: { summary: 'Enable or disable schedule' } },
  '/api/v1/insights/report': { get: { summary: 'Engineering, domain and token/cost report' } },
  '/api/v1/insights/export': { get: { summary: 'Export static HTML or SVG report' } },
  '/api/v1/evolution/prescriptions': { get: { summary: 'List RSI prescriptions' } },
  '/api/v1/evolution/prescriptions/{prescriptionId}/apply': { post: { summary: 'Apply prescription back to SOP/role' } },
  '/api/v1/local/install': { post: { summary: 'Install LoopForge Local delivery flow into a host adapter' } },
}

/**
 * Build the OpenAPI 3.1 description of the TeamAgent HTTP API. The description
 * is the contract for host HTTP servers; transport wiring is host-supplied.
 * @returns OpenAPI document object.
 */
export function buildTeamOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'TeamAgent HTTP API',
      version: '3.2.4',
      description: 'Team-level AI coding agent fleet collaboration control plane. Mutating requests require a session token and project capability checks.',
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        bearerSession: { type: 'http', scheme: 'bearer', description: 'Opaque session token returned by /api/v1/auth/login' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' }, details: { type: 'object' } } },
          },
        },
      },
    },
    security: [{ bearerSession: [] }],
    paths: OPENAPI_PATHS,
  }
}

const MCP_TOOL_DEFINITIONS: readonly Record<string, unknown>[] = [
  { name: 'team_list_executors', description: 'List the 10 built-in coding CLI executors and their availability.', inputSchema: { type: 'object', properties: {} } },
  { name: 'team_list_roles', description: 'List reusable TeamAgent roles.', inputSchema: { type: 'object', properties: {} } },
  { name: 'team_create_role', description: 'Create a reusable role with prompt, executor, model, rules, skills, MCP tools and approval gate.', inputSchema: { type: 'object', required: ['id', 'name', 'systemPrompt', 'executorId'], properties: { id: { type: 'string' }, name: { type: 'string' }, systemPrompt: { type: 'string' }, executorId: { type: 'string' } } } },
  { name: 'team_list_sops', description: 'List SOPs with status and version.', inputSchema: { type: 'object', properties: {} } },
  { name: 'team_start_sop_run', description: 'Start an SOP run in a project with optional conversation, workspace, executor and model overrides.', inputSchema: { type: 'object', required: ['projectId', 'sopId', 'input', 'actorId'], properties: { projectId: { type: 'string' }, sopId: { type: 'string' }, input: { type: 'string' }, actorId: { type: 'string' }, executorId: { type: 'string' }, model: { type: 'string' } } } },
  { name: 'team_get_run', description: 'Get run status, node states, artifacts and rollback counters.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  { name: 'team_pause_run', description: 'Pause a run at a safe boundary.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  { name: 'team_resume_run', description: 'Resume a paused run.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  { name: 'team_takeover_run', description: 'Stop pipeline automation and take over workspace results.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  { name: 'team_list_approvals', description: 'List the unified needs-review approval inbox.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, approverId: { type: 'string' } } } },
  { name: 'team_decide_approval', description: 'Approve, reject or request changes on an approval gate.', inputSchema: { type: 'object', required: ['approvalId', 'deciderId', 'decision'], properties: { approvalId: { type: 'string' }, deciderId: { type: 'string' }, decision: { type: 'string', enum: ['approve', 'reject', 'request_changes'] }, comment: { type: 'string' } } } },
  { name: 'team_send_chat_message', description: 'Send a shared-conversation message to the Main Bot, with @role/@skill/@requirement/@sop/@repo references.', inputSchema: { type: 'object', required: ['conversationId', 'senderId', 'content'], properties: { conversationId: { type: 'string' }, senderId: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'team_steer_chat', description: 'Interrupt the active chat turn and immediately send a steering message.', inputSchema: { type: 'object', required: ['conversationId', 'senderId', 'content'], properties: { conversationId: { type: 'string' }, senderId: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'team_create_requirement', description: 'Create a tracked requirement in a project.', inputSchema: { type: 'object', required: ['projectId', 'title', 'authorId'], properties: { projectId: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, authorId: { type: 'string' } } } },
  { name: 'team_merge_request', description: 'Merge an approved merge request after refreshing tracker state.', inputSchema: { type: 'object', required: ['mergeRequestId', 'actorId'], properties: { mergeRequestId: { type: 'string' }, actorId: { type: 'string' } } } },
  { name: 'team_render_template', description: 'Render a published task template version with parameters.', inputSchema: { type: 'object', required: ['templateId'], properties: { templateId: { type: 'string' }, version: { type: 'integer' }, params: { type: 'object' } } } },
  { name: 'team_report', description: 'Build engineering, domain and token/cost insights report.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, format: { type: 'string', enum: ['json', 'html', 'svg'] } } } },
  { name: 'team_rsi_review', description: 'Review a finished run and produce an RSI prescription.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  { name: 'team_rsi_apply', description: 'Apply an RSI prescription to SOP and role assets.', inputSchema: { type: 'object', required: ['prescriptionId'], properties: { prescriptionId: { type: 'string' } } } },
  { name: 'team_local_install', description: 'Install LoopForge Local delivery flow into a coding-agent host adapter.', inputSchema: { type: 'object', required: ['host', 'targetDir'], properties: { host: { type: 'string' }, targetDir: { type: 'string' }, force: { type: 'boolean' }, dryRun: { type: 'boolean' } } } },
]

/**
 * List MCP tool descriptors exposed by the TeamAgent MCP facade.
 * @returns JSON-schema tool descriptors.
 */
export function listTeamMcpTools(): readonly Record<string, unknown>[] {
  return MCP_TOOL_DEFINITIONS
}

/**
 * Assemble all TeamAgent domain services into one system facade.
 */
export class TeamAgentSystem {
  /** Session-scoped audit ledger. */
  readonly audit: AuditLedger
  /** Account/project/member directory. */
  readonly directory: TeamDirectory
  /** Built-in and custom executor registry. */
  readonly executors: TeamExecutorRegistry
  /** Reusable role library. */
  readonly roles: TeamRoleLibrary
  /** SOP designer and version registry. */
  readonly sops: TeamSopDesigner
  /** Workspace sandbox manager. */
  readonly sandboxes: TeamSandboxManager
  /** Platform/Docker/local worker registry. */
  readonly workers: TeamWorkerRegistry
  /** Three-mode permission guard. */
  readonly permissions: TeamPermissionGuard
  /** Unified approvals and needs-review inbox. */
  readonly approvals: TeamApprovalStore
  /** SOP run engine. */
  readonly runs: TeamSopRunEngine
  /** Shared chat workbench and Main Bot. */
  readonly chat: TeamChatService
  /** Requirement → MR → merge delivery service. */
  readonly delivery: TeamDeliveryService
  /** Cron schedule runtime and template market. */
  readonly schedules: TeamScheduleService
  /** Engineering insights and cost reports. */
  readonly insights: TeamInsightsService
  /** Engineering-level RSI review and prescriptions. */
  readonly evolution: TeamEvolutionService
  /** Notification bot. */
  readonly notifications: TeamNotificationBot
  /** LoopForge Local installer helpers. */
  readonly local: {
    readonly descriptor: typeof TEAM_LOCAL_CLI_DESCRIPTOR
    readonly listHosts: typeof listTeamLocalHosts
    readonly detectHosts: typeof detectTeamLocalHosts
    readonly install: typeof installTeamLocalFlow
    readonly uninstall: typeof uninstallTeamLocalFlow
    readonly formatInstallResult: typeof formatTeamLocalInstallResult
  }

  private readonly clock: () => number

  /**
   * Assemble the system from a state directory and optional port overrides.
   * @param options - state directory, ports, drivers and watermark configuration.
   */
  constructor(options: TeamAgentSystemOptions) {
    const stateDir = options.stateDir
    const now = options.now ?? Date.now
    this.clock = now
    this.audit = options.audit ?? new AuditLedger()
    const slice = (name: string): string => join(stateDir, `teamagent.${name}.json`)

    this.directory = new TeamDirectory(slice('directory'), this.audit, now)
    this.executors = new TeamExecutorRegistry(slice('executors'), this.audit, now)
    this.roles = new TeamRoleLibrary(slice('roles'), this.executors, this.audit, now)
    this.sops = new TeamSopDesigner(slice('sops'), this.roles, this.audit, now)
    const driver = options.sandboxDriver ?? new DockerSocketTeamSandboxDriver({ socketPath: options.dockerSocketPath ?? '/var/run/docker.sock' })
    this.sandboxes = new TeamSandboxManager(slice('workspaces'), driver, this.audit, now)
    this.workers = new TeamWorkerRegistry(slice('workers'), this.audit, now)
    this.permissions = new TeamPermissionGuard({
      ...(options.independentReviewer !== undefined ? { reviewer: options.independentReviewer } : {}),
      audit: this.audit,
      now,
    })
    this.approvals = new TeamApprovalStore(slice('approvals'), this.audit, now, this.directory)
    this.runs = new TeamSopRunEngine(slice('runs'), {
      directory: this.directory,
      sops: this.sops,
      roles: this.roles,
      executors: this.executors,
      workspaces: this.sandboxes,
      workers: this.workers,
      approvals: this.approvals,
      ...(options.executorPort !== undefined ? { executorPort: options.executorPort } : {}),
      ...(options.scriptPort !== undefined ? { scriptPort: options.scriptPort } : {}),
      ...(options.previewPort !== undefined ? { previewPort: options.previewPort } : {}),
      permissionGuard: this.permissions,
      resolveApprovers: (projectId, approvers) => {
        const project = this.directory.getProject(projectId)
        if (approvers.length === 0) return approvers
        return project.members
          .filter(member => approvers.includes(member.memberId) || approvers.includes(member.role))
          .map(member => member.memberId)
      },
      audit: this.audit,
      now,
    })
    this.delivery = new TeamDeliveryService(slice('delivery'), {
      directory: this.directory,
      runs: this.runs,
      ...(options.trackers !== undefined ? { trackers: options.trackers } : {}),
      ...(options.gitMerge !== undefined ? { gitMerge: options.gitMerge } : {}),
      approvals: this.approvals,
      audit: this.audit,
      now,
    })
    this.chat = new TeamChatService(slice('chat'), {
      directory: this.directory,
      executors: this.executors,
      roles: this.roles,
      sops: this.sops,
      runs: this.runs,
      approvals: this.approvals,
      permissionGuard: this.permissions,
      workspaces: this.sandboxes,
      audit: this.audit,
      now,
      ...(options.mainBotHandler !== undefined ? { handler: options.mainBotHandler } : {}),
    })
    this.schedules = new TeamScheduleService(slice('schedules'), {
      directory: this.directory,
      executors: this.executors,
      sops: this.sops,
      runs: this.runs,
      approvals: this.approvals,
      delivery: this.delivery,
      workspaces: this.sandboxes,
      audit: this.audit,
      now,
      ...(options.maxPendingApprovalsPerProject !== undefined
        ? { maxPendingApprovalsPerProject: options.maxPendingApprovalsPerProject }
        : {}),
      ...(options.maxActiveRunsPerProject !== undefined ? { maxActiveRunsPerProject: options.maxActiveRunsPerProject } : {}),
    })
    this.insights = new TeamInsightsService({
      runs: this.runs,
      chat: this.chat,
      delivery: this.delivery,
      approvals: this.approvals,
      now,
    })
    this.evolution = new TeamEvolutionService(slice('evolution'), {
      runs: this.runs,
      sops: this.sops,
      roles: this.roles,
      audit: this.audit,
      now,
    })
    this.notifications = new TeamNotificationBot({ audit: this.audit, now })
    this.local = {
      descriptor: TEAM_LOCAL_CLI_DESCRIPTOR,
      listHosts: listTeamLocalHosts,
      detectHosts: detectTeamLocalHosts,
      install: installTeamLocalFlow,
      uninstall: uninstallTeamLocalFlow,
      formatInstallResult: formatTeamLocalInstallResult,
    }
  }

  /**
   * Return the OpenAPI description of the HTTP API surface.
   * @returns OpenAPI 3.1 document.
   */
  openApi(): Record<string, unknown> {
    return buildTeamOpenApiDocument()
  }

  /**
   * Return MCP tool descriptors exposed by the TeamAgent MCP facade.
   * @returns JSON-schema tool descriptors.
   */
  mcpTools(): readonly Record<string, unknown>[] {
    return listTeamMcpTools()
  }

  /**
   * Send a run status notification through the notification bot.
   * @param runId - run identifier.
   * @returns sent notification or null when no notification channel is registered.
   */
  async notifyRun(runId: string): Promise<Awaited<ReturnType<TeamNotificationBot['send']>> | null> {
    const run = this.runs.get(runId)
    if (this.notifications.listChannels().length === 0) return null
    let kind: 'run.waiting_approval' | 'run.succeeded' | 'run.failed' | 'run.cancelled' | 'generic' = 'generic'
    if (run.status === 'waiting_approval' || run.status === 'paused') kind = 'run.waiting_approval'
    else if (run.status === 'succeeded') kind = 'run.succeeded'
    else if (run.status === 'failed') kind = 'run.failed'
    else if (run.status === 'cancelled' || run.status === 'taken_over') kind = 'run.cancelled'
    const stamp = new Date(this.clock()).toISOString()
    return this.notifications.send({
      kind,
      title: `SOP run ${run.id}: ${run.status}`,
      body: `SOP ${run.sopId}@${run.sopVersion} in project ${run.projectId} is ${run.status} at ${stamp}.`,
      projectId: run.projectId,
      runId: run.id,
      data: { status: run.status, sopId: run.sopId, sopVersion: run.sopVersion },
    })
  }
}
