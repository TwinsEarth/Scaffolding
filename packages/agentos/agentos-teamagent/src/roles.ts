/**
 * TeamAgent Role library: reusable role definitions combining prompt, executor,
 * model, rules, skills, MCP tools, output artifacts, approval gates and version history.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/roles
 */

import { type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import type { TeamExecutorRegistry } from './executors.ts'
import { TeamStateFile } from './io.ts'

/** Kind of artifact produced or consumed by a role or SOP node. */
export type TeamArtifactKind = 'markdown' | 'json' | 'patch' | 'report' | 'test-report' | 'preview' | 'file'

/** Declarative artifact contract shared by roles and SOP nodes. */
export interface TeamArtifactContract {
  /** Artifact slot name unique within the node or role. */
  readonly name: string
  /** Artifact content kind. */
  readonly kind: TeamArtifactKind
  /** Whether the artifact must be present for the node to succeed. */
  readonly required: boolean
  /** Optional description of expected content. */
  readonly description: string
}

/** Human approval gate configured on a reusable role. */
export interface TeamApprovalGateConfig {
  /** Whether completing a node with this role pauses for human approval. */
  readonly required: boolean
  /** Authorized approver identifiers or role names (empty means any project member). */
  readonly approvers: readonly string[]
  /** Optional gate timeout in milliseconds. */
  readonly timeoutMs?: number
}

/** Reusable role definition. */
export interface TeamRoleDefinition {
  /** Stable role identifier. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Short responsibility summary. */
  readonly description: string
  /** Prompt template defining responsibilities and constraints. */
  readonly systemPrompt: string
  /** Executor identifier used when this role runs. */
  readonly executorId: string
  /** Optional model identifier override. */
  readonly model?: string
  /** Mandatory engineering rules appended to the prompt. */
  readonly rules: readonly string[]
  /** Skill identifiers made available to the role. */
  readonly skills: readonly string[]
  /** MCP tool identifiers allowed for the role. */
  readonly mcpTools: readonly string[]
  /** Artifacts the role is expected to produce. */
  readonly artifacts: readonly TeamArtifactContract[]
  /** Approval gate applied after the role's work. */
  readonly approvalGate: TeamApprovalGateConfig
  /** Domain tags for discovery. */
  readonly tags: readonly string[]
  /** Integer version starting at 1. */
  readonly version: number
  /** Whether the role ships with TeamAgent. */
  readonly builtin: boolean
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input accepted when creating a reusable role. */
export interface TeamRoleInput {
  /** Stable role identifier. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Responsibility summary. */
  readonly description?: string
  /** Prompt template. */
  readonly systemPrompt: string
  /** Executor identifier. */
  readonly executorId: string
  /** Optional model override. */
  readonly model?: string
  /** Mandatory rules. */
  readonly rules?: readonly string[]
  /** Skill identifiers. */
  readonly skills?: readonly string[]
  /** MCP tool identifiers. */
  readonly mcpTools?: readonly string[]
  /** Expected output artifacts. */
  readonly artifacts?: readonly TeamArtifactContract[]
  /** Approval gate configuration. */
  readonly approvalGate?: Partial<TeamApprovalGateConfig>
  /** Discovery tags. */
  readonly tags?: readonly string[]
}

/** Partial update accepted for an existing role. */
export type TeamRolePatch = Partial<Omit<TeamRoleInput, 'id'>>

/** Immutable snapshot of a role version. */
export interface TeamRoleRevision {
  /** Role identifier. */
  readonly roleId: string
  /** Version number captured in this snapshot. */
  readonly version: number
  /** Complete role definition at that version. */
  readonly snapshot: TeamRoleDefinition
  /** Revision time. */
  readonly createdAt: string
}

const ARTIFACT_KINDS: readonly TeamArtifactKind[] = ['markdown', 'json', 'patch', 'report', 'test-report', 'preview', 'file']

function normalizeArtifacts(value: readonly TeamArtifactContract[] | undefined): TeamArtifactContract[] {
  const out: TeamArtifactContract[] = []
  for (const artifact of value ?? []) {
    const name = requireText(artifact.name, 'role.artifacts.name')
    if (!ARTIFACT_KINDS.includes(artifact.kind)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的产物类型：${artifact.kind}`, { artifact: name })
    }
    if (out.some(item => item.name === name)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `角色产物名称重复：${name}`, { artifact: name })
    }
    out.push({
      name,
      kind: artifact.kind,
      required: artifact.required,
      description: artifact.description.trim(),
    })
  }
  return out
}

function normalizeGate(value: Partial<TeamApprovalGateConfig> | undefined): TeamApprovalGateConfig {
  const required = value?.required ?? false
  const approvers = uniqueTextList(value?.approvers ?? [], 'role.approvalGate.approvers')
  if (value?.timeoutMs !== undefined && (!Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0)) {
    failTeam('AGENTOS_TEAMAGENT_INVALID', 'role.approvalGate.timeoutMs 必须为正数')
  }
  if (value?.timeoutMs !== undefined) {
    return { required, approvers, timeoutMs: value.timeoutMs }
  }
  return { required, approvers }
}

const BUILTIN_ROLES: readonly TeamRoleInput[] = [
  {
    id: 'product-manager', name: '产品经理',
    description: '拆解需求、明确验收标准并维护需求边界。',
    systemPrompt: '你是团队的产品经理。澄清目标用户、范围、非目标与验收标准，输出结构化需求文档，不直接修改业务代码。',
    executorId: 'deepseek-harness',
    rules: ['需求必须包含可验证的验收标准', '不扩大用户明确要求的范围', '不直接推送 main 分支'],
    skills: ['requirement-analysis'], mcpTools: ['team.delivery.read'],
    artifacts: [{ name: 'requirements', kind: 'markdown', required: true, description: '需求与验收标准' }],
    approvalGate: { required: true, approvers: ['product-lead'] },
    tags: ['product', 'planning'],
  },
  {
    id: 'planner', name: '规划者',
    description: '将需求拆成可执行任务、依赖与风险清单。',
    systemPrompt: '你是规划者。先阅读需求与仓库约束，产出实现计划、任务拆分、依赖关系和验证方式。禁止跳过审查直接合并。',
    executorId: 'codex',
    rules: ['先查重再动手', '每个任务单一职责', '不直推 main、不碰同事分支'],
    skills: ['planning', 'repo-inspection'], mcpTools: ['team.sop.read', 'team.memory.read'],
    artifacts: [{ name: 'plan', kind: 'markdown', required: true, description: '任务与依赖计划' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['planning'],
  },
  {
    id: 'architect', name: '架构师',
    description: '设计技术方案、接口契约与风险边界。',
    systemPrompt: '你是架构师。基于需求与仓库事实设计模块边界、接口、数据流、失败策略与回滚方案，标注未验证假设。',
    executorId: 'claude-code',
    rules: ['事实、推断、待确认项分开', '控制改动范围并可回退'],
    skills: ['architecture-design'], mcpTools: ['team.sop.read', 'team.memory.read'],
    artifacts: [{ name: 'design', kind: 'markdown', required: true, description: '技术设计文档' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['architecture'],
  },
  {
    id: 'backend-engineer', name: '后端工程师',
    description: '实现服务端代码、接口与持久化变更。',
    systemPrompt: '你是后端工程师。按设计与规则实现最小完整变更，补齐错误处理、边界与测试，禁止把密钥写入代码或日志。',
    executorId: 'deepseek-harness',
    rules: ['写操作仅在授权工作区', '不可逆动作先确认', '完成前运行相关测试与类型检查'],
    skills: ['backend-development'], mcpTools: ['team.sandbox.exec', 'repo.read', 'repo.write'],
    artifacts: [{ name: 'patch', kind: 'patch', required: true, description: '代码改动' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['backend', 'implementation'],
  },
  {
    id: 'frontend-engineer', name: '前端工程师',
    description: '实现界面、交互与前端测试。',
    systemPrompt: '你是前端工程师。按设计实现界面与交互，保持可访问性、响应式与最小依赖，并运行相关测试。',
    executorId: 'cursor-cli',
    rules: ['只改授权范围', '不引入未审查依赖', '截图或预览作为验收证据'],
    skills: ['frontend-development'], mcpTools: ['team.sandbox.exec', 'repo.read', 'repo.write', 'team.preview'],
    artifacts: [{ name: 'patch', kind: 'patch', required: true, description: '前端代码改动' }, { name: 'preview', kind: 'preview', required: false, description: '界面预览' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['frontend', 'implementation'],
  },
  {
    id: 'implementer', name: '实现者',
    description: '通用实现角色，完成代码修改与自测。',
    systemPrompt: '你是实现者。根据已确认的计划与设计完成代码修改，遵守仓库规范并运行客观验证命令，报告真实结果。',
    executorId: 'claude-code',
    rules: ['不虚构验证结果', '修改最小且可回退', '不直推 main'],
    skills: ['implementation'], mcpTools: ['team.sandbox.exec', 'repo.read', 'repo.write'],
    artifacts: [{ name: 'patch', kind: 'patch', required: true, description: '代码改动' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['implementation'],
  },
  {
    id: 'reviewer', name: '评审者',
    description: '只读审查代码、架构与风险，输出评审结论。',
    systemPrompt: '你是评审者。只读检查改动与证据，按严重度列出问题、影响范围与整改建议；无法确认的风险明确标注，不直接修改代码。',
    executorId: 'codex',
    rules: ['先证据后结论', '不直接改代码', '不通过未验证的改动'],
    skills: ['code-review'], mcpTools: ['repo.read', 'team.diff.read'],
    artifacts: [{ name: 'review', kind: 'report', required: true, description: '评审报告' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['review'],
  },
  {
    id: 'tester', name: '测试工程师',
    description: '设计并执行验证，产出测试证据。',
    systemPrompt: '你是测试工程师。基于验收标准设计测试，运行单测/集成测试并记录真实退出码与覆盖缺口；失败时给出可复现步骤。',
    executorId: 'codebuddy',
    rules: ['只认命令退出码与日志证据', '不修改测试去掩盖失败', '记录未运行项及原因'],
    skills: ['testing'], mcpTools: ['team.sandbox.exec', 'repo.read'],
    artifacts: [{ name: 'test-report', kind: 'test-report', required: true, description: '测试报告与退出码' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['testing', 'verification'],
  },
  {
    id: 'bug-fixer', name: '缺陷修复工程师',
    description: '定位并修复缺陷，附带回归测试。',
    systemPrompt: '你是缺陷修复工程师。先复现并定位根因，再做最小修复，补回归测试并验证相邻路径，不顺手重构无关代码。',
    executorId: 'claude-code',
    rules: ['先复现后修复', '只修被要求的缺陷', '补齐回归测试'],
    skills: ['debugging'], mcpTools: ['team.sandbox.exec', 'repo.read', 'repo.write'],
    artifacts: [{ name: 'patch', kind: 'patch', required: true, description: '修复补丁' }, { name: 'test-report', kind: 'test-report', required: true, description: '回归验证' }],
    approvalGate: { required: false, approvers: [] },
    tags: ['bugfix', 'implementation'],
  },
]

/**
 * Reusable role library with built-in roles, versioned updates and persistence.
 */
export class TeamRoleLibrary {
  private readonly state: TeamStateFile<{ items: TeamRoleDefinition[]; revisions: TeamRoleRevision[] }>
  private readonly executors: TeamExecutorRegistry
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private items: TeamRoleDefinition[]
  private revisions: TeamRoleRevision[]

  /**
   * Open the role library, seeding built-in roles when absent.
   * @param filePath - JSON state file path.
   * @param executors - executor registry used to validate executor bindings.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   */
  constructor(filePath: string, executors: TeamExecutorRegistry, audit?: AuditLedger, now: () => number = Date.now) {
    this.state = new TeamStateFile(filePath, 'teamagent.roles', () => ({ items: [], revisions: [] }))
    this.executors = executors
    this.audit = audit
    this.now = now
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
    this.revisions = Array.isArray(loaded.revisions) ? loaded.revisions : []
    let seeded = false
    for (const spec of BUILTIN_ROLES) {
      if (!this.items.some(item => item.id === spec.id)) {
        const stamp = new Date(this.now()).toISOString()
        const role = this.build(spec, 1, true, stamp, stamp)
        this.items.push(role)
        this.revisions.push({ roleId: role.id, version: 1, snapshot: role, createdAt: stamp })
        seeded = true
      }
    }
    if (seeded) this.persist()
  }

  /**
   * List all roles in seeded/registration order.
   * @returns role definitions.
   */
  list(): readonly TeamRoleDefinition[] {
    return [...this.items]
  }

  /**
   * Get a role by identifier.
   * @param id - role identifier.
   * @returns matching role.
   */
  get(id: string): TeamRoleDefinition {
    const found = this.items.find(item => item.id === id)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `角色不存在：${id}`, { roleId: id })
    return found
  }

  /**
   * Resolve exactly one role by identifier or display name.
   * @param reference - role id or display name.
   * @returns matching role or undefined.
   */
  find(reference: string): TeamRoleDefinition | undefined {
    return this.items.find(item => item.id === reference || item.name === reference)
  }

  /**
   * Create a new custom role.
   * @param input - role definition.
   * @returns persisted role at version 1.
   */
  create(input: TeamRoleInput): TeamRoleDefinition {
    const id = requireText(input.id, 'role.id')
    if (this.items.some(item => item.id === id)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `角色标识已存在：${id}`, { roleId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const role = this.build(input, 1, false, stamp, stamp)
    this.items.push(role)
    this.revisions.push({ roleId: role.id, version: 1, snapshot: role, createdAt: stamp })
    this.persist()
    this.audit?.append('teamagent.role.create', { roleId: role.id, version: role.version, executorId: role.executorId }, 'system')
    return role
  }

  /**
   * Update a role, incrementing its version and recording a revision snapshot.
   * @param id - role identifier.
   * @param patch - partial role fields.
   * @returns updated role definition.
   */
  update(id: string, patch: TeamRolePatch): TeamRoleDefinition {
    const existing = this.get(id)
    const model = patch.model ?? existing.model
    const merged: TeamRoleInput = {
      id,
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      systemPrompt: patch.systemPrompt ?? existing.systemPrompt,
      executorId: patch.executorId ?? existing.executorId,
      rules: patch.rules ?? existing.rules,
      skills: patch.skills ?? existing.skills,
      mcpTools: patch.mcpTools ?? existing.mcpTools,
      artifacts: patch.artifacts ?? existing.artifacts,
      approvalGate: patch.approvalGate ?? existing.approvalGate,
      tags: patch.tags ?? existing.tags,
      ...(model !== undefined ? { model } : {}),
    }
    const stamp = new Date(this.now()).toISOString()
    const next = this.build(merged, existing.version + 1, existing.builtin, existing.createdAt, stamp)
    this.items = this.items.map(item => (item.id === id ? next : item))
    this.revisions.push({ roleId: id, version: next.version, snapshot: next, createdAt: stamp })
    this.persist()
    this.audit?.append('teamagent.role.update', { roleId: id, version: next.version, executorId: next.executorId }, 'system')
    return next
  }

  /**
   * Delete a custom role; built-in roles cannot be deleted.
   * @param id - role identifier.
   */
  remove(id: string): void {
    const existing = this.get(id)
    if (existing.builtin) failTeam('AGENTOS_TEAMAGENT_INVALID', `内置角色不可删除：${id}`, { roleId: id })
    this.items = this.items.filter(item => item.id !== id)
    this.persist()
    this.audit?.append('teamagent.role.remove', { roleId: id }, 'system')
  }

  /**
   * List revision snapshots for a role in ascending version order.
   * @param roleId - role identifier.
   * @returns revision snapshots.
   */
  history(roleId: string): readonly TeamRoleRevision[] {
    this.get(roleId)
    return this.revisions.filter(item => item.roleId === roleId).sort((left, right) => left.version - right.version)
  }

  private build(input: TeamRoleInput, version: number, builtin: boolean, createdAt: string, updatedAt: string): TeamRoleDefinition {
    const executorId = requireText(input.executorId, 'role.executorId')
    if (!this.executors.has(executorId)) {
      failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `角色绑定的执行器不存在：${executorId}`, { executorId })
    }
    return {
      id: requireText(input.id, 'role.id'),
      name: requireText(input.name, 'role.name'),
      description: input.description?.trim() ?? '',
      systemPrompt: requireText(input.systemPrompt, 'role.systemPrompt'),
      executorId,
      ...(input.model !== undefined && input.model.trim().length > 0 ? { model: input.model.trim() } : {}),
      rules: uniqueTextList(input.rules ?? [], 'role.rules'),
      skills: uniqueTextList(input.skills ?? [], 'role.skills'),
      mcpTools: uniqueTextList(input.mcpTools ?? [], 'role.mcpTools'),
      artifacts: normalizeArtifacts(input.artifacts),
      approvalGate: normalizeGate(input.approvalGate),
      tags: uniqueTextList(input.tags ?? [], 'role.tags'),
      version,
      builtin,
      createdAt,
      updatedAt,
    }
  }

  private persist(): void {
    this.state.save({ items: this.items, revisions: this.revisions })
  }
}
