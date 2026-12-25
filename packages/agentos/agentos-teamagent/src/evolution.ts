/**
 * TeamAgent engineering-level RSI (Recursive Self-Improvement): post-run review,
 * 0-100 health scoring, structured prescriptions, and one-click application back
 * into SOP topology, role rules and objective approval gates.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/evolution
 */

import { type AuditLedger, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import { TeamStateFile } from './io.ts'
import type { TeamRoleLibrary } from './roles.ts'
import type { TeamSopRunEngine } from './runs.ts'
import type { TeamSopDesigner, TeamSopEdge, TeamSopNode } from './sop.ts'

/** Prescription target kind. */
export type TeamPrescriptionKind = 'sop' | 'role' | 'gate'

/** Prescription item application status. */
export type TeamPrescriptionItemStatus = 'proposed' | 'applied' | 'dismissed'

/** Prescription aggregate status derived from item states. */
export type TeamPrescriptionStatus = 'proposed' | 'applied' | 'dismissed'

/** Extra objective script gate proposed for an SOP. */
export interface TeamGateAddition {
  /** New script node identifier. */
  readonly nodeId: string
  /** Display name. */
  readonly name: string
  /** Shell command whose exit code is the objective gate. */
  readonly command: string
  /** Node after which the gate is inserted. */
  readonly afterNodeId: string
  /** Artifact slot produced by the gate. */
  readonly artifactName: string
  /** Optional timeout. */
  readonly timeoutMs?: number
}

/** Structured SOP prescription patch. */
export interface TeamSopPrescriptionPatch {
  /** Per-node new retry limits. */
  readonly retryLimit?: Readonly<Record<string, number>>
  /** Failure edges to add. */
  readonly failureEdges?: readonly { readonly from: string; readonly to: string }[]
  /** Objective script gate to insert after a node. */
  readonly addGate?: TeamGateAddition
}

/** Structured role prescription patch. */
export interface TeamRolePrescriptionPatch {
  /** Rules appended to the role definition (防呆记忆). */
  readonly appendRules?: readonly string[]
  /** Force the role approval gate on. */
  readonly requireApprovalGate?: boolean
}

/** One independently applicable prescription item. */
export interface TeamPrescriptionItem {
  /** Stable item identifier. */
  readonly id: string
  /** Prescription category. */
  readonly kind: TeamPrescriptionKind
  /** Target SOP identifier. */
  readonly targetSopId?: string | undefined
  /** Target SOP version the prescription was derived from. */
  readonly targetSopVersion?: number | undefined
  /** Target role identifier. */
  readonly targetRoleId?: string | undefined
  /** Human-readable summary. */
  readonly summary: string
  /** SOP patch when targeting an SOP. */
  readonly sopPatch?: TeamSopPrescriptionPatch | undefined
  /** Role patch when targeting a role. */
  readonly rolePatch?: TeamRolePrescriptionPatch | undefined
  /** Application status. */
  readonly status: TeamPrescriptionItemStatus
  /** Application timestamp. */
  readonly appliedAt?: string | undefined
  /** Published SOP version produced by applying this item. */
  readonly appliedSopVersion?: number | undefined
  /** Role version produced by applying this item. */
  readonly appliedRoleVersion?: number | undefined
}

/** Post-run evolution prescription. */
export interface TeamPrescription {
  /** Prescription identifier. */
  readonly id: string
  /** Source run identifier. */
  readonly runId: string
  /** Project identifier. */
  readonly projectId: string
  /** Source SOP identifier. */
  readonly sopId: string
  /** Source SOP version. */
  readonly sopVersion: number
  /** Health score 0-100. */
  readonly healthScore: number
  /** Diagnostic findings. */
  readonly diagnosis: readonly string[]
  /** Applicable prescription items. */
  readonly items: readonly TeamPrescriptionItem[]
  /** Aggregate status. */
  readonly status: TeamPrescriptionStatus
  /** Review timestamp. */
  readonly createdAt: string
  /** Last application/dismiss timestamp. */
  readonly updatedAt: string
  /** Last applied timestamp when fully applied. */
  readonly appliedAt?: string | undefined
}

/** Options for reviewing a run. */
export interface TeamReviewRunOptions {
  /** Automatically apply every proposed item after review. */
  readonly autoApply?: boolean
  /** Optional objective gate command to append when a run fails. */
  readonly gateCommand?: string
}

/** Result of applying a prescription. */
export interface TeamPrescriptionApplyResult {
  /** Updated prescription. */
  readonly prescription: TeamPrescription
  /** Item ids applied in this call. */
  readonly appliedItemIds: readonly string[]
  /** SOP versions published by this call keyed by SOP id. */
  readonly sopVersions: Readonly<Record<string, number>>
  /** Role versions produced by this call keyed by role id. */
  readonly roleVersions: Readonly<Record<string, number>>
}

/** Options for applying a prescription. */
export interface TeamPrescriptionApplyOptions {
  /** Restrict application to these item ids. */
  readonly itemIds?: readonly string[]
  /** Actor recorded in the audit ledger. */
  readonly actorId?: string
}

/** Evolution service options. */
export interface TeamEvolutionServiceOptions {
  /** Run engine. */
  readonly runs: TeamSopRunEngine
  /** SOP designer. */
  readonly sops: TeamSopDesigner
  /** Role library. */
  readonly roles: TeamRoleLibrary
  /** Shared audit ledger. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
}

const MAX_RETRY_LIMIT = 5

function clampScore(value: number): number {
  if (value < 0) return 0
  if (value > 100) return 100
  return Math.round(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function aggregateStatus(items: readonly TeamPrescriptionItem[]): TeamPrescriptionStatus {
  if (items.length > 0 && items.every(item => item.status === 'applied')) return 'applied'
  if (items.length > 0 && items.every(item => item.status === 'dismissed' || item.status === 'applied') && items.some(item => item.status === 'dismissed')) {
    return 'dismissed'
  }
  return 'proposed'
}

function applySopPatch(
  sops: TeamSopDesigner,
  sopId: string,
  patch: TeamSopPrescriptionPatch,
): { readonly version: number } {
  const draft = sops.createDraft(sopId)
  let nodes: TeamSopNode[] = draft.nodes.map(node => ({
    ...node,
    dependsOn: [...node.dependsOn],
    consumes: [...node.consumes],
    produces: node.produces.map(item => ({ ...item })),
  }))
  const edges: TeamSopEdge[] = draft.edges.map(edge => ({ ...edge }))
  if (patch.retryLimit !== undefined) {
    for (const [nodeId, retryLimit] of Object.entries(patch.retryLimit)) {
      if (!Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > MAX_RETRY_LIMIT) {
        failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方重试上限无效：${retryLimit}`, { nodeId, retryLimit })
      }
      if (!nodes.some(node => node.id === nodeId)) {
        failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方引用了不存在的节点：${nodeId}`, { sopId, nodeId })
      }
      nodes = nodes.map(node => (node.id === nodeId ? { ...node, retryLimit } : node))
    }
  }
  for (const edge of patch.failureEdges ?? []) {
    if (!nodes.some(node => node.id === edge.from)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方失败边起点不存在：${edge.from}`, { sopId, nodeId: edge.from })
    }
    if (!nodes.some(node => node.id === edge.to)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方失败边终点不存在：${edge.to}`, { sopId, nodeId: edge.to })
    }
    if (edge.from === edge.to) failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', '处方失败边不能指向自身', { sopId, nodeId: edge.from })
    const exists = edges.some(item => item.from === edge.from && item.to === edge.to && item.kind === 'failure')
    if (!exists) edges.push({ from: edge.from, to: edge.to, kind: 'failure' })
  }
  if (patch.addGate !== undefined) {
    const gate = patch.addGate
    if (nodes.some(node => node.id === gate.nodeId)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方门禁节点已存在：${gate.nodeId}`, { sopId, nodeId: gate.nodeId })
    }
    if (!nodes.some(node => node.id === gate.afterNodeId)) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方门禁插入点不存在：${gate.afterNodeId}`, { sopId, nodeId: gate.afterNodeId })
    }
    if (nodes.some(node => node.produces.some(artifact => artifact.name === gate.artifactName))) {
      failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方门禁产物名冲突：${gate.artifactName}`, { sopId })
    }
    const gateNode: TeamSopNode = {
      id: gate.nodeId,
      name: gate.name,
      type: 'script',
      script: requireText(gate.command, 'prescription.gate.command', 'AGENTOS_TEAMAGENT_SOP_INVALID'),
      scriptShell: 'bash',
      dependsOn: [gate.afterNodeId],
      consumes: [],
      produces: [{ name: gate.artifactName, kind: 'test-report', required: true, description: 'RSI objective gate result' }],
      retryLimit: 0,
      ...(gate.timeoutMs !== undefined ? { timeoutMs: gate.timeoutMs } : {}),
    }
    const downstreamIds: string[] = []
    nodes = nodes.map((node) => {
      if (!node.dependsOn.includes(gate.afterNodeId)) return node
      downstreamIds.push(node.id)
      const dependsOn = node.dependsOn.includes(gate.nodeId) ? node.dependsOn : [...node.dependsOn, gate.nodeId]
      return { ...node, dependsOn }
    })
    nodes.push(gateNode)
    const hasNext = edges.some(edge => edge.from === gate.afterNodeId && edge.to === gate.nodeId && edge.kind === 'next')
    if (!hasNext) edges.push({ from: gate.afterNodeId, to: gate.nodeId, kind: 'next' })
    for (const downstreamId of downstreamIds) {
      const exists = edges.some(edge => edge.from === gate.nodeId && edge.to === downstreamId && edge.kind === 'next')
      if (!exists) edges.push({ from: gate.nodeId, to: downstreamId, kind: 'next' })
    }
  }
  const updated = sops.update(sopId, { nodes, edges })
  const validation = sops.validate(updated)
  if (!validation.ok) {
    failTeam('AGENTOS_TEAMAGENT_SOP_INVALID', `处方应用后 SOP 校验失败：${sopId}`, { issues: validation.issues })
  }
  const published = sops.publish(sopId, updated.version)
  return { version: published.version }
}

/**
 * Reviews completed/failed runs, scores health, emits structured improvement
 * prescriptions and applies them back into SOP and role assets.
 */
export class TeamEvolutionService {
  private readonly state: TeamStateFile<{ prescriptions: TeamPrescription[] }>
  private readonly runs: TeamSopRunEngine
  private readonly sops: TeamSopDesigner
  private readonly roles: TeamRoleLibrary
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private data: { prescriptions: TeamPrescription[] }

  /**
   * Open the evolution store.
   * @param filePath - JSON state file path.
   * @param options - run/SOP/role collaborators.
   */
  constructor(filePath: string, options: TeamEvolutionServiceOptions) {
    this.state = new TeamStateFile(filePath, 'teamagent.evolution', () => ({ prescriptions: [] }))
    this.runs = options.runs
    this.sops = options.sops
    this.roles = options.roles
    this.audit = options.audit
    this.now = options.now ?? Date.now
    const loaded = this.state.load()
    this.data = { prescriptions: Array.isArray(loaded.prescriptions) ? loaded.prescriptions : [] }
  }

  /**
   * Review one run and produce (or return the existing) prescription. The review
   * is deterministic; a second call for the same run returns the stored record.
   * @param runId - run identifier.
   * @param options - optional auto-apply and gate command.
   * @returns prescription record.
   */
  reviewRun(runId: string, options: TeamReviewRunOptions = {}): TeamPrescription {
    const existing = this.data.prescriptions.find(item => item.runId === runId)
    if (existing !== undefined) {
      if (options.autoApply === true && existing.status === 'proposed') {
        return this.applyPrescription(existing.id, {}).prescription
      }
      return existing
    }
    const run = this.runs.get(runId)
    const sop = this.sops.get(run.sopId, run.sopVersion)
    const stamp = new Date(this.now()).toISOString()
    const prescriptionId = `rx_${sha256Hex(`rsi:${run.id}`).slice(0, 12)}`
    let failedAttempts = 0
    let rollbacks = 0
    for (const count of Object.values(run.rollbacks)) rollbacks += count
    const diagnosis: string[] = []
    const failingNodes: Array<{
      readonly nodeId: string
      readonly roleId?: string
      readonly failures: number
      readonly reasons: readonly string[]
    }> = []
    let usageInput = 0
    let usageOutput = 0
    let usageCost = 0
    for (const node of run.nodes) {
      const failed = node.attempts.filter(attempt => !attempt.ok)
      failedAttempts += failed.length
      for (const attempt of node.attempts) {
        usageInput += attempt.usage.inputTokens
        usageOutput += attempt.usage.outputTokens
        usageCost += attempt.usage.costUsd
      }
      if (failed.length > 0) {
        const reasons = uniqueTextList(
          failed.map((attempt) => {
            if (attempt.error !== undefined && attempt.error.trim().length > 0) return attempt.error.trim()
            if (attempt.summary.trim().length > 0) return attempt.summary.trim()
            return '未知失败'
          }),
          'diagnosis',
        )
        const nodeSpec = sop.nodes.find(item => item.id === node.nodeId)
        failingNodes.push({
          nodeId: node.nodeId,
          ...(nodeSpec?.roleId !== undefined ? { roleId: nodeSpec.roleId } : {}),
          failures: failed.length,
          reasons,
        })
        diagnosis.push(`节点 ${node.nodeId} 失败 ${failed.length} 次：${reasons.join('；')}`)
      }
    }
    let penalty = 0
    penalty += failedAttempts * 6
    penalty += rollbacks * 8
    if (run.status === 'failed' || run.status === 'cancelled' || run.status === 'taken_over') penalty += 25
    if (run.status === 'waiting_approval' || run.status === 'paused' || run.status === 'running' || run.status === 'pending') penalty += 2
    let healthScore = clampScore(100 - penalty)
    if (run.status !== 'succeeded') healthScore = Math.min(healthScore, 90)
    diagnosis.unshift(`运行 ${run.id} 状态为 ${run.status}，节点尝试 ${run.nodes.reduce((sum, node) => sum + node.attempts.length, 0)} 次，失败尝试 ${failedAttempts} 次，回退 ${rollbacks} 次，Health Score ${healthScore}/100。`)
    diagnosis.push(`Token 消耗：输入 ${usageInput}、输出 ${usageOutput}，按公开牌价估算 $${usageCost.toFixed(6)}。`)

    const items: TeamPrescriptionItem[] = []
    const pushItem = (item: Omit<TeamPrescriptionItem, 'id' | 'status'>): void => {
      items.push({
        ...item,
        id: `${prescriptionId}:${items.length + 1}`,
        status: 'proposed',
      })
    }
    for (const failing of failingNodes) {
      const nodeSpec = sop.nodes.find(item => item.id === failing.nodeId)
      const reasonText = failing.reasons.join('；')
      if (failing.roleId !== undefined) {
        const role = this.roles.find(failing.roleId)
        if (role !== undefined) {
          const rule = `[RSI ${prescriptionId}] 运行 ${run.id} 节点 ${failing.nodeId} 失败（${failing.failures} 次）：${reasonText.slice(0, 240)}。处理同类问题时先复现并运行客观验证，禁止未验证即声称完成。`
          const existingRules = new Set(role.rules)
          if (!existingRules.has(rule)) {
            pushItem({
              kind: 'role',
              targetSopId: sop.id,
              targetSopVersion: sop.version,
              targetRoleId: role.id,
              summary: `将本次踩坑经验沉淀到角色 ${role.id} 的强制规则`,
              rolePatch: { appendRules: [rule] },
            })
          }
          if (!role.approvalGate.required) {
            pushItem({
              kind: 'gate',
              targetSopId: sop.id,
              targetSopVersion: sop.version,
              targetRoleId: role.id,
              summary: `为角色 ${role.id} 收紧人工审批门禁`,
              rolePatch: { requireApprovalGate: true },
            })
          }
        }
      }
      if (nodeSpec !== undefined) {
        const retryLimit: Record<string, number> = {}
        if (nodeSpec.retryLimit < MAX_RETRY_LIMIT) retryLimit[failing.nodeId] = Math.min(MAX_RETRY_LIMIT, nodeSpec.retryLimit + 1)
        const failureEdges: Array<{ from: string; to: string }> = []
        const hasFailureEdge = sop.edges.some(edge => edge.from === failing.nodeId && edge.kind === 'failure')
        const upstream = nodeSpec.dependsOn[0]
        if (!hasFailureEdge && upstream !== undefined) failureEdges.push({ from: failing.nodeId, to: upstream })
        if (Object.keys(retryLimit).length > 0 || failureEdges.length > 0) {
          const parts: string[] = []
          if (Object.keys(retryLimit).length > 0) parts.push(`重试上限调整为 ${retryLimit[failing.nodeId]}`)
          if (failureEdges.length > 0) parts.push(`新增失败回退边 ${failing.nodeId} → ${upstream ?? ''}`)
          pushItem({
            kind: 'sop',
            targetSopId: sop.id,
            targetSopVersion: sop.version,
            summary: `改写 SOP ${sop.id} 节点 ${failing.nodeId} 的恢复策略：${parts.join('；')}`,
            sopPatch: {
              ...(Object.keys(retryLimit).length > 0 ? { retryLimit } : {}),
              ...(failureEdges.length > 0 ? { failureEdges } : {}),
            },
          })
        }
      }
    }
    const gateCommand = options.gateCommand?.trim()
    if (gateCommand !== undefined && gateCommand.length > 0 && (run.status === 'failed' || failingNodes.length > 0)) {
      const hasScriptGate = sop.nodes.some(node => node.type === 'script')
      if (!hasScriptGate) {
        const anchor = failingNodes[0]?.nodeId ?? sop.nodes[0]?.id
        if (anchor !== undefined) {
          const suffix = sha256Hex(`${run.id}:${anchor}`).slice(0, 6)
          const nodeId = `rsi-gate-${suffix}`
          pushItem({
            kind: 'gate',
            targetSopId: sop.id,
            targetSopVersion: sop.version,
            summary: `为 SOP ${sop.id} 在节点 ${anchor} 后新增 0-Token 客观校验门禁`,
            sopPatch: {
              addGate: {
                nodeId,
                name: 'RSI 客观门禁',
                command: gateCommand,
                afterNodeId: anchor,
                artifactName: `rsi-gate-report-${suffix}`,
              },
            },
          })
        }
      }
    }
    if (items.length === 0) {
      diagnosis.push('未生成处方：本次运行没有可归因到节点或角色的失败证据。')
    }
    const prescription: TeamPrescription = {
      id: prescriptionId,
      runId: run.id,
      projectId: run.projectId,
      sopId: run.sopId,
      sopVersion: run.sopVersion,
      healthScore,
      diagnosis,
      items,
      status: 'proposed',
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.prescriptions.push(prescription)
    this.persist()
    this.audit?.append('teamagent.evolution.review', {
      prescriptionId,
      runId: run.id,
      healthScore,
      items: items.length,
    }, 'system')
    if (options.autoApply === true && items.length > 0) {
      return this.applyPrescription(prescriptionId, {}).prescription
    }
    return prescription
  }

  /**
   * Get one prescription.
   * @param prescriptionId - prescription identifier.
   * @returns prescription.
   */
  getPrescription(prescriptionId: string): TeamPrescription {
    const found = this.data.prescriptions.find(item => item.id === prescriptionId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `RSI 处方不存在：${prescriptionId}`, { prescriptionId })
    return found
  }

  /**
   * List prescriptions, newest first, optionally scoped by project.
   * @param projectId - optional project identifier.
   * @returns prescriptions.
   */
  listPrescriptions(projectId?: string): readonly TeamPrescription[] {
    return this.data.prescriptions
      .filter(item => projectId === undefined || item.projectId === projectId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Dismiss all still-proposed items of a prescription.
   * @param prescriptionId - prescription identifier.
   * @returns updated prescription.
   */
  dismissPrescription(prescriptionId: string): TeamPrescription {
    const existing = this.getPrescription(prescriptionId)
    const stamp = new Date(this.now()).toISOString()
    const items = existing.items.map(item => (item.status === 'proposed' ? { ...item, status: 'dismissed' as const } : item))
    const next: TeamPrescription = {
      ...existing,
      items,
      status: aggregateStatus(items),
      updatedAt: stamp,
    }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.evolution.dismiss', { prescriptionId }, 'system')
    return next
  }

  /**
   * Apply proposed prescription items, publishing new SOP and role versions.
   * @param prescriptionId - prescription identifier.
   * @param options - optional item filter and actor id.
   * @returns updated prescription and version summary.
   */
  applyPrescription(prescriptionId: string, options: TeamPrescriptionApplyOptions = {}): TeamPrescriptionApplyResult {
    const existing = this.getPrescription(prescriptionId)
    if (existing.status === 'dismissed') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `RSI 处方已忽略，不能应用：${prescriptionId}`, { prescriptionId })
    }
    const selected = options.itemIds
    if (selected !== undefined && selected.length > 0) {
      for (const id of selected) {
        if (!existing.items.some(item => item.id === id)) {
          failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `RSI 处方项不存在：${id}`, { prescriptionId, itemId: id })
        }
      }
    }
    const appliedItemIds: string[] = []
    const sopVersions: Record<string, number> = {}
    const roleVersions: Record<string, number> = {}
    const stamp = new Date(this.now()).toISOString()
    const items: TeamPrescriptionItem[] = []
    for (const item of existing.items) {
      const wanted = selected === undefined || selected.length === 0 || selected.includes(item.id)
      if (!wanted || item.status !== 'proposed') {
        items.push(item)
        continue
      }
      try {
        if (item.targetRoleId !== undefined && item.rolePatch !== undefined) {
          const role = this.roles.get(item.targetRoleId)
          const rules = uniqueTextList([...role.rules, ...(item.rolePatch.appendRules ?? [])], 'role.rules')
          const approvalGate = item.rolePatch.requireApprovalGate === true
            ? { ...role.approvalGate, required: true }
            : role.approvalGate
          const updated = this.roles.update(role.id, { rules, approvalGate })
          const version = updated.version
          roleVersions[role.id] = version
          items.push({ ...item, status: 'applied', appliedAt: stamp, appliedRoleVersion: version })
        } else if (item.targetSopId !== undefined && item.sopPatch !== undefined) {
          const result = applySopPatch(this.sops, item.targetSopId, item.sopPatch)
          sopVersions[item.targetSopId] = result.version
          items.push({ ...item, status: 'applied', appliedAt: stamp, appliedSopVersion: result.version })
        } else {
          items.push(item)
          continue
        }
        appliedItemIds.push(item.id)
      } catch (error) {
        const detail = errorMessage(error)
        this.audit?.append('teamagent.evolution.apply_error', { prescriptionId, itemId: item.id, error: detail }, options.actorId ?? 'system')
        failTeam('AGENTOS_TEAMAGENT_INVALID', `应用 RSI 处方项失败（${item.id}）：${detail}`, { prescriptionId, itemId: item.id })
      }
    }
    const status = aggregateStatus(items)
    const next: TeamPrescription = {
      ...existing,
      items,
      status,
      updatedAt: stamp,
      ...(status === 'applied' ? { appliedAt: stamp } : {}),
    }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.evolution.apply', {
      prescriptionId,
      appliedItemIds,
      sopVersions,
      roleVersions,
    }, options.actorId ?? 'system')
    return { prescription: next, appliedItemIds, sopVersions, roleVersions }
  }

  private replace(next: TeamPrescription): void {
    this.data.prescriptions = this.data.prescriptions.map(item => (item.id === next.id ? next : item))
  }

  private persist(): void {
    this.state.save(this.data)
  }
}
