/**
 * TeamAgent SOP designer: five node types, failure/rollback edges, artifact
 * contracts, validation, immutable published versions and built-in delivery SOPs.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/sop
 */

import { canonicalJson, sha256Hex, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import { TeamStateFile } from './io.ts'
import type { TeamArtifactContract, TeamRoleLibrary } from './roles.ts'

/** Supported SOP canvas node types. */
export type TeamSopNodeType = 'agent' | 'script' | 'human_gate' | 'sub_sop' | 'preview'

/** Supported SOP edge kinds. */
export type TeamSopEdgeKind = 'next' | 'failure' | 'rollback'

/** SOP lifecycle status. */
export type TeamSopStatus = 'draft' | 'published' | 'archived'

/** Human gate configuration carried by a `human_gate` node. */
export interface TeamSopGateConfig {
  /** Gate title shown in the needs-review inbox. */
  readonly title: string
  /** Reviewer instructions and report expectations. */
  readonly instructions: string
  /** Authorized approver identifiers or role names (empty means any project member). */
  readonly approvers: readonly string[]
}

/** Sub-SOP reference carried by a `sub_sop` node. */
export interface TeamSubSopReference {
  /** Referenced SOP identifier. */
  readonly sopId: string
  /** Optional exact published version; omitted resolves the latest published version. */
  readonly version?: number
}

/** Preview configuration carried by a `preview` node. */
export interface TeamSopPreviewConfig {
  /** Command that builds the preview artifact. */
  readonly command: string
  /** Artifact slot name for the preview output (defaults to `preview`). */
  readonly artifactName?: string
}

/** One node on an SOP workflow canvas. */
export interface TeamSopNode {
  /** Node identifier unique within the SOP. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Node kind. */
  readonly type: TeamSopNodeType
  /** Role identifier for `agent` nodes. */
  readonly roleId?: string
  /** Instruction passed to the agent for `agent` nodes. */
  readonly instruction?: string
  /** Script text for `script` nodes. */
  readonly script?: string
  /** Script shell for `script` nodes. */
  readonly scriptShell?: 'bash' | 'sh' | 'pwsh'
  /** Gate metadata for `human_gate` nodes. */
  readonly gate?: TeamSopGateConfig
  /** Child SOP reference for `sub_sop` nodes. */
  readonly subSop?: TeamSubSopReference
  /** Preview metadata for `preview` nodes. */
  readonly preview?: TeamSopPreviewConfig
  /** Upstream node ids that must complete before this node becomes ready. */
  readonly dependsOn: readonly string[]
  /** Artifact slot names consumed from upstream nodes. */
  readonly consumes: readonly string[]
  /** Artifact contracts produced by this node. */
  readonly produces: readonly TeamArtifactContract[]
  /** Maximum automatic retries after the first failed attempt (0-5). */
  readonly retryLimit: number
  /** Optional node timeout in milliseconds. */
  readonly timeoutMs?: number
}

/** Directed edge between SOP nodes. */
export interface TeamSopEdge {
  /** Source node identifier. */
  readonly from: string
  /** Target node identifier. */
  readonly to: string
  /** Normal sequencing, failure recovery, or upstream rollback edge. */
  readonly kind: TeamSopEdgeKind
}

/** Immutable SOP version record. */
export interface TeamSopDefinition {
  /** SOP identifier shared by all versions. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Description of the flow purpose. */
  readonly description: string
  /** Monotonic integer version starting at 1. */
  readonly version: number
  /** Draft, current published, or archived published version. */
  readonly status: TeamSopStatus
  /** Nodes in the workflow. */
  readonly nodes: readonly TeamSopNode[]
  /** Sequencing and recovery edges. */
  readonly edges: readonly TeamSopEdge[]
  /** Revision counter incremented on every mutation. */
  readonly revision: number
  /** SHA-256 digest of the published definition. */
  readonly digest?: string
  /** Whether the SOP ships with TeamAgent. */
  readonly builtin: boolean
  /** Creation time. */
  readonly createdAt: string
  /** Last mutation time. */
  readonly updatedAt: string
  /** Publish time for published/archived versions. */
  readonly publishedAt?: string
}

/** Input used to create an SOP draft. */
export interface TeamSopInput {
  /** SOP identifier. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Description. */
  readonly description?: string
  /** Workflow nodes. */
  readonly nodes: readonly TeamSopNode[]
  /** Workflow edges. */
  readonly edges: readonly TeamSopEdge[]
}

/** Partial update accepted for a draft SOP. */
export interface TeamSopPatch {
  /** Display name. */
  readonly name?: string
  /** Description. */
  readonly description?: string
  /** Replacement node list. */
  readonly nodes?: readonly TeamSopNode[]
  /** Replacement edge list. */
  readonly edges?: readonly TeamSopEdge[]
}

/** One SOP validation finding. */
export interface TeamSopValidationIssue {
  /** Stable issue code. */
  readonly code: string
  /** Human-readable message. */
  readonly message: string
  /** Related node identifier when applicable. */
  readonly nodeId?: string
  /** Related edge index when applicable. */
  readonly edgeIndex?: number
}

/** Result of validating an SOP definition. */
export interface TeamSopValidationResult {
  /** True when no issues were found. */
  readonly ok: boolean
  /** Ordered validation issues. */
  readonly issues: readonly TeamSopValidationIssue[]
}

const NODE_TYPES: readonly TeamSopNodeType[] = ['agent', 'script', 'human_gate', 'sub_sop', 'preview']
const EDGE_KINDS: readonly TeamSopEdgeKind[] = ['next', 'failure', 'rollback']
const SHELLS: ReadonlyArray<'bash' | 'sh' | 'pwsh'> = ['bash', 'sh', 'pwsh']
const ARTIFACT_KINDS = ['markdown', 'json', 'patch', 'report', 'test-report', 'preview', 'file'] as const

function normalizeArtifacts(value: readonly TeamArtifactContract[] | undefined, nodeId: string): TeamArtifactContract[] {
  const out: TeamArtifactContract[] = []
  for (const artifact of value ?? []) {
    const name = requireText(artifact.name, `sop.node[${nodeId}].produces.name`)
    if (!ARTIFACT_KINDS.includes(artifact.kind)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${nodeId} 的产物类型无效：${artifact.kind}`, { nodeId })
    }
    if (out.some(item => item.name === name)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${nodeId} 的产物名称重复：${name}`, { nodeId })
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

function normalizeNode(node: TeamSopNode): TeamSopNode {
  const id = requireText(node.id, 'sop.node.id')
  if (!NODE_TYPES.includes(node.type)) {
    failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `不支持的节点类型：${node.type}`, { nodeId: id })
  }
  const retryLimit = node.retryLimit
  if (!Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > 5) {
    failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${id} 的 retryLimit 必须为 0-5 的整数`, { nodeId: id })
  }
  if (node.timeoutMs !== undefined && (!Number.isFinite(node.timeoutMs) || node.timeoutMs <= 0)) {
    failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${id} 的 timeoutMs 必须为正数`, { nodeId: id })
  }
  const base = {
    id,
    name: requireText(node.name, `sop.node[${id}].name`),
    type: node.type,
    dependsOn: uniqueTextList(node.dependsOn, `sop.node[${id}].dependsOn`),
    consumes: uniqueTextList(node.consumes, `sop.node[${id}].consumes`),
    produces: normalizeArtifacts(node.produces, id),
    retryLimit,
    ...(node.timeoutMs !== undefined ? { timeoutMs: node.timeoutMs } : {}),
  }
  if (node.type === 'agent') {
    return {
      ...base,
      roleId: requireText(node.roleId, `sop.node[${id}].roleId`, 'AGENTOS_TEAMAGENT_SOP_INVALID'),
      ...(node.instruction !== undefined ? { instruction: node.instruction.trim() } : {}),
    }
  }
  if (node.type === 'script') {
    const shell = node.scriptShell ?? 'bash'
    if (!SHELLS.includes(shell)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${id} 的脚本 shell 无效：${shell}`, { nodeId: id })
    }
    return {
      ...base,
      script: requireText(node.script, `sop.node[${id}].script`, 'AGENTOS_TEAMAGENT_SOP_INVALID'),
      scriptShell: shell,
    }
  }
  if (node.type === 'human_gate') {
    if (node.gate === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `人工门节点 ${id} 必须配置 gate`, { nodeId: id })
    }
    return {
      ...base,
      gate: {
        title: requireText(node.gate.title, `sop.node[${id}].gate.title`, 'AGENTOS_TEAMAGENT_SOP_INVALID'),
        instructions: requireText(node.gate.instructions, `sop.node[${id}].gate.instructions`, 'AGENTOS_TEAMAGENT_SOP_INVALID'),
        approvers: uniqueTextList(node.gate.approvers, `sop.node[${id}].gate.approvers`),
      },
    }
  }
  if (node.type === 'sub_sop') {
    if (node.subSop === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `子 SOP 节点 ${id} 必须配置 subSop`, { nodeId: id })
    }
    const sopId = requireText(node.subSop.sopId, `sop.node[${id}].subSop.sopId`, 'AGENTOS_TEAMAGENT_SOP_INVALID')
    if (node.subSop.version !== undefined && (!Number.isInteger(node.subSop.version) || node.subSop.version < 1)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 ${id} 的 subSop.version 必须为正整数`, { nodeId: id })
    }
    return {
      ...base,
      subSop: {
        sopId,
        ...(node.subSop.version !== undefined ? { version: node.subSop.version } : {}),
      },
    }
  }
  if (node.preview === undefined) {
    failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `预览节点 ${id} 必须配置 preview`, { nodeId: id })
  }
  return {
    ...base,
    preview: {
      command: requireText(node.preview.command, `sop.node[${id}].preview.command`, 'AGENTOS_TEAMAGENT_SOP_INVALID'),
      artifactName: node.preview.artifactName?.trim() ?? 'preview',
    },
  }
}

