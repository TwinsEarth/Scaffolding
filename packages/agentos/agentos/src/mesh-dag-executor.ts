/**
 * Cross-device DAG executor for the Personal Agent Mesh (v3.2.1 Step 10).
 *
 * Executes a topologically ordered `MeshScheduler.planDag` placement plan
 * through the `TaskMesh` task ledger, routes local actions through the
 * trust-gated `MeshCapabilityBroker`, gates proof-requiring steps with the
 * Rattle/AnTT promotion wrapper, and dispatches remote steps through an
 * injected `MeshDagRemotePort` (W2M dispatch acknowledgment is not completion).
 *
 * @module @deepseek-ai/dsh-agentos/mesh-dag-executor
 */

import { AgentOsError, randomId, toIso, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { MeshDagStep, PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'
import {
  computeResultDigest,
  type TaskMesh,
  type TaskResult,
} from '@deepseek-ai/dsh-agentos-task-mesh'
import type { RattleProofBundle } from '@deepseek-ai/dsh-comm'
import type { MeshCapabilityBroker, MeshCapabilityRequest } from './mesh-capability-broker.ts'
import {
  evaluateMeshPromotion,
  type MeshPromotionPolicy,
  type MeshPromotionResult,
} from './mesh-promotion-gate.ts'

/** Default approval binding echoed by a DAG action. */
export interface MeshDagActionApproval {
  readonly requestId: string
  readonly actionKind: string
  readonly actionDigest: string
}

/** Optional proof material carried by a DAG action. */
export interface MeshDagStepProof {
  readonly contractId: string
  readonly sourceHash: string
  readonly bundle?: RattleProofBundle | undefined
}

interface MeshDagActionBase {
  readonly proof?: MeshDagStepProof | undefined
}

/** Local filesystem capability action. */
export interface MeshDagFilesystemAction extends MeshDagActionBase {
  readonly capability: 'filesystem'
  readonly path: string
  readonly readOnly?: boolean | undefined
  readonly operation?: 'read' | 'write' | undefined
  readonly content?: string | undefined
  readonly approval?: MeshDagActionApproval | undefined
}

/** Local shell capability action (requires a single-use G2 approval at runtime). */
export interface MeshDagShellAction extends MeshDagActionBase {
  readonly capability: 'shell'
  readonly command: string
  readonly cwd?: string | undefined
  readonly approval?: MeshDagActionApproval | undefined
}

/** Local CUA capability action (requires a single-use G2 approval at runtime). */
export interface MeshDagCuaAction extends MeshDagActionBase {
  readonly capability: 'cua'
  readonly action: string
  readonly args?: Readonly<Record<string, unknown>> | undefined
  readonly approval?: MeshDagActionApproval | undefined
}

/** Remote step action executed by an injected remote port. */
export interface MeshDagRemoteAction extends MeshDagActionBase {
  readonly capability: 'remote'
  readonly prompt: string
  readonly cwd?: string | undefined
}

/** Action union attached to one DAG step. */
export type MeshDagAction =
  | MeshDagFilesystemAction
  | MeshDagShellAction
  | MeshDagCuaAction
  | MeshDagRemoteAction

/** Optional budget override for DAG parent/child tasks. */
export interface MeshDagBudget {
  readonly tokens: number
  readonly wallClockMs: number
  readonly maxAttempts: number
}

/** Declarative cross-device DAG definition. */
export interface MeshDagDefinition {
  readonly taskId: string
  readonly title: string
  readonly goal?: string | undefined
  readonly acceptanceCriteria?: readonly string[] | undefined
  readonly deterministicChecks?: readonly string[] | undefined
  readonly riskClass?: 'low' | 'medium' | 'high' | undefined
  readonly budget?: MeshDagBudget | undefined
  readonly steps: readonly MeshDagStep[]
  readonly actions: Readonly<Record<string, MeshDagAction>>
  readonly requiresProofSteps?: readonly string[] | undefined
}

/** Input passed to a {@link MeshDagRemotePort}. */
export interface MeshDagRemoteInput {
  readonly stepId: string
  readonly taskId: string
  readonly nodeId: string
  readonly prompt: string
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
}

/** Outcome reported by a {@link MeshDagRemotePort}. */
export type MeshDagRemoteResult =
  | { readonly status: 'completed'; readonly result: unknown }
  | { readonly status: 'dispatched'; readonly raw: unknown }

/** Injected remote execution port for cross-device steps. */
export interface MeshDagRemotePort {
  /**
   * Execute or dispatch one remote step.
   * @param input - step, child task, target node, prompt and optional cwd/signal.
   * @returns completion or dispatch acknowledgment.
   */
  execute(input: MeshDagRemoteInput): Promise<MeshDagRemoteResult>
}

/** Options for constructing a {@link MeshDagExecutor}. */
export interface MeshDagExecutorOptions {
  readonly mesh: PersonalAgentMesh
  readonly taskMesh: TaskMesh
  readonly capabilities: MeshCapabilityBroker
  readonly remote?: MeshDagRemotePort | undefined
  readonly proofPolicy?: MeshPromotionPolicy | undefined
  readonly nodeId: string
  readonly audit: AuditLedger
  readonly now?: (() => number) | undefined
  readonly isRemoteNode?: ((nodeId: string) => boolean) | undefined
}

/** Per-step lifecycle snapshot inside a DAG run. */
export interface MeshDagStepSnapshot {
  readonly stepId: string
  readonly nodeId: string
  readonly capability: MeshDagAction['capability']
  readonly status: 'pending' | 'running' | 'settled' | 'remote_pending' | 'denied' | 'failed' | 'skipped'
  readonly taskId: string | null
  readonly errorCode?: string | undefined
}

/** Final run result returned by {@link MeshDagExecutor.run}. */
export interface MeshDagRunResult {
  readonly taskId: string
  readonly parentTaskId: string
  readonly status: 'settled' | 'remote_pending' | 'failed'
  readonly steps: readonly MeshDagStepSnapshot[]
  readonly pendingStepId?: string | undefined
  readonly failedStepId?: string | undefined
  readonly error?: { readonly code: string; readonly message: string } | undefined
}

/** Stored diagnostic snapshot for one DAG run. */
export interface MeshDagRunSnapshot {
  readonly taskId: string
  readonly parentTaskId: string
  readonly status: 'running' | 'settled' | 'remote_pending' | 'failed'
  readonly steps: readonly MeshDagStepSnapshot[]
  readonly pendingStepId?: string | undefined
  readonly failedStepId?: string | undefined
  readonly error?: { readonly code: string; readonly message: string } | undefined
  readonly startedAt: string
  readonly updatedAt: string
}

/** Diagnostic snapshot returned by {@link MeshDagExecutor.snapshot}. */
export interface MeshDagExecutorSnapshot {
  readonly runs: readonly MeshDagRunSnapshot[]
}

interface MutableStepSnapshot {
  stepId: string
  nodeId: string
  capability: MeshDagAction['capability']
  status: MeshDagStepSnapshot['status']
  taskId: string | null
  errorCode?: string | undefined
}

interface MutableRunSnapshot {
  taskId: string
  parentTaskId: string
  status: MeshDagRunSnapshot['status']
  steps: MutableStepSnapshot[]
  pendingStepId?: string | undefined
  failedStepId?: string | undefined
  error?: { code: string; message: string } | undefined
  startedAt: string
  updatedAt: string
}

type StepExecutionOutcome =
  | { readonly status: 'completed'; readonly result: unknown }
  | { readonly status: 'dispatched'; readonly raw: unknown }

const DEFAULT_DAG_BUDGET: MeshDagBudget = {
  tokens: 10_000,
  wallClockMs: 60_000,
  maxAttempts: 1,
}

const DAG_CHECKS = ['builtin:nonempty-evidence', 'builtin:result-digest'] as const

function normalizeDagError(error: unknown): AgentOsError {
  if (error instanceof AgentOsError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', message)
}

function buildCapabilityRequest(
  action: Exclude<MeshDagAction, MeshDagRemoteAction>,
  targetNodeId: string,
  signal: AbortSignal | undefined,
): MeshCapabilityRequest {
  const common = {
    targetNodeId,
    ...(signal !== undefined ? { signal } : {}),
  }
  switch (action.capability) {
    case 'filesystem':
      return {
        kind: 'filesystem',
        ...common,
        path: action.path,
        ...(action.readOnly !== undefined ? { readOnly: action.readOnly } : {}),
        ...(action.operation !== undefined ? { operation: action.operation } : {}),
        ...(action.content !== undefined ? { content: action.content } : {}),
        ...(action.approval !== undefined ? { approval: action.approval } : {}),
      }
    case 'shell':
      return {
        kind: 'shell',
        ...common,
        command: action.command,
        ...(action.cwd !== undefined ? { cwd: action.cwd } : {}),
        ...(action.approval !== undefined ? { approval: action.approval } : {}),
      }
    case 'cua':
      return {
        kind: 'cua',
        ...common,
        cuaAction: action.action,
        ...(action.args !== undefined ? { cuaArgs: action.args } : {}),
        ...(action.approval !== undefined ? { approval: action.approval } : {}),
      }
  }
}

function cloneRun(run: MutableRunSnapshot): MeshDagRunSnapshot {
  return {
    taskId: run.taskId,
    parentTaskId: run.parentTaskId,
    status: run.status,
    steps: run.steps.map(step => ({ ...step })),
    ...(run.pendingStepId !== undefined ? { pendingStepId: run.pendingStepId } : {}),
    ...(run.failedStepId !== undefined ? { failedStepId: run.failedStepId } : {}),
    ...(run.error !== undefined ? { error: { ...run.error } } : {}),
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
  }
}

function toRunResult(run: MutableRunSnapshot, status: MeshDagRunResult['status']): MeshDagRunResult {
  return {
    taskId: run.taskId,
    parentTaskId: run.parentTaskId,
    status,
    steps: run.steps.map(step => ({ ...step })),
    ...(run.pendingStepId !== undefined ? { pendingStepId: run.pendingStepId } : {}),
    ...(run.failedStepId !== undefined ? { failedStepId: run.failedStepId } : {}),
    ...(run.error !== undefined ? { error: { ...run.error } } : {}),
  }
}

/**
 * Executes one cross-device DAG sequentially in topological order while
 * failing closed on missing leadership, policy denials, or step failures.
 */
export class MeshDagExecutor {
  private readonly mesh: PersonalAgentMesh
  private readonly taskMesh: TaskMesh
  private readonly capabilities: MeshCapabilityBroker
  private readonly remote: MeshDagRemotePort | undefined
  private readonly proofPolicy: MeshPromotionPolicy
  private readonly nodeId: string
  private readonly audit: AuditLedger
  private readonly now: () => number
  private readonly isRemoteNodeOverride: ((nodeId: string) => boolean) | undefined
  private readonly runs = new Map<string, MutableRunSnapshot>()

  /**
   * @param options - mesh control plane, TaskMesh, capability broker, optional remote port and proof policy.
   */
  constructor(options: MeshDagExecutorOptions) {
    if (options.nodeId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'MeshDagExecutor 需要非空 nodeId')
    }
    this.mesh = options.mesh
    this.taskMesh = options.taskMesh
    this.capabilities = options.capabilities
    this.remote = options.remote
    this.proofPolicy = options.proofPolicy ?? { proofRequired: true }
    this.nodeId = options.nodeId
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
    this.isRemoteNodeOverride = options.isRemoteNode
  }

  /**
   * Run a declarative DAG to completion, remote-pending, or failed.
   *
   * Preflight validation, placement failure, and missing/stale leadership
   * throw typed `AgentOsError`s before any port dispatch. Runtime step
   * failures and proof denials return a `failed` result after cancelling tasks.
   * A remote `dispatched` acknowledgment returns `remote_pending` without
   * settling the remote child task or dispatching dependent steps.
   *
   * @param definition - DAG steps, actions, optional proof requirements and task metadata.
   * @param options - optional abort signal.
   * @returns run result with per-step statuses and pending/failed identifiers.
   */
  async run(definition: MeshDagDefinition, options: { signal?: AbortSignal | undefined } = {}): Promise<MeshDagRunResult> {
    this.validateDefinition(definition)
    const plan = this.mesh.scheduler.planDag(definition.taskId, definition.steps)
    const leader = this.mesh.leader()
    if (leader === null) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '没有活动 leader 租约，拒绝执行跨设备 DAG', {
        taskId: definition.taskId,
      })
    }

    const streamId = `dag:${definition.taskId}`
    const startedAt = toIso(this.now())
    const parentTaskId = definition.taskId
    const orchestratorWorker = `mesh-dag:${this.nodeId}`
    const steps: MutableStepSnapshot[] = plan.steps.map((step) => {
      const action = definition.actions[step.stepId]
      return {
        stepId: step.stepId,
        nodeId: step.placement.selectedNodeId,
        capability: action?.capability ?? 'filesystem',
        status: 'pending',
        taskId: null,
      }
    })
    const run: MutableRunSnapshot = {
      taskId: definition.taskId,
      parentTaskId,
      status: 'running',
      steps,
      startedAt,
      updatedAt: startedAt,
    }
    this.runs.set(definition.taskId, run)

    const createdTaskIds: string[] = []
    let activeStepId: string | undefined
    let parentFence: number | undefined
    const proofsRequired = new Set(definition.requiresProofSteps ?? [])
    const stepDefinitions = new Map(definition.steps.map(step => [step.stepId, step]))

    try {
      this.appendDagEvent(streamId, 'mesh.dag.started', {
        taskId: definition.taskId,
        stepCount: plan.steps.length,
        leaderNodeId: leader.nodeId,
      })
      this.createParentTask(definition, parentTaskId, orchestratorWorker)
      createdTaskIds.push(parentTaskId)
      this.taskMesh.publishTask(parentTaskId, randomId('dag-parent-pub'))
      this.taskMesh.claim(parentTaskId, orchestratorWorker, randomId('dag-parent-claim'))
      parentFence = this.requireFence(parentTaskId)
      this.taskMesh.startTask(parentTaskId, orchestratorWorker, parentFence)

      for (let index = 0; index < plan.steps.length; index += 1) {
        const step = plan.steps[index]
        if (step === undefined) continue
        activeStepId = step.stepId
        const action = definition.actions[step.stepId]
        if (action === undefined) {
          throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 ${step.stepId} 缺少 action`)
        }
        const stepSnapshot = steps[index]
        if (stepSnapshot === undefined) continue
        const selectedNodeId = step.placement.selectedNodeId

        if (options.signal?.aborted === true) {
          return this.finalizeFailure({
            definition,
            streamId,
            parentTaskId,
            steps,
            failedStepId: step.stepId,
            errorCode: 'AGENTOS_MESH_STATE_INVALID',
            errorMessage: 'DAG run aborted by caller signal',
            stepStatus: 'failed',
          })
        }
        for (const dependency of step.dependsOn) {
          const dependencySnapshot = steps.find(item => item.stepId === dependency)
          if (dependencySnapshot?.status !== 'settled') {
            return this.finalizeFailure({
              definition,
              streamId,
              parentTaskId,
              steps,
              failedStepId: step.stepId,
              errorCode: 'AGENTOS_TASK_STATE_INVALID',
              errorMessage: `DAG 步骤 ${step.stepId} 的依赖 ${dependency} 尚未完成`,
              stepStatus: 'failed',
            })
          }
        }

        const originalStep = stepDefinitions.get(step.stepId)
        if (originalStep === undefined) {
          throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 ${step.stepId} 缺少步骤定义`)
        }
        const childTaskId = randomId('dagstep')
        const workerId = `mesh-dag:${selectedNodeId}`
        this.createChildTask(definition, originalStep, childTaskId, parentTaskId, orchestratorWorker)
        createdTaskIds.push(childTaskId)
        stepSnapshot.status = 'running'
        stepSnapshot.taskId = childTaskId
        run.updatedAt = toIso(this.now())
        this.appendDagEvent(streamId, 'mesh.dag.step_created', {
          taskId: definition.taskId,
          stepId: step.stepId,
          childTaskId,
          nodeId: selectedNodeId,
          dependsOn: [...step.dependsOn],
        })
        this.taskMesh.publishTask(childTaskId, randomId('dag-pub'))
        this.taskMesh.claim(childTaskId, workerId, randomId('dag-claim'))
        this.taskMesh.startTask(childTaskId, workerId, this.requireFence(childTaskId))
        this.appendDagEvent(streamId, 'mesh.dag.step_started', {
          taskId: definition.taskId,
          stepId: step.stepId,
          childTaskId,
          nodeId: selectedNodeId,
        })

        const proofDenial = this.evaluateStepProof(action, proofsRequired.has(step.stepId))
        if (proofDenial !== null && !proofDenial.allowed) {
          const violationCodes = proofDenial.violations.map(violation => violation.code)
          this.cancelTaskBestEffort(childTaskId)
          this.cancelTaskBestEffort(parentTaskId)
          stepSnapshot.status = 'denied'
          stepSnapshot.errorCode = 'AGENTOS_POLICY_DENIED'
          this.markRemainingSkipped(steps, index + 1)
          this.appendDagEvent(streamId, 'mesh.dag.step_denied', {
            taskId: definition.taskId,
            stepId: step.stepId,
            childTaskId,
            nodeId: selectedNodeId,
            violations: violationCodes,
            reason: proofDenial.reason ?? 'proof-denied',
          })
          return this.finishFailedResult({
            definition,
            streamId,
            run,
            steps,
            failedStepId: step.stepId,
            errorCode: 'AGENTOS_POLICY_DENIED',
            errorMessage: 'promotion proof denied',
          })
        }

        let outcome: StepExecutionOutcome
        try {
          outcome = await this.executeStep(action, step.stepId, childTaskId, selectedNodeId, options.signal)
        } catch (error) {
          const dagError = normalizeDagError(error)
          this.cancelTaskBestEffort(childTaskId)
          this.cancelTaskBestEffort(parentTaskId)
          stepSnapshot.status = 'failed'
          stepSnapshot.errorCode = dagError.code
          this.markRemainingSkipped(steps, index + 1)
          this.appendDagEvent(streamId, 'mesh.dag.step_failed', {
            taskId: definition.taskId,
            stepId: step.stepId,
            childTaskId,
            nodeId: selectedNodeId,
            code: dagError.code,
          })
          return this.finishFailedResult({
            definition,
            streamId,
            run,
            steps,
            failedStepId: step.stepId,
            errorCode: dagError.code,
            errorMessage: dagError.message,
          })
        }

        if (outcome.status === 'dispatched') {
          stepSnapshot.status = 'remote_pending'
          run.status = 'remote_pending'
          run.pendingStepId = step.stepId
          run.updatedAt = toIso(this.now())
          this.appendDagEvent(streamId, 'mesh.dag.remote_dispatched', {
            taskId: definition.taskId,
            stepId: step.stepId,
            childTaskId,
            nodeId: selectedNodeId,
          })
          this.audit.append('mesh.dag.remote_pending', {
            taskId: definition.taskId,
            stepId: step.stepId,
            childTaskId,
            nodeId: selectedNodeId,
          }, 'host', this.now())
          return toRunResult(run, 'remote_pending')
        }

        try {
          const evidence = [`step:${step.stepId}`, `node:${selectedNodeId}`, `capability:${action.capability}`]
          const taskResult: TaskResult = {
            artifacts: [],
            evidence,
            digest: computeResultDigest({ artifacts: [], evidence }),
          }
          this.taskMesh.submit(childTaskId, workerId, this.requireFence(childTaskId), taskResult, randomId('dag-sub'))
          this.taskMesh.beginVerification(childTaskId)
          const verified = await this.taskMesh.verify(childTaskId, undefined, randomId('dag-ver'))
          if (verified.state !== 'accepted') {
            throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `DAG 步骤 ${step.stepId} 验证未通过`, {
              taskId: childTaskId,
              state: verified.state,
            })
          }
          this.taskMesh.settle(childTaskId, randomId('dag-set'))
        } catch (error) {
          const dagError = normalizeDagError(error)
          this.cancelTaskBestEffort(childTaskId)
          this.cancelTaskBestEffort(parentTaskId)
          stepSnapshot.status = 'failed'
          stepSnapshot.errorCode = dagError.code
          this.markRemainingSkipped(steps, index + 1)
          this.appendDagEvent(streamId, 'mesh.dag.step_failed', {
            taskId: definition.taskId,
            stepId: step.stepId,
            childTaskId,
            nodeId: selectedNodeId,
            code: dagError.code,
          })
          return this.finishFailedResult({
            definition,
            streamId,
            run,
            steps,
            failedStepId: step.stepId,
            errorCode: dagError.code,
            errorMessage: dagError.message,
          })
        }

        stepSnapshot.status = 'settled'
        run.updatedAt = toIso(this.now())
        this.appendDagEvent(streamId, 'mesh.dag.step_completed', {
          taskId: definition.taskId,
          stepId: step.stepId,
          childTaskId,
          nodeId: selectedNodeId,
        })
        activeStepId = undefined
      }

      const doneFence = parentFence
      await this.settleParent(definition, parentTaskId, orchestratorWorker, doneFence)
      run.status = 'settled'
      run.updatedAt = toIso(this.now())
      this.appendDagEvent(streamId, 'mesh.dag.completed', {
        taskId: definition.taskId,
        parentTaskId,
        stepCount: plan.steps.length,
      })
      this.audit.append('mesh.dag.completed', {
        taskId: definition.taskId,
        parentTaskId,
        stepCount: plan.steps.length,
      }, 'host', this.now())
      return toRunResult(run, 'settled')
    } catch (error) {
      const dagError = normalizeDagError(error)
      for (let index = createdTaskIds.length - 1; index >= 0; index -= 1) {
        const taskId = createdTaskIds[index]
        if (taskId !== undefined) this.cancelTaskBestEffort(taskId)
      }
      run.status = 'failed'
      run.failedStepId = activeStepId
      run.error = { code: dagError.code, message: dagError.message }
      run.updatedAt = toIso(this.now())
      if (activeStepId !== undefined) {
        const active = steps.find(step => step.stepId === activeStepId)
        if (active !== undefined && active.status !== 'failed' && active.status !== 'denied') {
          active.status = 'failed'
          active.errorCode = dagError.code
        }
      }
      try {
        this.appendDagEvent(streamId, 'mesh.dag.failed', {
          taskId: definition.taskId,
          stepId: activeStepId ?? null,
          code: dagError.code,
          reason: 'unexpected',
        })
      } catch (appendFailure) {
        // Leader may have been lost; preserve the original failure over the secondary log error.
        void appendFailure
      }
      this.audit.append('mesh.dag.failed', {
        taskId: definition.taskId,
        stepId: activeStepId ?? null,
        code: dagError.code,
        reason: 'unexpected',
      }, 'host', this.now())
      throw dagError
    }
  }

  /**
   * Return diagnostic snapshots of DAG runs stored by this executor.
   * @returns cloned run snapshots without prompt or result payloads.
   */
  snapshot(): MeshDagExecutorSnapshot {
    return {
      runs: [...this.runs.values()].map(cloneRun),
    }
  }

  private validateDefinition(definition: MeshDagDefinition): void {
    if (definition.taskId.trim() === '') {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG taskId 不能为空')
    }
    if (definition.title.trim() === '') {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG title 不能为空')
    }
    if (definition.steps.length === 0) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'DAG 至少需要一个步骤')
    }
    for (const step of definition.steps) {
      if (definition.actions[step.stepId] === undefined) {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `DAG 步骤 ${step.stepId} 缺少 action`, {
          stepId: step.stepId,
        })
      }
    }
  }

  private createParentTask(
    definition: MeshDagDefinition,
    parentTaskId: string,
    orchestratorWorker: string,
  ): void {
    this.taskMesh.createTask({
      taskId: parentTaskId,
      title: definition.title,
      goal: definition.goal ?? definition.title,
      acceptanceCriteria: definition.acceptanceCriteria ?? ['DAG all steps settled'],
      deterministicChecks: definition.deterministicChecks ?? [...DAG_CHECKS],
      budget: definition.budget ?? DEFAULT_DAG_BUDGET,
      riskClass: definition.riskClass ?? 'medium',
      createdBy: orchestratorWorker,
      scope: 'fleet',
    })
  }

  private createChildTask(
    definition: MeshDagDefinition,
    step: MeshDagStep,
    childTaskId: string,
    parentTaskId: string,
    orchestratorWorker: string,
  ): void {
    this.taskMesh.createTask({
      taskId: childTaskId,
      parentTaskId,
      title: `${definition.title} / ${step.stepId}`,
      goal: `DAG step ${step.stepId}`,
      acceptanceCriteria: [`step ${step.stepId} result submitted`],
      deterministicChecks: [...DAG_CHECKS],
      requiredCapabilities: [...(step.requirement.requiredCapabilities ?? [])],
      budget: definition.budget ?? DEFAULT_DAG_BUDGET,
      riskClass: definition.riskClass ?? 'medium',
      createdBy: orchestratorWorker,
      scope: 'fleet',
    })
  }

  private requireFence(taskId: string): number {
    const task = this.taskMesh.getTask(taskId)
    const token = task.lease?.fencingToken
    if (token === undefined) {
      throw new AgentOsError('AGENTOS_FENCING_STALE', `任务 ${taskId} 缺少租约 fencing token`)
    }
    return token
  }

  private async settleParent(
    definition: MeshDagDefinition,
    parentTaskId: string,
    orchestratorWorker: string,
    fencingToken: number,
  ): Promise<void> {
    const evidence = [
      `dag:${definition.taskId}`,
      `steps:${definition.steps.map(step => step.stepId).join(',')}`,
    ]
    const result: TaskResult = {
      artifacts: [],
      evidence,
      digest: computeResultDigest({ artifacts: [], evidence }),
    }
    this.taskMesh.submit(parentTaskId, orchestratorWorker, fencingToken, result, randomId('dag-parent-sub'))
    this.taskMesh.beginVerification(parentTaskId)
    const verified = await this.taskMesh.verify(parentTaskId, undefined, randomId('dag-parent-ver'))
    if (verified.state !== 'accepted') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `DAG 父任务 ${parentTaskId} 验证未通过`, {
        taskId: parentTaskId,
        state: verified.state,
      })
    }
    this.taskMesh.settle(parentTaskId, randomId('dag-parent-set'))
  }

  private evaluateStepProof(action: MeshDagAction, requiredByDefinition: boolean): MeshPromotionResult | null {
    const proof = action.proof
    if (!requiredByDefinition && proof === undefined) return null
    if (proof === undefined) {
      return {
        allowed: false,
        violations: [{
          code: 'MESH_PROMOTION_PROOF_MISSING',
          message: 'step is declared proof-required but has no proof material',
        }],
        reason: 'MESH_PROMOTION_PROOF_MISSING',
      }
    }
    return evaluateMeshPromotion(
      { contractId: proof.contractId, sourceHash: proof.sourceHash },
      proof.bundle,
      this.proofPolicy,
    )
  }

  private async executeStep(
    action: MeshDagAction,
    stepId: string,
    childTaskId: string,
    selectedNodeId: string,
    signal: AbortSignal | undefined,
  ): Promise<StepExecutionOutcome> {
    if (action.capability === 'remote') {
      if (this.remote === undefined) {
        throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未注入远程执行端口，拒绝派发远程步骤')
      }
      return this.remote.execute({
        stepId,
        taskId: childTaskId,
        nodeId: selectedNodeId,
        prompt: action.prompt,
        ...(action.cwd !== undefined ? { cwd: action.cwd } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
    }
    if (this.isRemote(selectedNodeId)) {
      throw new AgentOsError(
        'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
        `节点 ${selectedNodeId} 被视为远程节点，不能执行本地 ${action.capability} 能力`,
        { stepId, nodeId: selectedNodeId, capability: action.capability },
      )
    }
    const request = buildCapabilityRequest(action, selectedNodeId, signal)
    const result = await this.capabilities.execute(request)
    return { status: 'completed', result }
  }

  private isRemote(nodeId: string): boolean {
    if (this.isRemoteNodeOverride !== undefined) return this.isRemoteNodeOverride(nodeId)
    return nodeId !== this.nodeId
  }

  private markRemainingSkipped(steps: readonly MutableStepSnapshot[], fromIndex: number): void {
    for (let index = fromIndex; index < steps.length; index += 1) {
      const step = steps[index]
      if (step !== undefined && step.status === 'pending') step.status = 'skipped'
    }
  }

  private finishFailedResult(args: {
    definition: MeshDagDefinition
    streamId: string
    run: MutableRunSnapshot
    steps: readonly MutableStepSnapshot[]
    failedStepId: string
    errorCode: string
    errorMessage: string
  }): MeshDagRunResult {
    args.run.status = 'failed'
    args.run.failedStepId = args.failedStepId
    args.run.error = { code: args.errorCode, message: args.errorMessage }
    args.run.updatedAt = toIso(this.now())
    this.appendDagEvent(args.streamId, 'mesh.dag.failed', {
      taskId: args.definition.taskId,
      stepId: args.failedStepId,
      code: args.errorCode,
    })
    this.audit.append('mesh.dag.failed', {
      taskId: args.definition.taskId,
      stepId: args.failedStepId,
      code: args.errorCode,
    }, 'host', this.now())
    return toRunResult(args.run, 'failed')
  }

  private finalizeFailure(args: {
    definition: MeshDagDefinition
    streamId: string
    parentTaskId: string
    steps: readonly MutableStepSnapshot[]
    failedStepId: string
    errorCode: string
    errorMessage: string
    stepStatus: 'failed' | 'denied'
  }): MeshDagRunResult {
    this.cancelTaskBestEffort(args.parentTaskId)
    const index = args.steps.findIndex(step => step.stepId === args.failedStepId)
    const target = index >= 0 ? args.steps[index] : undefined
    if (target !== undefined) {
      target.status = args.stepStatus
      target.errorCode = args.errorCode
    }
    if (index >= 0) this.markRemainingSkipped(args.steps, index + 1)
    this.appendDagEvent(args.streamId, 'mesh.dag.step_failed', {
      taskId: args.definition.taskId,
      stepId: args.failedStepId,
      code: args.errorCode,
    })
    return this.finishFailedResult({
      definition: args.definition,
      streamId: args.streamId,
      run: this.requireRun(args.definition.taskId),
      steps: args.steps,
      failedStepId: args.failedStepId,
      errorCode: args.errorCode,
      errorMessage: args.errorMessage,
    })
  }

  private requireRun(taskId: string): MutableRunSnapshot {
    const run = this.runs.get(taskId)
    if (run === undefined) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `DAG run ${taskId} 未初始化`)
    }
    return run
  }

  private cancelTaskBestEffort(taskId: string): void {
    try {
      this.taskMesh.cancelTask(taskId)
    } catch (cancelError) {
      // Task may already be terminal or not cancellable; cleanup is best-effort.
      void cancelError
    }
  }

  private appendDagEvent(streamId: string, type: string, payload: Readonly<Record<string, unknown>>): void {
    this.mesh.appendAsLeader({ streamId, type, payload })
  }
}
