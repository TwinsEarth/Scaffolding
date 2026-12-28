/**
 * TeamAgent AI schedules and shared versioned template market: cron-based agent
 * tasks with workspace/SOP/MCP permissions, parameter templates, requirement
 * auto-dispatch, issue pulling hooks and queue-watermark guards.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/schedules
 */

import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { TeamApprovalStore } from './approvals.ts'
import { matchesTeamCron, nextTeamCronMatch, parseTeamCron } from './cron.ts'
import type { TeamDeliveryService } from './delivery.ts'
import type { TeamDirectory } from './directory.ts'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import type { TeamExecutorRegistry } from './executors.ts'
import { TeamStateFile } from './io.ts'
import type { TeamPermissionMode } from './permissions.ts'
import type { TeamSopRunEngine, TeamSopRunStatus } from './runs.ts'
import type { TeamSandboxManager } from './sandbox.ts'
import type { TeamSopDesigner } from './sop.ts'

/** Template categories shown in the shared market. */
export type TeamTaskTemplateCategory = 'bugfix' | 'health' | 'security' | 'dependency' | 'requirement' | 'custom'

/** One parameter accepted by a task template. */
export interface TeamTemplateParameter {
  /** Parameter identifier used in `{{name}}` placeholders. */
  readonly name: string
  /** Description shown in the market/UI. */
  readonly description: string
  /** Whether the parameter must be supplied. */
  readonly required: boolean
  /** Optional default value. */
  readonly defaultValue?: string | undefined
}

/** Shared versioned task template. */
export interface TeamTaskTemplate {
  /** Template identifier. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Description. */
  readonly description: string
  /** Category. */
  readonly category: TeamTaskTemplateCategory
  /** Integer version. */
  readonly version: number
  /** Lifecycle status. */
  readonly status: 'draft' | 'published' | 'archived'
  /** Declared parameters. */
  readonly parameters: readonly TeamTemplateParameter[]
  /** Prompt template containing `{{name}}` placeholders. */
  readonly promptTemplate: string
  /** Default SOP to execute. */
  readonly targetSopId?: string | undefined
  /** Default executor override. */
  readonly targetExecutorId?: string | undefined
  /** Default model override. */
  readonly targetModel?: string | undefined
  /** MCP tools required by the task. */
  readonly requiredMcpTools: readonly string[]
  /** Skills required by the task. */
  readonly requiredSkills: readonly string[]
  /** Whether the task needs a workspace sandbox. */
  readonly workspaceRequired: boolean
  /** Digest of the published template. */
  readonly digest?: string | undefined
  /** Whether the template ships built-in. */
  readonly builtin: boolean
  /** Creator identifier. */
  readonly createdBy: string
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
  /** Publish time. */
  readonly publishedAt?: string | undefined
}

/** Input to create a template draft. */
export interface TeamTemplateInput {
  /** Template identifier. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Description. */
  readonly description?: string
  /** Category. */
  readonly category?: TeamTaskTemplateCategory
  /** Declared parameters. */
  readonly parameters?: readonly TeamTemplateParameter[]
  /** Prompt template. */
  readonly promptTemplate: string
  /** Default SOP. */
  readonly targetSopId?: string
  /** Default executor. */
  readonly targetExecutorId?: string
  /** Default model. */
  readonly targetModel?: string
  /** MCP tools. */
  readonly requiredMcpTools?: readonly string[]
  /** Skills. */
  readonly requiredSkills?: readonly string[]
  /** Workspace requirement. */
  readonly workspaceRequired?: boolean
  /** Creator identifier. */
  readonly createdBy: string
}

/** Partial template update accepted for a draft. */
export type TeamTemplatePatch = Partial<Omit<TeamTemplateInput, 'id' | 'createdBy'>>

/** Render result for a template. */
export interface TeamRenderedTemplate {
  /** Rendered prompt text. */
  readonly text: string
  /** Parameters with defaults resolved. */
  readonly params: Readonly<Record<string, string>>
  /** Template identifier. */
  readonly templateId: string
  /** Template version used. */
  readonly version: number
}