function normalizeEdges(edges: readonly TeamSopEdge[]): TeamSopEdge[] {
  const out: TeamSopEdge[] = []
  edges.forEach((edge, index) => {
    const from = requireText(edge.from, `sop.edges[${index}].from`, 'AGENTOS_TEAMAGENT_SOP_INVALID')
    const to = requireText(edge.to, `sop.edges[${index}].to`, 'AGENTOS_TEAMAGENT_SOP_INVALID')
    if (!EDGE_KINDS.includes(edge.kind)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `不支持的边类型：${edge.kind}`, { edgeIndex: index })
    }
    out.push({ from, to, kind: edge.kind })
  })
  return out
}

function buildDigest(def: Omit<TeamSopDefinition, 'digest'>): string {
  return sha256Hex(canonicalJson({
    id: def.id,
    version: def.version,
    name: def.name,
    description: def.description,
    nodes: def.nodes,
    edges: def.edges,
  }))
}

function ancestorIds(nodes: ReadonlyMap<string, TeamSopNode>, edges: readonly TeamSopEdge[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const node of nodes.values()) map.set(node.id, new Set(node.dependsOn))
  for (const edge of edges) {
    if (edge.kind !== 'next') continue
    const set = map.get(edge.to)
    if (set !== undefined) set.add(edge.from)
  }
  const resolved = new Map<string, Set<string>>()
  for (const id of nodes.keys()) {
    const seen = new Set<string>()
    const stack = [...(map.get(id) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop()
      if (next === undefined || next === id || seen.has(next)) continue
      seen.add(next)
      for (const parent of map.get(next) ?? []) stack.push(parent)
    }
    resolved.set(id, seen)
  }
  return resolved
}

function hasCycle(nodes: ReadonlyMap<string, TeamSopNode>, edges: readonly TeamSopEdge[]): string[] {
  const adjacency = new Map<string, string[]>()
  for (const id of nodes.keys()) adjacency.set(id, [])
  for (const edge of edges) {
    if (edge.kind !== 'next') continue
    adjacency.get(edge.from)?.push(edge.to)
  }
  for (const node of nodes.values()) {
    for (const dep of node.dependsOn) adjacency.get(dep)?.push(node.id)
  }
  const state = new Map<string, number>()
  const cycleNodes: string[] = []
  const visit = (id: string): void => {
    const current = state.get(id) ?? 0
    if (current === 1) {
      cycleNodes.push(id)
      return
    }
    if (current === 2) return
    state.set(id, 1)
    for (const next of adjacency.get(id) ?? []) visit(next)
    state.set(id, 2)
  }
  for (const id of nodes.keys()) visit(id)
  return cycleNodes
}

const BUILTIN_SOPS: readonly TeamSopInput[] = [
  {
    id: 'backend-delivery',
    name: '后端交付 SOP',
    description: '规划 → 架构设计 → 后端实现 → 客观验证 → 评审 → 人工审批。',
    nodes: [
      { id: 'plan', name: '规划', type: 'agent', roleId: 'planner', instruction: '拆解需求并输出实现计划与验收清单。', dependsOn: [], consumes: [], produces: [{ name: 'plan', kind: 'markdown', required: true, description: '实现计划' }], retryLimit: 1 },
      { id: 'design', name: '架构设计', type: 'agent', roleId: 'architect', instruction: '基于 plan 输出后端技术设计。', dependsOn: ['plan'], consumes: ['plan'], produces: [{ name: 'design', kind: 'markdown', required: true, description: '技术设计' }], retryLimit: 1 },
      { id: 'implement', name: '后端实现', type: 'agent', roleId: 'backend-engineer', instruction: '按 design 实现最小完整变更。', dependsOn: ['design'], consumes: ['design'], produces: [{ name: 'patch', kind: 'patch', required: true, description: '代码改动' }], retryLimit: 2 },
      { id: 'verify', name: '客观验证', type: 'script', script: 'pnpm test && pnpm run typecheck', scriptShell: 'bash', dependsOn: ['implement'], consumes: ['patch'], produces: [{ name: 'test-report', kind: 'test-report', required: true, description: '验证结果与退出码' }], retryLimit: 0 },
      { id: 'review', name: '代码评审', type: 'agent', roleId: 'reviewer', instruction: '只读评审 patch 与 test-report。', dependsOn: ['verify'], consumes: ['patch', 'test-report'], produces: [{ name: 'review', kind: 'report', required: true, description: '评审报告' }], retryLimit: 1 },
      { id: 'approve', name: '人工验收', type: 'human_gate', gate: { title: '后端交付验收', instructions: '检查验证报告与评审结论后批准或打回。', approvers: ['tech-lead'] }, dependsOn: ['review'], consumes: ['review'], produces: [], retryLimit: 0 },
    ],
    edges: [
      { from: 'plan', to: 'design', kind: 'next' },
      { from: 'design', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'verify', kind: 'next' },
      { from: 'verify', to: 'review', kind: 'next' },
      { from: 'review', to: 'approve', kind: 'next' },
      { from: 'verify', to: 'implement', kind: 'failure' },
      { from: 'review', to: 'implement', kind: 'rollback' },
      { from: 'approve', to: 'implement', kind: 'rollback' },
    ],
  },
  {
    id: 'frontend-delivery',
    name: '前端交付 SOP',
    description: '规划 → 设计 → 前端实现 → 验证 → 评审 → 预览 → 人工审批。',
    nodes: [
      { id: 'plan', name: '规划', type: 'agent', roleId: 'planner', instruction: '拆解页面范围、交互与验收标准。', dependsOn: [], consumes: [], produces: [{ name: 'plan', kind: 'markdown', required: true, description: '前端计划' }], retryLimit: 1 },
      { id: 'design', name: '设计', type: 'agent', roleId: 'architect', instruction: '输出组件、状态与接口设计。', dependsOn: ['plan'], consumes: ['plan'], produces: [{ name: 'design', kind: 'markdown', required: true, description: '前端设计' }], retryLimit: 1 },
      { id: 'implement', name: '前端实现', type: 'agent', roleId: 'frontend-engineer', instruction: '按设计实现页面与交互并自测。', dependsOn: ['design'], consumes: ['design'], produces: [{ name: 'patch', kind: 'patch', required: true, description: '前端改动' }], retryLimit: 2 },
      { id: 'verify', name: '客观验证', type: 'script', script: 'pnpm test && pnpm run build', scriptShell: 'bash', dependsOn: ['implement'], consumes: ['patch'], produces: [{ name: 'test-report', kind: 'test-report', required: true, description: '验证证据' }], retryLimit: 0 },
      { id: 'review', name: '评审', type: 'agent', roleId: 'reviewer', instruction: '评审可访问性、边界与测试证据。', dependsOn: ['verify'], consumes: ['patch', 'test-report'], produces: [{ name: 'review', kind: 'report', required: true, description: '评审结论' }], retryLimit: 1 },
      { id: 'preview', name: '预览构建', type: 'preview', preview: { command: 'pnpm run build:preview', artifactName: 'preview' }, dependsOn: ['review'], consumes: ['review', 'patch'], produces: [{ name: 'preview', kind: 'preview', required: false, description: '界面预览' }], retryLimit: 1 },
      { id: 'approve', name: '人工验收', type: 'human_gate', gate: { title: '前端交付验收', instructions: '查看预览与报告后批准或打回。', approvers: ['design-lead'] }, dependsOn: ['preview'], consumes: ['preview', 'review'], produces: [], retryLimit: 0 },
    ],
    edges: [
      { from: 'plan', to: 'design', kind: 'next' },
      { from: 'design', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'verify', kind: 'next' },
      { from: 'verify', to: 'review', kind: 'next' },
      { from: 'review', to: 'preview', kind: 'next' },
      { from: 'preview', to: 'approve', kind: 'next' },
      { from: 'verify', to: 'implement', kind: 'failure' },
      { from: 'review', to: 'implement', kind: 'rollback' },
      { from: 'approve', to: 'implement', kind: 'rollback' },
    ],
  },
  {
    id: 'bugfix-delivery',
    name: 'Bug 修复 SOP',
    description: '分诊 → 修复与回归测试 → 验证 → 评审 → 人工审批。',
    nodes: [
      { id: 'triage', name: '问题分诊', type: 'agent', roleId: 'planner', instruction: '复现线索、影响范围与修复计划。', dependsOn: [], consumes: [], produces: [{ name: 'analysis', kind: 'markdown', required: true, description: '缺陷分析' }], retryLimit: 1 },
      { id: 'fix', name: '修复', type: 'agent', roleId: 'bug-fixer', instruction: '最小修复并补回归测试。', dependsOn: ['triage'], consumes: ['analysis'], produces: [{ name: 'patch', kind: 'patch', required: true, description: '修复补丁' }, { name: 'regression-test', kind: 'test-report', required: true, description: '回归测试' }], retryLimit: 2 },
      { id: 'verify', name: '验证', type: 'script', script: 'pnpm test', scriptShell: 'bash', dependsOn: ['fix'], consumes: ['patch', 'regression-test'], produces: [{ name: 'verify-report', kind: 'test-report', required: true, description: '验证证据' }], retryLimit: 0 },
      { id: 'review', name: '评审', type: 'agent', roleId: 'reviewer', instruction: '确认修复范围与回归证据。', dependsOn: ['verify'], consumes: ['patch', 'verify-report'], produces: [{ name: 'review', kind: 'report', required: true, description: '评审结论' }], retryLimit: 1 },
      { id: 'approve', name: '人工验收', type: 'human_gate', gate: { title: 'Bug 修复验收', instructions: '确认缺陷已修复且未扩大范围。', approvers: ['qa-lead'] }, dependsOn: ['review'], consumes: ['review'], produces: [], retryLimit: 0 },
    ],
    edges: [
      { from: 'triage', to: 'fix', kind: 'next' },
      { from: 'fix', to: 'verify', kind: 'next' },
      { from: 'verify', to: 'review', kind: 'next' },
      { from: 'review', to: 'approve', kind: 'next' },
      { from: 'verify', to: 'fix', kind: 'failure' },
      { from: 'review', to: 'fix', kind: 'rollback' },
      { from: 'approve', to: 'fix', kind: 'rollback' },
    ],
  },
  {
    id: 'product-proposal',
    name: '产品方案 SOP',
    description: '需求梳理 → 方案设计 → 评审 → 人工确认。',
    nodes: [
      { id: 'research', name: '需求梳理', type: 'agent', roleId: 'product-manager', instruction: '输出需求、非目标与验收标准。', dependsOn: [], consumes: [], produces: [{ name: 'requirements', kind: 'markdown', required: true, description: '需求文档' }], retryLimit: 1 },
      { id: 'design', name: '方案设计', type: 'agent', roleId: 'architect', instruction: '给出方案取舍、风险与里程碑。', dependsOn: ['research'], consumes: ['requirements'], produces: [{ name: 'design', kind: 'markdown', required: true, description: '产品方案' }], retryLimit: 1 },
      { id: 'review', name: '方案评审', type: 'agent', roleId: 'reviewer', instruction: '审查目标一致性、风险与遗漏。', dependsOn: ['design'], consumes: ['design'], produces: [{ name: 'review', kind: 'report', required: true, description: '评审报告' }], retryLimit: 1 },
      { id: 'approve', name: '人工确认', type: 'human_gate', gate: { title: '产品方案确认', instructions: '确认范围与方案后批准。', approvers: ['product-lead'] }, dependsOn: ['review'], consumes: ['review'], produces: [], retryLimit: 0 },
    ],
    edges: [
      { from: 'research', to: 'design', kind: 'next' },
      { from: 'design', to: 'review', kind: 'next' },
      { from: 'review', to: 'approve', kind: 'next' },
      { from: 'review', to: 'design', kind: 'rollback' },
    ],
  },
]

/**
 * SOP designer and versioned registry with deterministic validation.
 */
export class TeamSopDesigner {
  private readonly state: TeamStateFile<{ items: TeamSopDefinition[] }>
  private readonly roles: TeamRoleLibrary
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private items: TeamSopDefinition[]

  /**
   * Open the SOP registry, seeding built-in published SOPs on first use.
   * @param filePath - JSON state file path.
   * @param roles - role library used to validate agent node bindings.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   */
  constructor(filePath: string, roles: TeamRoleLibrary, audit?: AuditLedger, now: () => number = Date.now) {
    this.state = new TeamStateFile(filePath, 'teamagent.sops', () => ({ items: [] }))
    this.roles = roles
    this.audit = audit
    this.now = now
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
    let seeded = false
    for (const spec of BUILTIN_SOPS) {
      if (!this.items.some(item => item.id === spec.id)) {
        const stamp = new Date(this.now()).toISOString()
        const nodes = spec.nodes.map(normalizeNode)
        const edges = normalizeEdges(spec.edges)
        const draft: Omit<TeamSopDefinition, 'digest'> = {
          id: spec.id,
          name: spec.name,
          description: spec.description ?? '',
          version: 1,
          status: 'published',
          nodes,
          edges,
          revision: 1,
          builtin: true,
          createdAt: stamp,
          updatedAt: stamp,
          publishedAt: stamp,
        }
        const validation = this.validateDraft(draft)
        if (!validation.ok) {
          failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `内置 SOP 校验失败：${spec.id}`, { issues: validation.issues })
        }
        this.items.push({ ...draft, digest: buildDigest(draft) })
        seeded = true
      }
    }
    if (seeded) this.persist()
  }

  /**
   * Create a new draft SOP at version 1.
   * @param input - SOP definition.
   * @returns persisted draft definition.
   */
  create(input: TeamSopInput): TeamSopDefinition {
    const id = requireText(input.id, 'sop.id')
    if (this.items.some(item => item.id === id)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `SOP 标识已存在：${id}`, { sopId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const draft: TeamSopDefinition = {
      id,
      name: requireText(input.name, 'sop.name'),
      description: input.description?.trim() ?? '',
      version: 1,
      status: 'draft',
      nodes: input.nodes.map(normalizeNode),
      edges: normalizeEdges(input.edges),
      revision: 1,
      builtin: false,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.assertUniqueNodeIds(draft.nodes)
    this.items.push(draft)
    this.persist()
    this.audit?.append('teamagent.sop.create', { sopId: id, version: 1 }, 'system')
    return draft
  }

  /**
   * Update a draft SOP; published/archived versions are immutable.
   * @param sopId - SOP identifier.
   * @param patch - partial draft fields.
   * @returns updated draft.
   */
  update(sopId: string, patch: TeamSopPatch): TeamSopDefinition {
    const target = this.latestDraft(sopId)
    if (target === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `SOP 没有可编辑草稿：${sopId}`, { sopId })
    }
    const nextNodes = patch.nodes !== undefined ? patch.nodes.map(normalizeNode) : target.nodes.map(normalizeNode)
    const next: TeamSopDefinition = {
      ...target,
      name: patch.name !== undefined ? requireText(patch.name, 'sop.name') : target.name,
      description: patch.description !== undefined ? patch.description.trim() : target.description,
      nodes: nextNodes,
      edges: patch.edges !== undefined ? normalizeEdges(patch.edges) : target.edges,
      revision: target.revision + 1,
      updatedAt: new Date(this.now()).toISOString(),
    }
    this.assertUniqueNodeIds(next.nodes)
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.sop.update', { sopId, version: next.version, revision: next.revision }, 'system')
    return next
  }

  /**
   * Clone the latest published SOP into a new draft version.
   * @param sopId - SOP identifier.
   * @returns new draft version.
   */
  createDraft(sopId: string): TeamSopDefinition {
    const existingDraft = this.latestDraft(sopId)
    if (existingDraft !== undefined) return existingDraft
    const history = this.history(sopId)
    const latestPublished = [...history].reverse().find(item => item.status === 'published')
    if (latestPublished === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `SOP 尚未发布，无法创建新草稿：${sopId}`, { sopId })
    }
    const stamp = new Date(this.now()).toISOString()
    const draft: TeamSopDefinition = {
      id: latestPublished.id,
      name: latestPublished.name,
      description: latestPublished.description,
      version: latestPublished.version + 1,
      status: 'draft',
      nodes: latestPublished.nodes.map(normalizeNode),
      edges: normalizeEdges(latestPublished.edges),
      revision: 1,
      builtin: latestPublished.builtin,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.items.push(draft)
    this.persist()
    this.audit?.append('teamagent.sop.draft', { sopId, version: draft.version }, 'system')
    return draft
  }

  /**
   * Publish a validated draft version and archive the previous published version.
   * @param sopId - SOP identifier.
   * @param version - optional draft version; defaults to the latest draft.
   * @returns published definition with digest.
   */
  publish(sopId: string, version?: number): TeamSopDefinition {
    let draft: TeamSopDefinition | undefined
    if (version !== undefined) {
      draft = this.items.find(item => item.id === sopId && item.version === version)
    } else {
      draft = this.latestDraft(sopId)
    }
    if (draft === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 草稿不存在：${sopId}`, { sopId, version })
    if (draft.status !== 'draft') {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `SOP 版本不是草稿，无法发布：${sopId}@${draft.version}`, { sopId, version: draft.version })
    }
    const validation = this.validateDraft(draft)
    if (!validation.ok) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `SOP 校验失败：${sopId}@${draft.version}`, { sopId, issues: validation.issues })
    }
    const stamp = new Date(this.now()).toISOString()
    this.items = this.items.map((item) => {
      if (item.id !== sopId) return item
      if (item.status === 'published') return { ...item, status: 'archived', updatedAt: stamp }
      return item
    })
    const base: Omit<TeamSopDefinition, 'digest'> = {
      ...draft,
      status: 'published',
      revision: draft.revision + 1,
      updatedAt: stamp,
      publishedAt: stamp,
    }
    const published: TeamSopDefinition = { ...base, digest: buildDigest(base) }
    this.replace(published)
    this.persist()
    this.audit?.append('teamagent.sop.publish', { sopId, version: published.version, digest: published.digest }, 'system')
    return published
  }

  /**
   * Archive a published SOP version.
   * @param sopId - SOP identifier.
   * @param version - optional exact version; defaults to current published version.
   * @returns archived definition.
   */
  archive(sopId: string, version?: number): TeamSopDefinition {
    let target: TeamSopDefinition | undefined
    if (version !== undefined) {
      target = this.items.find(item => item.id === sopId && item.version === version && item.status === 'published')
    } else {
      const history = this.history(sopId)
      target = [...history].reverse().find(item => item.status === 'published')
    }
    if (target === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 已发布版本不存在：${sopId}`, { sopId })
    const next: TeamSopDefinition = { ...target, status: 'archived', revision: target.revision + 1, updatedAt: new Date(this.now()).toISOString() }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.sop.archive', { sopId, version: next.version }, 'system')
    return next
  }

  /**
   * Get a specific SOP version, or the latest published (fallback latest draft) version.
   * @param sopId - SOP identifier.
   * @param version - optional exact version.
   * @returns matching SOP definition.
   */
  get(sopId: string, version?: number): TeamSopDefinition {
    if (version !== undefined) {
      const exact = this.items.find(item => item.id === sopId && item.version === version)
      if (exact === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 版本不存在：${sopId}@${version}`, { sopId, version })
      return exact
    }
    const history = this.history(sopId)
    const published = [...history].reverse().find(item => item.status === 'published')
    if (published !== undefined) return published
    const latest = history.at(-1)
    if (latest === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 不存在：${sopId}`, { sopId })
    return latest
  }

  /**
   * Resolve a published SOP for execution, optionally at an exact version.
   * @param sopId - SOP identifier.
   * @param version - optional exact version.
   * @returns published SOP definition.
   */
  resolvePublished(sopId: string, version?: number): TeamSopDefinition {
    if (version !== undefined) {
      const exact = this.items.find(item => item.id === sopId && item.version === version && item.status === 'published')
      if (exact === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 已发布版本不存在：${sopId}@${version}`, { sopId, version })
      return exact
    }
    const history = this.history(sopId)
    const published = [...history].reverse().find(item => item.status === 'published')
    if (published === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 没有已发布版本：${sopId}`, { sopId })
    return published
  }

  /**
   * List the latest version of every SOP.
   * @returns latest SOP versions.
   */
  list(): readonly TeamSopDefinition[] {
    const latest = new Map<string, TeamSopDefinition>()
    for (const item of this.items) {
      const previous = latest.get(item.id)
      if (previous === undefined || item.version > previous.version) latest.set(item.id, item)
    }
    return [...latest.values()]
  }

  /**
   * List all versions of one SOP in ascending version order.
   * @param sopId - SOP identifier.
   * @returns version history.
   */
  history(sopId: string): readonly TeamSopDefinition[] {
    const versions = this.items.filter(item => item.id === sopId).sort((left, right) => left.version - right.version)
    if (versions.length === 0) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `SOP 不存在：${sopId}`, { sopId })
    return versions
  }

  /**
   * Validate an SOP definition against roles, sub-SOPs, graph topology and artifact contracts.
   * @param definition - SOP definition to validate.
   * @returns validation issues.
   */
  validate(definition: TeamSopDefinition): TeamSopValidationResult {
    return this.validateDraft(definition)
  }

  private validateDraft(definition: Omit<TeamSopDefinition, 'digest'> | TeamSopDefinition): TeamSopValidationResult {
    const issues: TeamSopValidationIssue[] = []
    const nodes = new Map<string, TeamSopNode>()
    if (definition.nodes.length === 0) {
      issues.push({ code: 'empty_nodes', message: 'SOP 至少需要一个节点' })
    }
    for (const node of definition.nodes) {
      if (nodes.has(node.id)) {
        issues.push({ code: 'duplicate_node', message: `节点 id 重复：${node.id}`, nodeId: node.id })
      }
      nodes.set(node.id, node)
    }
    for (const node of nodes.values()) {
      if (node.dependsOn.includes(node.id)) {
        issues.push({ code: 'self_dependency', message: `节点 ${node.id} 不能依赖自身`, nodeId: node.id })
      }
      for (const dep of node.dependsOn) {
        if (!nodes.has(dep)) {
          issues.push({ code: 'missing_dependency', message: `节点 ${node.id} 依赖不存在的节点 ${dep}`, nodeId: node.id })
        }
      }
      if (node.type === 'agent') {
        if (node.roleId === undefined || this.roles.find(node.roleId) === undefined) {
          issues.push({ code: 'missing_role', message: `Agent 节点 ${node.id} 引用了不存在的角色 ${node.roleId ?? ''}`, nodeId: node.id })
        }
      }
      if (node.type === 'sub_sop' && node.subSop !== undefined) {
        if (node.subSop.sopId === definition.id) {
          issues.push({ code: 'sub_sop_self', message: `子 SOP 节点 ${node.id} 不能引用自身 SOP`, nodeId: node.id })
        } else {
          try {
            if (node.subSop.version !== undefined) this.resolvePublished(node.subSop.sopId, node.subSop.version)
            else this.resolvePublished(node.subSop.sopId)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            issues.push({ code: 'missing_sub_sop', message: `子 SOP 节点 ${node.id} 引用无效：${message}`, nodeId: node.id })
          }
        }
      }
    }
    definition.edges.forEach((edge, edgeIndex) => {
      if (!nodes.has(edge.from)) {
        issues.push({ code: 'missing_edge_node', message: `边 ${edgeIndex} 的起点不存在：${edge.from}`, edgeIndex })
      }
      if (!nodes.has(edge.to)) {
        issues.push({ code: 'missing_edge_node', message: `边 ${edgeIndex} 的终点不存在：${edge.to}`, edgeIndex })
      }
      if (edge.from === edge.to) {
        issues.push({ code: 'self_edge', message: `边 ${edgeIndex} 不能连接节点自身：${edge.from}`, edgeIndex })
      }
    })
    const cycle = hasCycle(nodes, definition.edges)
    if (cycle.length > 0) {
      issues.push({ code: 'cycle', message: `SOP 的 next/dependsOn 图存在环：${cycle.join(', ')}` })
    }
    const ancestors = ancestorIds(nodes, definition.edges)
    const produced = new Map<string, Set<string>>()
    for (const node of nodes.values()) {
      const upstream = new Set<string>()
      for (const ancestor of ancestors.get(node.id) ?? []) {
        for (const artifact of nodes.get(ancestor)?.produces ?? []) upstream.add(artifact.name)
      }
      for (const consume of node.consumes) {
        if (!upstream.has(consume)) {
          issues.push({ code: 'unproduced_artifact', message: `节点 ${node.id} 消费的产物 ${consume} 没有上游生产者`, nodeId: node.id })
        }
      }
      for (const artifact of node.produces) {
        const owners = produced.get(artifact.name) ?? new Set<string>()
        if (owners.size > 0 && !owners.has(node.id)) {
          issues.push({ code: 'duplicate_artifact', message: `产物 ${artifact.name} 由多个节点声明：${[...owners, node.id].join(', ')}`, nodeId: node.id })
        }
        owners.add(node.id)
        produced.set(artifact.name, owners)
      }
    }
    definition.edges.forEach((edge, edgeIndex) => {
      if (edge.kind === 'rollback') {
        const upstream = ancestors.get(edge.from) ?? new Set<string>()
        if (!upstream.has(edge.to)) {
          issues.push({ code: 'rollback_not_upstream', message: `回退边 ${edge.from} → ${edge.to} 必须指向上游节点`, edgeIndex })
        }
      }
    })
    return { ok: issues.length === 0, issues }
  }

  private assertUniqueNodeIds(nodes: readonly TeamSopNode[]): void {
    const seen = new Set<string>()
    for (const node of nodes) {
      if (seen.has(node.id)) {
        failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `节点 id 重复：${node.id}`, { nodeId: node.id })
      }
      seen.add(node.id)
    }
  }

  private latestDraft(sopId: string): TeamSopDefinition | undefined {
    const drafts = this.items.filter(item => item.id === sopId && item.status === 'draft').sort((left, right) => right.version - left.version)
    return drafts[0]
  }

  private replace(next: TeamSopDefinition): void {
    this.items = this.items.map(item => (item.id === next.id && item.version === next.version ? next : item))
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }
}
