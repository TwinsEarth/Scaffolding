/**
 * Deterministic heterogeneous placement planner for the Personal Agent Mesh.
 *
 * The scheduler only filters node cards and emits ranked placement plans. It never
 * executes tools, mutates TaskMesh, or grants approval; callers must route the plan
 * through TaskMesh, the policy gate and `CapabilitySeam`.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/scheduler
 */

import { AgentOsError, toIso } from '@deepseek-ai/dsh-agentos-core'
import type { MeshRegistry } from './registry.ts'
import type {
  MeshDagPlacementPlan,
  MeshDagStep,
  MeshIsolationTier,
  MeshNode,
  MeshPlacementCandidate,
  MeshPlacementPlan,
  MeshTaskRequirement,
} from './types.ts'

const ISOLATION_RANK: Readonly<Record<MeshIsolationTier, number>> = {
  directory: 0,
  process: 1,
  wengcheng: 2,
  container: 3,
}

function isolationRank(tier: MeshIsolationTier): number {
  return ISOLATION_RANK[tier]
}

function selectIsolation(
  supported: readonly MeshIsolationTier[],
  required: MeshIsolationTier,
): MeshIsolationTier | null {
  const requiredRank = isolationRank(required)
  const candidates = supported
    .filter(tier => isolationRank(tier) >= requiredRank)
    .sort((left, right) => isolationRank(left) - isolationRank(right))
  return candidates[0] ?? null
}

/**
 * Options for `MeshScheduler`.
 */
export interface MeshSchedulerOptions {
  readonly registry: MeshRegistry
  readonly now?: () => number
}

/**
 * Deterministic placement scheduler over mesh node cards.
 */
export class MeshScheduler {
  private readonly registry: MeshRegistry
  private readonly now: () => number

  /**
   * Construct a scheduler bound to a node registry.
   * @param options - registry and optional clock.
   */
  constructor(options: MeshSchedulerOptions) {
    this.registry = options.registry
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Rank eligible nodes for one task requirement and select the top candidate.
   * @param requirement - capabilities, privacy, isolation, latency and preference constraints.
   * @returns deterministic placement plan.
   */
  plan(requirement: MeshTaskRequirement): MeshPlacementPlan {
    if (requirement.taskId.trim() === '') {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', '网格调度要求非空 taskId')
    }
    if (requirement.maxLatencyMs !== undefined && (!Number.isFinite(requirement.maxLatencyMs) || requirement.maxLatencyMs < 0)) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'maxLatencyMs 必须为非负数')
    }
    const nowMs = this.now()
    const requiredCapabilities = [...new Set((requirement.requiredCapabilities ?? []).map(item => item.trim()).filter(item => item !== ''))]
    const minIsolation = requirement.minIsolation ?? 'directory'
    const privacy = requirement.privacy ?? 'owned'
    const requireTrusted = requirement.requireTrusted ?? true
    const allowMobile = requirement.allowMobile ?? false
    const nodes = this.registry.listNodes()
    const candidates: MeshPlacementCandidate[] = []

    for (const node of nodes) {
      const candidate = this.evaluate(node, requirement, {
        nowMs,
        requiredCapabilities,
        minIsolation,
        privacy,
        requireTrusted,
        allowMobile,
      })
      if (candidate !== null) candidates.push(candidate)
    }