/** Durable scheduled task definition. */
export interface TeamSchedule {
  /** Schedule identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Display name. */
  readonly name: string
  /** Description/context. */
  readonly description: string
  /** 5-field cron expression. */
  readonly cron: string
  /** Fixed offset minutes from UTC (e.g. 480 for Asia/Shanghai). */
  readonly timezoneOffsetMinutes: number
  /** Template identifier when template-driven. */
  readonly templateId?: string | undefined
  /** Pinned template version. */
  readonly templateVersion?: number | undefined
  /** Template parameters. */
  readonly params: Readonly<Record<string, string>>
  /** Target SOP identifier. */
  readonly sopId?: string | undefined
  /** Optional exact SOP version. */
  readonly sopVersion?: number | undefined
  /** Executor override. */
  readonly executorId?: string | undefined
  /** Model override. */
  readonly model?: string | undefined
  /** Workspace sandbox identifier. */
  readonly workspaceId?: string | undefined
  /** Conversation scope for workspace ownership. */
  readonly conversationId?: string | undefined
  /** Permission mode passed to the run. */
  readonly permissionMode?: TeamPermissionMode | undefined
  /** Extra MCP tools granted. */
  readonly mcpTools: readonly string[]
  /** Extra Skills granted. */
  readonly skills: readonly string[]
  /** Whether each firing creates a tracked requirement before SOP dispatch. */
  readonly createRequirement: boolean
  /** Optional requirement title override. */
  readonly requirementTitle?: string | undefined
  /** Whether schedule is enabled. */
  readonly enabled: boolean
  /** Last fire time. */
  readonly lastRunAt?: string | undefined
  /** Last fired run identifier. */
  readonly lastRunId?: string | undefined
  /** Last fire outcome. */
  readonly lastResult?: 'started' | 'succeeded' | 'waiting_approval' | 'failed' | 'skipped' | 'error' | undefined
  /** Last skip/error detail. */
  readonly lastError?: string | undefined
  /** Next scheduled fire time. */
  readonly nextRunAt?: string | undefined
  /** Creator identifier. */
  readonly createdBy: string
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input to create a schedule. */
export interface TeamScheduleCreateInput {
  /** Optional explicit schedule identifier. */
  readonly id?: string
  /** Project identifier. */
  readonly projectId: string
  /** Display name. */
  readonly name: string
  /** Description/context. */
  readonly description?: string
  /** 5-field cron expression. */
  readonly cron: string
  /** Fixed UTC offset minutes (default 0). */
  readonly timezoneOffsetMinutes?: number
  /** Template identifier. */
  readonly templateId?: string
  /** Pinned template version (defaults to latest published). */
  readonly templateVersion?: number
  /** Template parameters. */
  readonly params?: Readonly<Record<string, string>>
  /** Target SOP identifier. */
  readonly sopId?: string
  /** Exact SOP version. */
  readonly sopVersion?: number
  /** Executor override. */
  readonly executorId?: string
  /** Model override. */
  readonly model?: string
  /** Workspace identifier. */
  readonly workspaceId?: string
  /** Conversation identifier. */
  readonly conversationId?: string
  /** Permission mode. */
  readonly permissionMode?: TeamPermissionMode
  /** Extra MCP tools. */
  readonly mcpTools?: readonly string[]
  /** Extra Skills. */
  readonly skills?: readonly string[]
  /** Create a tracked requirement before dispatch. */
  readonly createRequirement?: boolean
  /** Requirement title override. */
  readonly requirementTitle?: string
  /** Enable immediately (default true). */
  readonly enabled?: boolean
  /** Creator identifier. */
  readonly createdBy: string
}

/** Partial schedule update. */
export type TeamSchedulePatch = Partial<Omit<TeamScheduleCreateInput, 'id' | 'projectId' | 'createdBy'>>

/** One schedule firing outcome in a tick. */
export interface TeamScheduleFireResult {
  /** Schedule identifier. */
  readonly scheduleId: string
  /** Project identifier. */
  readonly projectId: string
  /** `started` when dispatched, `skipped` for watermarks, `error` on failure. */
  readonly status: 'started' | 'skipped' | 'error'
  /** Run identifier when dispatched. */
  readonly runId?: string
  /** Requirement identifier when auto-created. */
  readonly requirementId?: string
  /** Run status after start. */
  readonly runStatus?: TeamSopRunStatus
  /** Skip or error reason. */
  readonly reason?: string
}

/** Aggregate tick result. */
export interface TeamScheduleTickResult {
  /** Tick timestamp in epoch milliseconds. */
  readonly nowMs: number
  /** Firing/skip/error outcomes in due order. */
  readonly results: readonly TeamScheduleFireResult[]
}

/** Schedule service construction options. */
export interface TeamScheduleServiceOptions {
  /** Team directory. */
  readonly directory: TeamDirectory
  /** Executor registry. */
  readonly executors: TeamExecutorRegistry
  /** SOP designer. */
  readonly sops: TeamSopDesigner
  /** Run engine. */
  readonly runs: TeamSopRunEngine
  /** Optional approval store for needs-review watermark checks. */
  readonly approvals?: TeamApprovalStore
  /** Optional delivery service for requirement auto-dispatch. */
  readonly delivery?: TeamDeliveryService
  /** Optional workspace manager. */
  readonly workspaces?: TeamSandboxManager
  /** Shared audit ledger. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
  /** Maximum pending approvals per project before skipping due tasks (default 3). */
  readonly maxPendingApprovalsPerProject?: number
  /** Maximum active runs per project before skipping due tasks (default 3). */
  readonly maxActiveRunsPerProject?: number
}

const TEMPLATE_CATEGORIES: readonly TeamTaskTemplateCategory[] = ['bugfix', 'health', 'security', 'dependency', 'requirement', 'custom']
const PERMISSION_MODES: readonly TeamPermissionMode[] = ['confirm', 'auto-review', 'full-auto']
const PARAM_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/u
const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/gu

const BUILTIN_TEMPLATES: readonly Omit<TeamTemplateInput, 'createdBy'>[] = [
  {
    id: 'daily-health-scan',
    name: '每日代码健康度巡检',
    description: '巡检变更范围内的代码健康度、依赖风险与构建状态，输出带证据的巡检报告。',
    category: 'health',
    parameters: [
      { name: 'scope', description: '巡检范围', required: false, defaultValue: 'default branch' },
      { name: 'format', description: '报告格式', required: false, defaultValue: 'markdown' },
    ],
    promptTemplate: '执行代码健康度巡检。巡检范围：{{scope}}；输出格式：{{format}}。列出风险、证据、影响范围和建议修复动作。',
    targetSopId: 'product-proposal',
    requiredMcpTools: [],
    requiredSkills: [],
    workspaceRequired: false,
  },
  {
    id: 'dependency-security-check',
    name: '依赖安全检查',
    description: '检查依赖漏洞、过期版本与许可证风险，必要时进入修复流程。',
    category: 'dependency',
    parameters: [
      { name: 'severity', description: '最低严重级别', required: false, defaultValue: 'medium' },
    ],
    promptTemplate: '执行依赖安全检查，最低严重级别：{{severity}}。输出漏洞清单、证据、升级建议与验证命令。',
    targetSopId: 'bugfix-delivery',
    requiredMcpTools: ['security-scan'],
    requiredSkills: ['dependency-audit'],
    workspaceRequired: true,
  },
  {
    id: 'issue-bugfix',
    name: 'Issue 自动修复',
    description: '拉取或接收 Issue，定位、修复、补回归测试并进入交付门禁。',
    category: 'bugfix',
    parameters: [
      { name: 'issueId', description: 'Issue 或缺陷单编号', required: true },
      { name: 'severity', description: '严重级别', required: false, defaultValue: 'medium' },
    ],
    promptTemplate: '修复 Issue {{issueId}}（严重级别：{{severity}}）。先复现，再最小修复并补回归测试，输出验证证据。',
    targetSopId: 'bugfix-delivery',
    requiredMcpTools: [],
    requiredSkills: [],
    workspaceRequired: true,
  },
  {
    id: 'requirement-intake',
    name: '新需求自动派发',
    description: '将新需求渲染为 SOP 输入并自动创建需求跟踪记录。',
    category: 'requirement',
    parameters: [
      { name: 'title', description: '需求标题', required: true },
      { name: 'summary', description: '需求摘要', required: true },
    ],
    promptTemplate: '新需求：{{title}}\n\n需求摘要：{{summary}}\n\n请完成澄清、方案设计与评审，并输出可执行计划。',
    targetSopId: 'product-proposal',
    requiredMcpTools: [],
    requiredSkills: [],
    workspaceRequired: false,
  },
]

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isCategory(value: string): value is TeamTaskTemplateCategory {
  return TEMPLATE_CATEGORIES.includes(value as TeamTaskTemplateCategory)
}

function normalizeParameters(value: readonly TeamTemplateParameter[] | undefined): TeamTemplateParameter[] {
  const out: TeamTemplateParameter[] = []
  const seen = new Set<string>()
  for (const parameter of value ?? []) {
    const name = requireText(parameter.name, 'template.parameter.name', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    if (!PARAM_NAME.test(name)) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `模板参数名无效：${name}`, { parameter: name })
    }
    if (seen.has(name)) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `模板参数重复：${name}`, { parameter: name })
    seen.add(name)
    if (parameter.defaultValue !== undefined && typeof parameter.defaultValue !== 'string') {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `模板参数默认值必须为字符串：${name}`, { parameter: name })
    }
    out.push({
      name,
      description: parameter.description.trim(),
      required: parameter.required,
      ...(parameter.defaultValue !== undefined ? { defaultValue: parameter.defaultValue } : {}),
    })
  }
  return out
}

function normalizeTextRecord(value: Readonly<Record<string, string>> | undefined, label: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value ?? {})) {
    const name = requireText(key, `${label}.key`, 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    if (typeof raw !== 'string') failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `${label}.${name} 必须为字符串`)
    out[name] = raw
  }
  return out
}

function templateDigest(def: Omit<TeamTaskTemplate, 'digest'>): string {
  return sha256Hex(canonicalJson({
    id: def.id,
    version: def.version,
    name: def.name,
    description: def.description,
    category: def.category,
    parameters: def.parameters,
    promptTemplate: def.promptTemplate,
    targetSopId: def.targetSopId,
    targetExecutorId: def.targetExecutorId,
    targetModel: def.targetModel,
    requiredMcpTools: def.requiredMcpTools,
    requiredSkills: def.requiredSkills,
    workspaceRequired: def.workspaceRequired,
  }))
}

/**
 * Shared versioned parameterized task template market and cron schedule runtime.
 */
export class TeamScheduleService {
  private readonly state: TeamStateFile<{ templates: TeamTaskTemplate[]; schedules: TeamSchedule[] }>
  private readonly directory: TeamDirectory
  private readonly executors: TeamExecutorRegistry
  private readonly sops: TeamSopDesigner
  private readonly runs: TeamSopRunEngine
  private readonly approvals: TeamApprovalStore | undefined
  private readonly delivery: TeamDeliveryService | undefined
  private readonly workspaces: TeamSandboxManager | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly maxPendingApprovalsPerProject: number
  private readonly maxActiveRunsPerProject: number
  private data: { templates: TeamTaskTemplate[]; schedules: TeamSchedule[] }