    candidates.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      return left.nodeId.localeCompare(right.nodeId)
    })
    const selected = candidates[0]
    if (selected === undefined) {
      throw new AgentOsError('AGENTOS_MESH_PLACEMENT_UNAVAILABLE', `没有满足任务 ${requirement.taskId} 约束的网格节点`, {
        taskId: requirement.taskId,
        requiredCapabilities,
        minIsolation,
        privacy,
        requireTrusted,
        nodeCount: nodes.length,
      })
    }
    return {
      taskId: requirement.taskId,
      selectedNodeId: selected.nodeId,
      isolation: selected.isolation,
      candidates,
      createdAt: toIso(nowMs),
    }
  }

  /**
   * Validate DAG dependencies and plan every step in topological order.
   * Dependent steps prefer the first dependency's selected node unless overridden.
   * @param taskId - aggregate task id used in per-step placement plans.
   * @param steps - DAG steps with requirements.
   * @returns per-step placement plans in topological order.
   */
  planDag(taskId: string, steps: readonly MeshDagStep[]): MeshDagPlacementPlan {
    if (taskId.trim() === '') {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG 计划要求非空 taskId')
    }
    if (steps.length === 0) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG 计划至少需要一个步骤')
    }
    const byId = new Map<string, MeshDagStep>()
    for (const step of steps) {
      if (step.stepId.trim() === '') {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG 步骤 id 不能为空')
      }
      if (byId.has(step.stepId)) {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 id 重复：${step.stepId}`, { stepId: step.stepId })
      }
      byId.set(step.stepId, step)
    }
    const indegree = new Map<string, number>()
    const dependents = new Map<string, string[]>()
    for (const step of steps) {
      indegree.set(step.stepId, 0)
      dependents.set(step.stepId, [])
    }
    for (const step of steps) {
      for (const dependency of step.dependsOn ?? []) {
        if (!byId.has(dependency)) {
          throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 ${step.stepId} 依赖不存在的步骤 ${dependency}`, {
            stepId: step.stepId,
            dependency,
          })
        }
        if (dependency === step.stepId) {
          throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 ${step.stepId} 不能依赖自身`, { stepId: step.stepId })
        }
        indegree.set(step.stepId, (indegree.get(step.stepId) ?? 0) + 1)
        const list = dependents.get(dependency)
        if (list !== undefined) list.push(step.stepId)
      }
    }
    const ready = steps.filter(step => (indegree.get(step.stepId) ?? 0) === 0).map(step => step.stepId)
    const order: string[] = []
    while (ready.length > 0) {
      const current = ready.shift()
      if (current === undefined) break
      order.push(current)
      for (const dependent of dependents.get(current) ?? []) {
        const next = (indegree.get(dependent) ?? 0) - 1
        indegree.set(dependent, next)
        if (next === 0) ready.push(dependent)
      }
    }
    if (order.length !== steps.length) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 任务 ${taskId} 存在循环依赖`)
    }

    const selectedByStep = new Map<string, string>()
    const plannedSteps: Array<{
      readonly stepId: string
      readonly dependsOn: readonly string[]
      readonly placement: MeshPlacementPlan
    }> = []
    for (const stepId of order) {
      const step = byId.get(stepId)
      if (step === undefined) continue
      const dependsOn = step.dependsOn ?? []
      const parentNodeId = dependsOn.length > 0 ? selectedByStep.get(dependsOn[0] ?? '') : undefined
      const preferredNodeId = step.requirement.preferredNodeId ?? parentNodeId
      const requirement: MeshTaskRequirement = {
        ...step.requirement,
        taskId: `${taskId}:${stepId}`,
        ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
      }
      const placement = this.plan(requirement)
      selectedByStep.set(stepId, placement.selectedNodeId)
      plannedSteps.push({ stepId, dependsOn: [...dependsOn], placement })
    }
    return {
      taskId,
      steps: plannedSteps,
      createdAt: toIso(this.now()),
    }
  }

  private evaluate(
    node: MeshNode,
    requirement: MeshTaskRequirement,
    constraints: {
      readonly nowMs: number
      readonly requiredCapabilities: readonly string[]
      readonly minIsolation: MeshIsolationTier
      readonly privacy: MeshTaskRequirement['privacy']
      readonly requireTrusted: boolean
      readonly allowMobile: boolean
    },
  ): MeshPlacementCandidate | null {
    if (node.status !== 'online') return null
    if (node.leaseExpiresAtMs === null || node.leaseExpiresAtMs <= constraints.nowMs) return null
    if (!node.owned) return null
    if (constraints.requireTrusted && node.trust !== 'trusted') return null
    if (node.role === 'mobile' && !constraints.allowMobile && requirement.preferRole !== 'mobile') return null
    if (constraints.privacy === 'local-only' && !node.isLocal) return null
    for (const capability of constraints.requiredCapabilities) {
      if (!node.capabilities.includes(capability)) return null
    }
    const isolation = selectIsolation(node.isolationTiers, constraints.minIsolation)
    if (isolation === null) return null
    if (node.activeTasks >= node.maxConcurrent) return null
    if (requirement.maxLatencyMs !== undefined) {
      if (node.latencyMs === null || node.latencyMs > requirement.maxLatencyMs) return null
    }

    const reasons: string[] = []
    let score = 0
    if (requirement.preferredNodeId === node.nodeId) {
      score += 1000
      reasons.push('preferred-node')
    }
    if (requirement.preferRole === node.role) {
      score += 250
      reasons.push(`preferred-role:${node.role}`)
    }
    if (node.isLocal) {
      score += 60
      reasons.push('local')
    }
    if (node.trust === 'trusted') {
      score += 30
      reasons.push('trusted')
    }
    const freeSlots = Math.max(0, node.maxConcurrent - node.activeTasks)
    score += freeSlots * 12
    reasons.push(`free-slots:${freeSlots}`)
    if (node.latencyMs !== null) {
      const latencyScore = Math.max(0, 120 - Math.round(node.latencyMs / 10))
      score += latencyScore
      reasons.push(`latency:${node.latencyMs}ms`)
    }
    if (node.role === 'mobile' && node.batteryPct !== null) {
      score += Math.round(node.batteryPct / 5)
      reasons.push(`battery:${node.batteryPct}%`)
    }
    reasons.push(`isolation:${isolation}`)
    return { nodeId: node.nodeId, score, isolation, reasons }
  }
}