  /**
   * Open the schedules service and seed built-in published templates.
   * @param filePath - JSON state file path.
   * @param options - collaborators and watermark configuration.
   */
  constructor(filePath: string, options: TeamScheduleServiceOptions) {
    this.state = new TeamStateFile(filePath, 'teamagent.schedules', () => ({ templates: [], schedules: [] }))
    this.directory = options.directory
    this.executors = options.executors
    this.sops = options.sops
    this.runs = options.runs
    this.approvals = options.approvals
    this.delivery = options.delivery
    this.workspaces = options.workspaces
    this.audit = options.audit
    this.now = options.now ?? Date.now
    this.maxPendingApprovalsPerProject = options.maxPendingApprovalsPerProject ?? 3
    this.maxActiveRunsPerProject = options.maxActiveRunsPerProject ?? 3
    const loaded = this.state.load()
    this.data = {
      templates: Array.isArray(loaded.templates) ? loaded.templates : [],
      schedules: Array.isArray(loaded.schedules) ? loaded.schedules : [],
    }
    let seeded = false
    for (const spec of BUILTIN_TEMPLATES) {
      if (this.data.templates.some(item => item.id === spec.id)) continue
      const stamp = new Date(this.now()).toISOString()
      const input: TeamTemplateInput = { ...spec, createdBy: 'builtin' }
      const draft = this.buildTemplate(input, 1, true, 'builtin', stamp, stamp)
      const validation = this.validateTemplate(draft)
      if (validation.length > 0) {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `内置任务模板无效：${spec.id}`, { issues: validation })
      }
      const base: Omit<TeamTaskTemplate, 'digest'> = { ...draft, status: 'published', publishedAt: stamp }
      this.data.templates.push({ ...base, digest: templateDigest(base) })
      seeded = true
    }
    if (seeded) this.persist()
  }

  /**
   * Create a new draft template at version 1.
   * @param input - template definition.
   * @returns draft template.
   */
  createTemplate(input: TeamTemplateInput): TeamTaskTemplate {
    const id = requireText(input.id, 'template.id', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    if (this.data.templates.some(item => item.id === id)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `任务模板标识已存在：${id}`, { templateId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const draft = this.buildTemplate(input, 1, false, requireText(input.createdBy, 'template.createdBy'), stamp, stamp)
    this.data.templates.push(draft)
    this.persist()
    this.audit?.append('teamagent.template.create', { templateId: id, version: 1 }, input.createdBy)
    return draft
  }

  /**
   * Update the latest draft template.
   * @param templateId - template identifier.
   * @param patch - partial draft fields.
   * @returns updated draft.
   */
  updateTemplate(templateId: string, patch: TeamTemplatePatch): TeamTaskTemplate {
    const draft = this.latestTemplateDraft(templateId)
    if (draft === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板没有可编辑草稿：${templateId}`, { templateId })
    }
    const targetSopId = patch.targetSopId ?? draft.targetSopId
    const targetExecutorId = patch.targetExecutorId ?? draft.targetExecutorId
    const targetModel = patch.targetModel ?? draft.targetModel
    const merged: TeamTemplateInput = {
      id: draft.id,
      name: patch.name ?? draft.name,
      description: patch.description ?? draft.description,
      category: patch.category ?? draft.category,
      parameters: patch.parameters ?? draft.parameters,
      promptTemplate: patch.promptTemplate ?? draft.promptTemplate,
      ...(targetSopId !== undefined ? { targetSopId } : {}),
      ...(targetExecutorId !== undefined ? { targetExecutorId } : {}),
      ...(targetModel !== undefined ? { targetModel } : {}),
      requiredMcpTools: patch.requiredMcpTools ?? draft.requiredMcpTools,
      requiredSkills: patch.requiredSkills ?? draft.requiredSkills,
      workspaceRequired: patch.workspaceRequired ?? draft.workspaceRequired,
      createdBy: draft.createdBy,
    }
    const next = this.buildTemplate(
      merged,
      draft.version,
      draft.builtin,
      draft.createdBy,
      draft.createdAt,
      new Date(this.now()).toISOString(),
    )
    this.replaceTemplate(next)
    this.persist()
    this.audit?.append('teamagent.template.update', { templateId, version: next.version }, draft.createdBy)
    return next
  }

  /**
   * Clone the latest published template into a new draft version.
   * @param templateId - template identifier.
   * @returns new draft version.
   */
  createTemplateDraft(templateId: string): TeamTaskTemplate {
    const existing = this.latestTemplateDraft(templateId)
    if (existing !== undefined) return existing
    const history = this.templateHistory(templateId)
    const latestPublished = [...history].reverse().find(item => item.status === 'published')
    if (latestPublished === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板尚未发布，无法创建草稿：${templateId}`, { templateId })
    }
    const stamp = new Date(this.now()).toISOString()
    const draft: TeamTaskTemplate = {
      ...latestPublished,
      version: latestPublished.version + 1,
      status: 'draft',
      digest: undefined,
      publishedAt: undefined,
      updatedAt: stamp,
    }
    this.data.templates.push(draft)
    this.persist()
    this.audit?.append('teamagent.template.draft', { templateId, version: draft.version }, latestPublished.createdBy)
    return draft
  }

  /**
   * Publish a validated template draft, archiving the previous published version.
   * @param templateId - template identifier.
   * @param version - optional draft version; defaults to latest draft.
   * @returns published template with digest.
   */
  publishTemplate(templateId: string, version?: number): TeamTaskTemplate {
    let draft: TeamTaskTemplate | undefined
    if (version !== undefined) {
      draft = this.data.templates.find(item => item.id === templateId && item.version === version)
    } else {
      draft = this.latestTemplateDraft(templateId)
    }
    if (draft === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `任务模板草稿不存在：${templateId}`, { templateId, version })
    if (draft.status !== 'draft') {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板版本不是草稿：${templateId}@${draft.version}`, { templateId })
    }
    const issues = this.validateTemplate(draft)
    if (issues.length > 0) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板校验失败：${templateId}@${draft.version}`, { templateId, issues })
    }
    const stamp = new Date(this.now()).toISOString()
    this.data.templates = this.data.templates.map((item) => {
      if (item.id !== templateId) return item
      if (item.status !== 'published') return item
      return { ...item, status: 'archived', updatedAt: stamp }
    })
    const base: Omit<TeamTaskTemplate, 'digest'> = {
      ...draft,
      status: 'published',
      publishedAt: stamp,
      updatedAt: stamp,
    }
    const published: TeamTaskTemplate = { ...base, digest: templateDigest(base) }
    this.replaceTemplate(published)
    this.persist()
    this.audit?.append('teamagent.template.publish', { templateId, version: published.version, digest: published.digest }, draft.createdBy)
    return published
  }

  /**
   * Get a template version, defaulting to the latest published version.
   * @param templateId - template identifier.
   * @param version - optional exact version.
   * @returns template.
   */
  getTemplate(templateId: string, version?: number): TeamTaskTemplate {
    if (version !== undefined) {
      const exact = this.data.templates.find(item => item.id === templateId && item.version === version)
      if (exact === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `任务模板版本不存在：${templateId}@${version}`, { templateId, version })
      return exact
    }
    const history = this.templateHistory(templateId)
    const published = [...history].reverse().find(item => item.status === 'published')
    if (published !== undefined) return published
    const latest = history.at(-1)
    if (latest === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `任务模板不存在：${templateId}`, { templateId })
    return latest
  }

  /**
   * List latest version of every template.
   * @returns templates.
   */
  listTemplates(): readonly TeamTaskTemplate[] {
    const latest = new Map<string, TeamTaskTemplate>()
    for (const item of this.data.templates) {
      const current = latest.get(item.id)
      if (current === undefined || item.version > current.version) latest.set(item.id, item)
    }
    return [...latest.values()]
  }

  /**
   * List all versions of one template.
   * @param templateId - template identifier.
   * @returns version history ascending.
   */
  templateHistory(templateId: string): readonly TeamTaskTemplate[] {
    const versions = this.data.templates.filter(item => item.id === templateId).sort((left, right) => left.version - right.version)
    if (versions.length === 0) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `任务模板不存在：${templateId}`, { templateId })
    return versions
  }

  /**
   * Render a published (or pinned) template with parameters.
   * @param templateId - template identifier.
   * @param params - parameter values.
   * @param version - optional exact version; archived published versions remain renderable.
   * @returns rendered prompt and resolved parameters.
   */
  renderTemplate(templateId: string, params: Readonly<Record<string, string>> = {}, version?: number): TeamRenderedTemplate {
    const template = this.resolveRenderableTemplate(templateId, version)
    const resolved: Record<string, string> = {}
    for (const parameter of template.parameters) {
      const raw = params[parameter.name]
      const value = raw !== undefined ? raw : parameter.defaultValue
      if (parameter.required && (value === undefined || value.trim().length === 0)) {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板缺少必填参数：${parameter.name}`, { templateId, parameter: parameter.name })
      }
      resolved[parameter.name] = value ?? ''
    }
    const text = template.promptTemplate.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
      return resolved[name] ?? ''
    })
    return { text, params: resolved, templateId: template.id, version: template.version }
  }

  /**
   * Create a scheduled task after validating cron, template, SOP, workspace and permissions.
   * @param input - schedule definition.
   * @returns persisted schedule.
   */
  createSchedule(input: TeamScheduleCreateInput): TeamSchedule {
    const creatorId = requireText(input.createdBy, 'schedule.createdBy')
    const projectId = requireText(input.projectId, 'schedule.projectId')
    const id = requireText(input.id ?? `sch_${randomUUID()}`, 'schedule.id')
    if (this.data.schedules.some(item => item.id === id)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `定时任务标识已存在：${id}`, { scheduleId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const normalized = this.normalizeSchedule(id, projectId, creatorId, {
      name: input.name,
      description: input.description,
      cron: input.cron,
      timezoneOffsetMinutes: input.timezoneOffsetMinutes,
      templateId: input.templateId,
      templateVersion: input.templateVersion,
      params: input.params,
      sopId: input.sopId,
      sopVersion: input.sopVersion,
      executorId: input.executorId,
      model: input.model,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      permissionMode: input.permissionMode,
      mcpTools: input.mcpTools,
      skills: input.skills,
      createRequirement: input.createRequirement,
      requirementTitle: input.requirementTitle,
      enabled: input.enabled ?? true,
    }, stamp, stamp)
    this.data.schedules.push(normalized)
    this.persist()
    this.audit?.append('teamagent.schedule.create', {
      scheduleId: id,
      projectId,
      cron: normalized.cron,
      templateId: normalized.templateId,
      nextRunAt: normalized.nextRunAt,
    }, creatorId)
    return normalized
  }

  /**
   * Update an existing schedule; omitted fields keep their current values.
   * @param scheduleId - schedule identifier.
   * @param actorId - member with schedule capability.
   * @param patch - partial update.
   * @returns updated schedule.
   */
  updateSchedule(scheduleId: string, actorId: string, patch: TeamSchedulePatch): TeamSchedule {
    const existing = this.getSchedule(scheduleId)
    this.directory.requireCapability(existing.projectId, actorId, 'schedule')
    const stamp = new Date(this.now()).toISOString()
    const merged = {
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      cron: patch.cron ?? existing.cron,
      timezoneOffsetMinutes: patch.timezoneOffsetMinutes ?? existing.timezoneOffsetMinutes,
      templateId: patch.templateId ?? existing.templateId,
      templateVersion: patch.templateId !== undefined && patch.templateId !== existing.templateId
        ? undefined
        : patch.templateVersion ?? existing.templateVersion,
      params: patch.params ?? existing.params,
      sopId: patch.sopId ?? existing.sopId,
      sopVersion: patch.sopVersion ?? existing.sopVersion,
      executorId: patch.executorId ?? existing.executorId,
      model: patch.model ?? existing.model,
      workspaceId: patch.workspaceId ?? existing.workspaceId,
      conversationId: patch.conversationId ?? existing.conversationId,
      permissionMode: patch.permissionMode ?? existing.permissionMode,
      mcpTools: patch.mcpTools ?? existing.mcpTools,
      skills: patch.skills ?? existing.skills,
      createRequirement: patch.createRequirement ?? existing.createRequirement,
      requirementTitle: patch.requirementTitle ?? existing.requirementTitle,
      enabled: patch.enabled ?? existing.enabled,
    }
    const next = this.normalizeSchedule(scheduleId, existing.projectId, existing.createdBy, merged, existing.createdAt, stamp)
    const preserved: TeamSchedule = {
      ...next,
      ...(patch.enabled === false ? { nextRunAt: undefined } : {}),
    }
    this.replaceSchedule(preserved)
    this.persist()
    this.audit?.append('teamagent.schedule.update', { scheduleId, actorId, nextRunAt: preserved.nextRunAt }, actorId)
    return preserved
  }

  /**
   * Enable or disable a schedule.
   * @param scheduleId - schedule identifier.
   * @param enabled - target enabled state.
   * @param actorId - member with schedule capability.
   * @returns updated schedule.
   */
  setScheduleEnabled(scheduleId: string, enabled: boolean, actorId: string): TeamSchedule {
    const existing = this.getSchedule(scheduleId)
    this.directory.requireCapability(existing.projectId, actorId, 'schedule')
    const stampMs = this.now()
    const nextRunAt = enabled
      ? new Date(nextTeamCronMatch(existing.cron, stampMs, existing.timezoneOffsetMinutes)).toISOString()
      : undefined
    const next: TeamSchedule = {
      ...existing,
      enabled,
      nextRunAt,
      updatedAt: new Date(stampMs).toISOString(),
    }
    this.replaceSchedule(next)
    this.persist()
    this.audit?.append('teamagent.schedule.toggle', { scheduleId, enabled, actorId }, actorId)
    return next
  }

  /**
   * Get a schedule by identifier.
   * @param scheduleId - schedule identifier.
   * @returns schedule.
   */
  getSchedule(scheduleId: string): TeamSchedule {
    const found = this.data.schedules.find(item => item.id === scheduleId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `定时任务不存在：${scheduleId}`, { scheduleId })
    return found
  }

  /**
   * List schedules with optional project filter.
   * @param projectId - optional project identifier.
   * @returns schedules.
   */
  listSchedules(projectId?: string): readonly TeamSchedule[] {
    return this.data.schedules.filter(item => projectId === undefined || item.projectId === projectId)
  }

  /**
   * Fire due schedules. Each due schedule advances to its next cron slot; queue
   * watermarks and previous active runs cause a quiet skip with `skipped` audit.
   * @param nowMs - optional epoch milliseconds override for deterministic tests.
   * @returns firing outcomes.
   */
  async tick(nowMs: number = this.now()): Promise<TeamScheduleTickResult> {
    const results: TeamScheduleFireResult[] = []
    const due = this.data.schedules.filter(item => item.enabled && item.nextRunAt !== undefined && Date.parse(item.nextRunAt) <= nowMs)
    for (const schedule of due) {
      const result = await this.fireSchedule(schedule, nowMs)
      results.push(result)
    }
    if (results.length > 0) {
      this.audit?.append('teamagent.schedule.tick', {
        nowMs,
        fired: results.filter(item => item.status === 'started').length,
        skipped: results.filter(item => item.status === 'skipped').length,
        errors: results.filter(item => item.status === 'error').length,
      }, 'system')
    }
    return { nowMs, results }
  }

  private async fireSchedule(schedule: TeamSchedule, nowMs: number): Promise<TeamScheduleFireResult> {
    const stamp = new Date(nowMs).toISOString()
    const nextRunAt = new Date(nextTeamCronMatch(schedule.cron, nowMs, schedule.timezoneOffsetMinutes)).toISOString()
    const finish = (
      patch: Partial<TeamSchedule>,
      outcome: TeamScheduleFireResult,
    ): TeamScheduleFireResult => {
      const next: TeamSchedule = {
        ...schedule,
        ...patch,
        lastRunAt: stamp,
        nextRunAt,
        updatedAt: stamp,
      }
      this.replaceSchedule(next)
      this.persist()
      return outcome
    }
    try {
      // Slot guard: a schedule that already fired in this exact wall-clock minute is not fired twice.
      if (schedule.lastRunAt !== undefined) {
        const lastLocal = new Date(Date.parse(schedule.lastRunAt) + schedule.timezoneOffsetMinutes * 60_000).toISOString().slice(0, 16)
        const nowLocal = new Date(nowMs + schedule.timezoneOffsetMinutes * 60_000).toISOString().slice(0, 16)
        if (lastLocal === nowLocal) {
          return finish({ lastResult: 'skipped', lastError: 'duplicate_slot' }, {
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            status: 'skipped',
            reason: 'duplicate_slot',
          })
        }
      }
      if (schedule.lastRunId !== undefined) {
        const lastRun = this.runs.get(schedule.lastRunId)
        if (lastRun.status === 'pending' || lastRun.status === 'running' || lastRun.status === 'waiting_approval' || lastRun.status === 'paused') {
          return finish({ lastResult: 'skipped', lastError: 'previous_run_active' }, {
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            status: 'skipped',
            runId: lastRun.id,
            reason: 'previous_run_active',
          })
        }
      }
      const activeRuns = this.runs.list({ projectId: schedule.projectId }).filter((run) => {
        return run.status === 'pending' || run.status === 'running' || run.status === 'waiting_approval' || run.status === 'paused'
      })
      if (activeRuns.length >= this.maxActiveRunsPerProject) {
        return finish({ lastResult: 'skipped', lastError: 'active_runs_watermark' }, {
          scheduleId: schedule.id,
          projectId: schedule.projectId,
          status: 'skipped',
          reason: 'active_runs_watermark',
        })
      }
      const pendingApprovals = this.approvals?.pending(schedule.projectId).length ?? 0
      if (pendingApprovals >= this.maxPendingApprovalsPerProject) {
        return finish({ lastResult: 'skipped', lastError: 'needs_review_watermark' }, {
          scheduleId: schedule.id,
          projectId: schedule.projectId,
          status: 'skipped',
          reason: 'needs_review_watermark',
        })
      }
      if (schedule.workspaceId !== undefined) {
        if (this.workspaces === undefined) {
          return finish({ lastResult: 'skipped', lastError: 'workspace_unavailable' }, {
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            status: 'skipped',
            reason: 'workspace_unavailable',
          })
        }
        const workspace = this.workspaces.get(schedule.workspaceId)
        if (workspace.status !== 'ready' && workspace.status !== 'paused') {
          return finish({ lastResult: 'skipped', lastError: 'workspace_unavailable' }, {
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            status: 'skipped',
            reason: 'workspace_unavailable',
          })
        }
      }
      let prompt = ''
      let targetSopId = schedule.sopId
      if (schedule.templateId !== undefined) {
        const template = this.resolveRenderableTemplate(schedule.templateId, schedule.templateVersion)
        const rendered = this.renderTemplate(schedule.templateId, schedule.params, schedule.templateVersion)
        prompt = rendered.text
        if (targetSopId === undefined) targetSopId = template.targetSopId
      } else if (schedule.params['prompt'] !== undefined && schedule.params['prompt'].trim().length > 0) {
        prompt = schedule.params['prompt'].trim()
      } else if (schedule.description.trim().length > 0) {
        prompt = `${schedule.name}\n\n${schedule.description}`
      } else {
        prompt = schedule.name
      }
      if (targetSopId === undefined) {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `定时任务缺少目标 SOP：${schedule.id}`, { scheduleId: schedule.id })
      }
      if (schedule.createRequirement) {
        const delivery = this.delivery
        if (delivery === undefined) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', '定时任务配置了自动建单但未接入交付服务')
        const title = schedule.requirementTitle?.trim() || `${schedule.name} · ${stamp}`
        const requirement = delivery.createRequirement({
          projectId: schedule.projectId,
          title,
          description: prompt,
          authorId: schedule.createdBy,
          labels: ['scheduled', ...(schedule.templateId !== undefined ? [`template:${schedule.templateId}`] : [])],
          source: 'schedule',
        })
        const dispatched = await delivery.dispatchRequirement(requirement.id, {
          actorId: schedule.createdBy,
          sopId: targetSopId,
          ...(schedule.sopVersion !== undefined ? { sopVersion: schedule.sopVersion } : {}),
          ...(schedule.conversationId !== undefined ? { conversationId: schedule.conversationId } : {}),
          ...(schedule.workspaceId !== undefined ? { workspaceId: schedule.workspaceId } : {}),
          ...(schedule.permissionMode !== undefined ? { permissionMode: schedule.permissionMode } : {}),
          ...(schedule.executorId !== undefined ? { executorId: schedule.executorId } : {}),
          ...(schedule.model !== undefined ? { model: schedule.model } : {}),
          ...(schedule.mcpTools.length > 0 ? { mcpTools: schedule.mcpTools } : {}),
          ...(schedule.skills.length > 0 ? { skills: schedule.skills } : {}),
        })
        const run = dispatched.run
        const lastResult = this.resultFromRun(run.status)
        this.audit?.append('teamagent.schedule.fired', {
          scheduleId: schedule.id,
          runId: run.id,
          requirementId: requirement.id,
          runStatus: run.status,
        }, schedule.createdBy)
        return finish({ lastRunId: run.id, lastResult, lastError: undefined }, {
          scheduleId: schedule.id,
          projectId: schedule.projectId,
          status: 'started',
          runId: run.id,
          requirementId: requirement.id,
          runStatus: run.status,
        })
      }
      const run = await this.runs.start({
        projectId: schedule.projectId,
        sopId: targetSopId,
        ...(schedule.sopVersion !== undefined ? { sopVersion: schedule.sopVersion } : {}),
        ...(schedule.conversationId !== undefined ? { conversationId: schedule.conversationId } : {}),
        ...(schedule.workspaceId !== undefined ? { workspaceId: schedule.workspaceId } : {}),
        ...(schedule.permissionMode !== undefined ? { permissionMode: schedule.permissionMode } : {}),
        ...(schedule.executorId !== undefined ? { executorId: schedule.executorId } : {}),
        ...(schedule.model !== undefined ? { model: schedule.model } : {}),
        ...(schedule.mcpTools.length > 0 ? { mcpTools: schedule.mcpTools } : {}),
        ...(schedule.skills.length > 0 ? { skills: schedule.skills } : {}),
        input: prompt,
        ...(schedule.description.trim().length > 0 ? { context: schedule.description } : {}),
        actorId: schedule.createdBy,
      })
      const lastResult = this.resultFromRun(run.status)
      this.audit?.append('teamagent.schedule.fired', {
        scheduleId: schedule.id,
        runId: run.id,
        runStatus: run.status,
      }, schedule.createdBy)
      return finish({ lastRunId: run.id, lastResult, lastError: undefined }, {
        scheduleId: schedule.id,
        projectId: schedule.projectId,
        status: 'started',
        runId: run.id,
        runStatus: run.status,
      })
    } catch (error) {
      const detail = errorMessage(error)
      this.audit?.append('teamagent.schedule.error', { scheduleId: schedule.id, error: detail }, schedule.createdBy)
      return finish({ lastResult: 'error', lastError: detail }, {
        scheduleId: schedule.id,
        projectId: schedule.projectId,
        status: 'error',
        reason: detail,
      })
    }
  }

  private normalizeSchedule(
    id: string,
    projectId: string,
    createdBy: string,
    raw: {
      readonly name: string
      readonly description?: string | undefined
      readonly cron: string
      readonly timezoneOffsetMinutes?: number | undefined
      readonly templateId?: string | undefined
      readonly templateVersion?: number | undefined
      readonly params?: Readonly<Record<string, string>> | undefined
      readonly sopId?: string | undefined
      readonly sopVersion?: number | undefined
      readonly executorId?: string | undefined
      readonly model?: string | undefined
      readonly workspaceId?: string | undefined
      readonly conversationId?: string | undefined
      readonly permissionMode?: TeamPermissionMode | undefined
      readonly mcpTools?: readonly string[] | undefined
      readonly skills?: readonly string[] | undefined
      readonly createRequirement?: boolean | undefined
      readonly requirementTitle?: string | undefined
      readonly enabled?: boolean | undefined
    },
    createdAt: string,
    updatedAt: string,
  ): TeamSchedule {
    const project = this.directory.getProject(projectId)
    this.directory.requireCapability(projectId, createdBy, 'schedule')
    const name = requireText(raw.name, 'schedule.name', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const cron = requireText(raw.cron, 'schedule.cron', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const parsedCron = parseTeamCron(cron)
    const timezoneOffsetMinutes = raw.timezoneOffsetMinutes ?? 0
    if (!Number.isInteger(timezoneOffsetMinutes) || timezoneOffsetMinutes < -720 || timezoneOffsetMinutes > 840) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', 'timezoneOffsetMinutes 必须为 -720 到 840 的整数')
    }
    if (raw.permissionMode !== undefined && !PERMISSION_MODES.includes(raw.permissionMode)) {
      failTeam('AGENTOS_TEAMAGENT_PERMISSION_DENIED', `不支持的权限模式：${raw.permissionMode}`)
    }
    const params = normalizeTextRecord(raw.params, 'schedule.params')
    let template: TeamTaskTemplate | undefined
    let targetSopId = raw.sopId
    let executorId = raw.executorId
    let model = raw.model
    let mcpTools = uniqueTextList(raw.mcpTools ?? [], 'schedule.mcpTools')
    let skills = uniqueTextList(raw.skills ?? [], 'schedule.skills')
    let workspaceRequired = false
    if (raw.templateId !== undefined) {
      template = this.resolveRenderableTemplate(raw.templateId, raw.templateVersion)
      this.renderTemplate(template.id, params, template.version)
      if (targetSopId === undefined) targetSopId = template.targetSopId
      if (executorId === undefined) executorId = template.targetExecutorId
      if (model === undefined) model = template.targetModel
      mcpTools = uniqueTextList([...template.requiredMcpTools, ...mcpTools], 'schedule.mcpTools')
      skills = uniqueTextList([...template.requiredSkills, ...skills], 'schedule.skills')
      workspaceRequired = template.workspaceRequired
    }
    if (targetSopId === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', '定时任务必须指定 SOP 或可解析到目标 SOP 的任务模板')
    }
    this.sops.resolvePublished(targetSopId, raw.sopVersion)
    if (executorId !== undefined && !this.executors.has(executorId)) {
      failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `执行器不可用：${executorId}`, { executorId })
    }
    if (raw.workspaceId !== undefined) {
      if (this.workspaces === undefined) failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', '未配置工作区沙箱管理器')
      const workspace = this.workspaces.get(raw.workspaceId)
      if (workspace.projectId !== project.id) {
        failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '工作区不属于当前项目', { workspaceId: raw.workspaceId, projectId: project.id })
      }
      if (workspace.status !== 'ready' && workspace.status !== 'paused') {
        failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区不可用：${workspace.status}`, { workspaceId: raw.workspaceId })
      }
    } else if (workspaceRequired) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', '该任务模板需要绑定工作区', { templateId: template?.id })
    }
    const createRequirement = raw.createRequirement ?? false
    if (createRequirement) {
      if (this.delivery === undefined) {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', '未接入交付服务，不能自动创建需求')
      }
      this.directory.requireCapability(project.id, createdBy, 'run')
    }
    const enabled = raw.enabled ?? true
    const nextRunAt = enabled
      ? new Date(nextTeamCronMatch(parsedCron, Date.parse(updatedAt), timezoneOffsetMinutes)).toISOString()
      : undefined
    return {
      id,
      projectId,
      name,
      description: raw.description?.trim() ?? '',
      cron: parsedCron.expression,
      timezoneOffsetMinutes,
      ...(template !== undefined ? { templateId: template.id, templateVersion: template.version } : {}),
      params,
      sopId: targetSopId,
      ...(raw.sopVersion !== undefined ? { sopVersion: raw.sopVersion } : {}),
      ...(executorId !== undefined ? { executorId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(raw.workspaceId !== undefined ? { workspaceId: raw.workspaceId } : {}),
      ...(raw.conversationId !== undefined ? { conversationId: raw.conversationId } : {}),
      ...(raw.permissionMode !== undefined ? { permissionMode: raw.permissionMode } : {}),
      mcpTools,
      skills,
      createRequirement,
      ...(raw.requirementTitle !== undefined ? { requirementTitle: raw.requirementTitle } : {}),
      enabled,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      createdBy,
      createdAt,
      updatedAt,
    }
  }

  private buildTemplate(
    input: TeamTemplateInput,
    version: number,
    builtin: boolean,
    createdBy: string,
    createdAt: string,
    updatedAt: string,
  ): TeamTaskTemplate {
    const category = input.category ?? 'custom'
    if (!isCategory(category)) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `不支持的任务模板分类：${String(input.category)}`)
    const parameters = normalizeParameters(input.parameters)
    const promptTemplate = requireText(input.promptTemplate, 'template.promptTemplate', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const categoryValue: TeamTaskTemplateCategory = category
    return {
      id: requireText(input.id, 'template.id', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID'),
      name: requireText(input.name, 'template.name', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID'),
      description: input.description?.trim() ?? '',
      category: categoryValue,
      version,
      status: 'draft',
      parameters,
      promptTemplate,
      ...(input.targetSopId !== undefined ? { targetSopId: input.targetSopId.trim() } : {}),
      ...(input.targetExecutorId !== undefined ? { targetExecutorId: input.targetExecutorId.trim() } : {}),
      ...(input.targetModel !== undefined ? { targetModel: input.targetModel.trim() } : {}),
      requiredMcpTools: uniqueTextList(input.requiredMcpTools ?? [], 'template.requiredMcpTools'),
      requiredSkills: uniqueTextList(input.requiredSkills ?? [], 'template.requiredSkills'),
      workspaceRequired: input.workspaceRequired ?? false,
      builtin,
      createdBy,
      createdAt,
      updatedAt,
    }
  }

  private validateTemplate(template: TeamTaskTemplate): string[] {
    const issues: string[] = []
    if (template.status !== 'draft' && template.status !== 'published') issues.push(`无效模板状态：${template.status}`)
    const declared = new Set(template.parameters.map(parameter => parameter.name))
    for (const match of template.promptTemplate.matchAll(PLACEHOLDER_PATTERN)) {
      const name = match[1]
      if (name !== undefined && !declared.has(name)) issues.push(`模板占位符未声明参数：${name}`)
    }
    if (template.targetSopId !== undefined) {
      try {
        this.sops.resolvePublished(template.targetSopId)
      } catch (error) {
        issues.push(`目标 SOP 不可用：${errorMessage(error)}`)
      }
    }
    if (template.targetExecutorId !== undefined && template.targetExecutorId.length > 0 && !this.executors.has(template.targetExecutorId)) {
      issues.push(`目标执行器不可用：${template.targetExecutorId}`)
    }
    return issues
  }

  private resolveRenderableTemplate(templateId: string, version?: number): TeamTaskTemplate {
    if (version !== undefined) {
      const exact = this.data.templates.find(item => item.id === templateId && item.version === version)
      if (exact === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `任务模板版本不存在：${templateId}@${version}`, { templateId, version })
      if (exact.status === 'draft') {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板版本尚未发布：${templateId}@${version}`, { templateId, version })
      }
      return exact
    }
    const history = this.templateHistory(templateId)
    const published = [...history].reverse().find(item => item.status === 'published')
    if (published === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `任务模板没有已发布版本：${templateId}`, { templateId })
    }
    return published
  }

  private latestTemplateDraft(templateId: string): TeamTaskTemplate | undefined {
    return this.data.templates
      .filter(item => item.id === templateId && item.status === 'draft')
      .sort((left, right) => right.version - left.version)[0]
  }

  private resultFromRun(status: TeamSopRunStatus): NonNullable<TeamSchedule['lastResult']> {
    if (status === 'succeeded') return 'succeeded'
    if (status === 'waiting_approval' || status === 'paused') return 'waiting_approval'
    if (status === 'failed' || status === 'cancelled' || status === 'taken_over') return 'failed'
    return 'started'
  }

  private replaceTemplate(next: TeamTaskTemplate): void {
    this.data.templates = this.data.templates.map(item => (item.id === next.id && item.version === next.version ? next : item))
  }

  private replaceSchedule(next: TeamSchedule): void {
    const exists = this.data.schedules.some(item => item.id === next.id)
    if (exists) this.data.schedules = this.data.schedules.map(item => (item.id === next.id ? next : item))
    else this.data.schedules.push(next)
  }

  private persist(): void {
    this.state.save(this.data)
  }
}

/**
 * Utility used by issue-pull integrations to decide whether a poll time matches a schedule.
 * @param schedule - schedule snapshot.
 * @param nowMs - epoch milliseconds.
 * @returns true when due in the schedule's configured offset.
 */
export function isTeamScheduleDue(schedule: TeamSchedule, nowMs: number): boolean {
  return schedule.enabled && matchesTeamCron(schedule.cron, nowMs, schedule.timezoneOffsetMinutes)
}
