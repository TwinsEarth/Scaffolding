import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  PROOF_PROTOCOL_ID,
  PROOF_VIOLATIONS,
  type RattleProofBundle,
} from '@deepseek-ai/dsh-comm/library'
import type { BindCapabilityInput, MeshDagStep } from '@deepseek-ai/dsh-agentos-mesh'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AgentOsRuntime } from '../src/runtime.ts'
import {
  capabilityActionDigest,
  type MeshCapabilityRequest,
  type MeshShellPort,
} from '../src/mesh-capability-broker.ts'
import { MESH_PROMOTION_VIOLATIONS } from '../src/mesh-promotion-gate.ts'
import type {
  MeshDagAction,
  MeshDagActionApproval,
  MeshDagDefinition,
  MeshDagRemoteInput,
  MeshDagRemotePort,
  MeshDagRemoteResult,
  MeshDagStepProof,
} from '../src/mesh-dag-executor.ts'

const LOCAL_NODE = 'local-mac'
const REMOTE_NODE = 'win-compute'
const UNTRUSTED_NODE = 'untrusted-compute'
const SOURCE_HASH = 'b'.repeat(64)
const TASK_ID = 'dag-e2e'

interface HarnessOptions {
  readonly withLeader?: boolean
  readonly registerRemote?: boolean
  readonly remoteImpl?: (input: MeshDagRemoteInput) => Promise<MeshDagRemoteResult>
}

interface Harness {
  readonly rt: AgentOsRuntime
  readonly root: string
  readonly shellCalls: readonly { readonly command: string; readonly cwd?: string }[]
  readonly remoteCalls: readonly MeshDagRemoteInput[]
}

function makeBundle(overrides: Partial<RattleProofBundle> = {}): RattleProofBundle {
  return {
    protocol: PROOF_PROTOCOL_ID,
    contractId: 'contract-deploy',
    sourceHash: SOURCE_HASH,
    toolchain: {
      rattle: 'rattle@1.0.0',
      antt: 'antt@1.0.0',
      x86Model: 'x86-model@1.0.0',
    },
    environment: {
      arch: 'x86_64',
      abi: 'none',
      kernelVersion: '6.0.0',
      cpuFeatures: ['sse2'],
    },
    obligations: [{ id: 'o1', statement: 'safe', status: 'proved' }],
    antt: 'proved',
    x86Model: 'verified',
    ...overrides,
  }
}

function validProof(bundle: RattleProofBundle = makeBundle()): MeshDagStepProof {
  return {
    contractId: bundle.contractId,
    sourceHash: bundle.sourceHash,
    bundle,
  }
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-mesh-dag-'))
  const root = join(dataDir, 'workspace')
  mkdirSync(root, { recursive: true })
  const shellCalls: Array<{ command: string; cwd?: string }> = []
  const remoteCalls: MeshDagRemoteInput[] = []
  const shell: MeshShellPort = {
    exec: async (input) => {
      shellCalls.push({
        command: input.command,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      })
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  }
  const remote: MeshDagRemotePort = {
    execute: async (input) => {
      remoteCalls.push(input)
      if (options.remoteImpl !== undefined) return options.remoteImpl(input)
      return { status: 'completed', result: { ok: true } }
    },
  }
  const bindings: BindCapabilityInput[] = [
    {
      providerId: 'fs-local',
      kind: 'filesystem',
      nodeId: LOCAL_NODE,
      isolation: 'directory',
      allowedRoots: [root],
    },
    {
      providerId: 'shell-local',
      kind: 'shell',
      nodeId: LOCAL_NODE,
      isolation: 'process',
      allowedRoots: [root],
    },
    {
      providerId: 'cua-local',
      kind: 'cua',
      nodeId: LOCAL_NODE,
      isolation: 'process',
      allowedRoots: [root],
    },
  ]
  const rt = new AgentOsRuntime(ctx, {
    dataDir,
    meshNodeId: LOCAL_NODE,
    meshCapabilityBindings: bindings,
    meshShell: shell,
    meshDagRemote: remote,
  })
  rt.mesh.registry.registerNode({
    nodeId: LOCAL_NODE,
    role: 'mothership',
    platform: 'macos',
    owned: true,
    trust: 'trusted',
    isLocal: true,
    capabilities: ['filesystem', 'shell', 'cua'],
    isolationTiers: ['directory', 'process'],
    leaseTtlMs: 600_000,
  })
  if (options.registerRemote !== false) {
    rt.mesh.registry.registerNode({
      nodeId: REMOTE_NODE,
      role: 'compute',
      platform: 'windows',
      owned: true,
      trust: 'trusted',
      isLocal: false,
      capabilities: ['remote-exec'],
      isolationTiers: ['process'],
      leaseTtlMs: 600_000,
    })
  }
  if (options.withLeader !== false) {
    rt.mesh.registry.claimLeadership(LOCAL_NODE, { leaseMs: 600_000 })
  }
  onTestFinished(() => {
    rt.dispose()
    void ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { rt, root, shellCalls, remoteCalls }
}

function approveShell(rt: AgentOsRuntime, root: string, command: string): MeshDagActionApproval {
  const request: MeshCapabilityRequest = {
    kind: 'shell',
    targetNodeId: LOCAL_NODE,
    command,
    cwd: root,
  }
  const actionDigest = capabilityActionDigest(request)
  const submitted = rt.mesh.approvals.submit({
    actionKind: 'capability.shell',
    actionDigest,
    riskClass: 'G2',
    originNodeId: LOCAL_NODE,
  })
  rt.mesh.approvals.approve(submitted.requestId, 'owner')
  return { requestId: submitted.requestId, actionKind: 'capability.shell', actionDigest }
}

function stepDefinitions(): MeshDagStep[] {
  return [
    {
      stepId: 'compile',
      requirement: { requiredCapabilities: ['shell'], privacy: 'local-only', minIsolation: 'process' },
    },
    {
      stepId: 'test',
      dependsOn: ['compile'],
      requirement: {
        requiredCapabilities: ['remote-exec'],
        preferredNodeId: REMOTE_NODE,
        privacy: 'fleet',
        minIsolation: 'process',
      },
    },
    {
      stepId: 'deploy',
      dependsOn: ['test'],
      requirement: {
        requiredCapabilities: ['shell'],
        preferredNodeId: LOCAL_NODE,
        privacy: 'local-only',
        minIsolation: 'process',
      },
    },
  ]
}

function buildDefinition(
  root: string,
  approvals: { compile: MeshDagActionApproval; deploy: MeshDagActionApproval },
  options: {
    readonly deployProof?: MeshDagStepProof | undefined
    readonly requiresProofSteps?: readonly string[] | undefined
  } = {},
): MeshDagDefinition {
  const compileAction: MeshDagAction = {
    capability: 'shell',
    command: 'echo compile',
    cwd: root,
    approval: approvals.compile,
  }
  const remoteAction: MeshDagAction = {
    capability: 'remote',
    prompt: 'run tests',
    cwd: root,
  }
  const deployBase = {
    capability: 'shell' as const,
    command: 'echo deploy',
    cwd: root,
    approval: approvals.deploy,
    ...(options.deployProof !== undefined ? { proof: options.deployProof } : {}),
  }
  const deployAction: MeshDagAction = deployBase
  return {
    taskId: TASK_ID,
    title: 'compile-test-deploy',
    goal: 'compile locally, test on the compute node, deploy after proof',
    steps: stepDefinitions(),
    actions: {
      compile: compileAction,
      test: remoteAction,
      deploy: deployAction,
    },
    ...(options.requiresProofSteps !== undefined ? { requiresProofSteps: options.requiresProofSteps } : {}),
  }
}

describe('MeshDagExecutor (v3.2.1 Step 10)', () => {
  it('runs compile→test→deploy through local shell, remote completion and proof gate', async () => {
    const harness = makeHarness()
    const approvals = {
      compile: approveShell(harness.rt, harness.root, 'echo compile'),
      deploy: approveShell(harness.rt, harness.root, 'echo deploy'),
    }
    const definition = buildDefinition(harness.root, approvals, {
      deployProof: validProof(),
      requiresProofSteps: ['deploy'],
    })

    const result = await harness.rt.meshDag.run(definition)

    expect(result.status).toBe('settled')
    expect(result.steps.map(step => step.stepId)).toEqual(['compile', 'test', 'deploy'])
    expect(result.steps.map(step => step.status)).toEqual(['settled', 'settled', 'settled'])
    expect(result.steps.map(step => step.nodeId)).toEqual([LOCAL_NODE, REMOTE_NODE, LOCAL_NODE])
    expect(result.steps.every(step => step.taskId !== null)).toBe(true)
    expect(harness.shellCalls.map(call => call.command)).toEqual(['echo compile', 'echo deploy'])
    expect(harness.remoteCalls).toHaveLength(1)
    expect(harness.remoteCalls[0]).toMatchObject({
      stepId: 'test',
      taskId: result.steps[1]?.taskId,
      nodeId: REMOTE_NODE,
      prompt: 'run tests',
      cwd: harness.root,
    })

    const parent = harness.rt.taskMesh.getTask(TASK_ID)
    expect(parent.state).toBe('settled')
    const children = harness.rt.taskMesh.listTasks({ parentTaskId: TASK_ID })
    expect(children).toHaveLength(3)
    expect(children.every(child => child.state === 'settled')).toBe(true)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    const events = harness.rt.mesh.log.replay('dag:dag-e2e')
    const eventTypes = events.map(event => event.type)
    expect(eventTypes).toEqual(expect.arrayContaining([
      'mesh.dag.started',
      'mesh.dag.step_created',
      'mesh.dag.step_started',
      'mesh.dag.step_completed',
      'mesh.dag.completed',
    ]))
    expect(eventTypes.filter(type => type === 'mesh.dag.step_completed')).toHaveLength(3)
    expect(harness.rt.meshDag.snapshot().runs).toMatchObject([
      { taskId: TASK_ID, status: 'settled' },
    ])
  })

  it('stops on remote failure and never dispatches or creates the dependent deploy step', async () => {
    const harness = makeHarness({
      remoteImpl: async () => {
        throw new Error('remote test boom')
      },
    })
    const approvals = {
      compile: approveShell(harness.rt, harness.root, 'echo compile'),
      deploy: approveShell(harness.rt, harness.root, 'echo deploy'),
    }
    const definition = buildDefinition(harness.root, approvals)

    const result = await harness.rt.meshDag.run(definition)

    expect(result.status).toBe('failed')
    expect(result.failedStepId).toBe('test')
    expect(result.error?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
    expect(result.steps.map(step => step.status)).toEqual(['settled', 'failed', 'skipped'])
    expect(harness.shellCalls.map(call => call.command)).toEqual(['echo compile'])
    expect(harness.remoteCalls).toHaveLength(1)
    expect(harness.rt.taskMesh.getTask(TASK_ID).state).toBe('cancelled')
    const children = harness.rt.taskMesh.listTasks({ parentTaskId: TASK_ID })
    expect(children).toHaveLength(2)
    expect(children.find(child => child.title.endsWith(' / compile'))?.state).toBe('settled')
    expect(children.find(child => child.title.endsWith(' / test'))?.state).toBe('cancelled')
    expect(children.some(child => child.title.endsWith(' / deploy'))).toBe(false)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    const events = harness.rt.mesh.log.replay('dag:dag-e2e')
    expect(events.some(event => event.type === 'mesh.dag.step_failed')).toBe(true)
    expect(events.some(event => event.type === 'mesh.dag.failed')).toBe(true)
    expect(events.some(event => event.payload.stepId === 'deploy')).toBe(false)
  })

  it('denies a proof-gated deploy before dispatch and cancels its task', async () => {
    const harness = makeHarness()
    const approvals = {
      compile: approveShell(harness.rt, harness.root, 'echo compile'),
      deploy: approveShell(harness.rt, harness.root, 'echo deploy'),
    }
    const invalidBundle = makeBundle({ antt: 'unproved' })
    const definition = buildDefinition(harness.root, approvals, {
      deployProof: validProof(invalidBundle),
      requiresProofSteps: ['deploy'],
    })

    const result = await harness.rt.meshDag.run(definition)

    expect(result.status).toBe('failed')
    expect(result.failedStepId).toBe('deploy')
    expect(result.error?.code).toBe('AGENTOS_POLICY_DENIED')
    expect(result.steps.map(step => step.status)).toEqual(['settled', 'settled', 'denied'])
    expect(harness.shellCalls.map(call => call.command)).toEqual(['echo compile'])
    expect(harness.remoteCalls).toHaveLength(1)
    expect(harness.rt.taskMesh.getTask(TASK_ID).state).toBe('cancelled')
    const children = harness.rt.taskMesh.listTasks({ parentTaskId: TASK_ID })
    expect(children).toHaveLength(3)
    const deployTask = children.find(child => child.title.endsWith(' / deploy'))
    expect(deployTask?.state).toBe('cancelled')
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    const events = harness.rt.mesh.log.replay('dag:dag-e2e')
    const denied = events.find(event => event.type === 'mesh.dag.step_denied')
    expect(denied).toBeDefined()
    expect(denied?.payload.violations).toContain(PROOF_VIOLATIONS.ANTT_NOT_PROVED)
  })

  it('denies a proof-required step that carries no proof material before any dispatch', async () => {
    const harness = makeHarness()
    const approval = approveShell(harness.rt, harness.root, 'echo deploy')
    const definition: MeshDagDefinition = {
      taskId: TASK_ID,
      title: 'deploy-only',
      steps: [{
        stepId: 'deploy',
        requirement: { requiredCapabilities: ['shell'], privacy: 'local-only', minIsolation: 'process' },
      }],
      actions: {
        deploy: {
          capability: 'shell',
          command: 'echo deploy',
          cwd: harness.root,
          approval,
        },
      },
      requiresProofSteps: ['deploy'],
    }

    const result = await harness.rt.meshDag.run(definition)

    expect(result.status).toBe('failed')
    expect(result.failedStepId).toBe('deploy')
    expect(result.error?.code).toBe('AGENTOS_POLICY_DENIED')
    expect(result.steps[0]?.status).toBe('denied')
    expect(harness.shellCalls).toHaveLength(0)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    const denied = harness.rt.mesh.log.replay('dag:dag-e2e').find(event => event.type === 'mesh.dag.step_denied')
    expect(denied?.payload.violations).toContain(MESH_PROMOTION_VIOLATIONS.PROOF_MISSING)
  })

  it('rejects placement when the only matching remote node is untrusted', async () => {
    const harness = makeHarness({ registerRemote: false })
    harness.rt.mesh.registry.registerNode({
      nodeId: UNTRUSTED_NODE,
      role: 'compute',
      platform: 'windows',
      owned: true,
      trust: 'restricted',
      isLocal: false,
      capabilities: ['remote-exec'],
      isolationTiers: ['process'],
      leaseTtlMs: 600_000,
    })
    const definition: MeshDagDefinition = {
      taskId: TASK_ID,
      title: 'untrusted-remote',
      steps: [{
        stepId: 'test',
        requirement: {
          requiredCapabilities: ['remote-exec'],
          preferredNodeId: UNTRUSTED_NODE,
          privacy: 'fleet',
          minIsolation: 'process',
        },
      }],
      actions: {
        test: { capability: 'remote', prompt: 'run tests' },
      },
    }

    await expect(harness.rt.meshDag.run(definition)).rejects.toMatchObject({
      code: 'AGENTOS_MESH_PLACEMENT_UNAVAILABLE',
    })
    expect(harness.shellCalls).toHaveLength(0)
    expect(harness.remoteCalls).toHaveLength(0)
    expect(harness.rt.taskMesh.listTasks({})).toHaveLength(0)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
  })

  it('fails closed before creating tasks or dispatching when no leader lease exists', async () => {
    const harness = makeHarness({ withLeader: false })
    const approval = approveShell(harness.rt, harness.root, 'echo compile')
    const definition: MeshDagDefinition = {
      taskId: TASK_ID,
      title: 'no-leader',
      steps: [{
        stepId: 'compile',
        requirement: { requiredCapabilities: ['shell'], privacy: 'local-only', minIsolation: 'process' },
      }],
      actions: {
        compile: {
          capability: 'shell',
          command: 'echo compile',
          cwd: harness.root,
          approval,
        },
      },
    }

    await expect(harness.rt.meshDag.run(definition)).rejects.toMatchObject({
      code: 'AGENTOS_MESH_STATE_INVALID',
    })
    expect(harness.shellCalls).toHaveLength(0)
    expect(harness.remoteCalls).toHaveLength(0)
    expect(harness.rt.taskMesh.listTasks({})).toHaveLength(0)
    expect(harness.rt.mesh.log.replay('dag:dag-e2e')).toHaveLength(0)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
  })

  it('returns remote_pending on dispatch ack and does not settle or dispatch dependents', async () => {
    const harness = makeHarness({
      remoteImpl: async () => ({ status: 'dispatched', raw: { ack: true } }),
    })
    const approvals = {
      compile: approveShell(harness.rt, harness.root, 'echo compile'),
      deploy: approveShell(harness.rt, harness.root, 'echo deploy'),
    }
    const definition = buildDefinition(harness.root, approvals, {
      deployProof: validProof(),
      requiresProofSteps: ['deploy'],
    })

    const result = await harness.rt.meshDag.run(definition)

    expect(result.status).toBe('remote_pending')
    expect(result.pendingStepId).toBe('test')
    expect(result.steps.map(step => step.status)).toEqual(['settled', 'remote_pending', 'pending'])
    expect(harness.shellCalls.map(call => call.command)).toEqual(['echo compile'])
    expect(harness.remoteCalls).toHaveLength(1)
    expect(harness.rt.taskMesh.getTask(TASK_ID).state).toBe('in_progress')
    const children = harness.rt.taskMesh.listTasks({ parentTaskId: TASK_ID })
    expect(children).toHaveLength(2)
    expect(children.find(child => child.title.endsWith(' / compile'))?.state).toBe('settled')
    expect(children.find(child => child.title.endsWith(' / test'))?.state).toBe('in_progress')
    expect(children.some(child => child.title.endsWith(' / deploy'))).toBe(false)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    const events = harness.rt.mesh.log.replay('dag:dag-e2e')
    expect(events.some(event => event.type === 'mesh.dag.remote_dispatched')).toBe(true)
    expect(events.some(event => event.payload.stepId === 'deploy')).toBe(false)
    expect(harness.rt.meshDag.snapshot().runs).toMatchObject([
      { taskId: TASK_ID, status: 'remote_pending', pendingStepId: 'test' },
    ])
  })

  it('rejects a DAG step without an action before creating tasks or dispatching', async () => {
    const harness = makeHarness()
    const definition: MeshDagDefinition = {
      taskId: TASK_ID,
      title: 'missing-action',
      steps: [{
        stepId: 'compile',
        requirement: { requiredCapabilities: ['shell'], privacy: 'local-only', minIsolation: 'process' },
      }],
      actions: {},
    }

    await expect(harness.rt.meshDag.run(definition)).rejects.toMatchObject({
      code: 'AGENTOS_TASK_VALIDATION_FAILED',
    })
    expect(harness.shellCalls).toHaveLength(0)
    expect(harness.remoteCalls).toHaveLength(0)
    expect(harness.rt.taskMesh.listTasks({})).toHaveLength(0)
  })

  it('fails the run and cancels the parent when the caller signal is already aborted', async () => {
    const harness = makeHarness()
    const approval = approveShell(harness.rt, harness.root, 'echo compile')
    const controller = new AbortController()
    controller.abort()
    const definition: MeshDagDefinition = {
      taskId: TASK_ID,
      title: 'aborted-run',
      steps: [{
        stepId: 'compile',
        requirement: { requiredCapabilities: ['shell'], privacy: 'local-only', minIsolation: 'process' },
      }],
      actions: {
        compile: {
          capability: 'shell',
          command: 'echo compile',
          cwd: harness.root,
          approval,
        },
      },
    }

    const result = await harness.rt.meshDag.run(definition, { signal: controller.signal })

    expect(result.status).toBe('failed')
    expect(result.failedStepId).toBe('compile')
    expect(result.error?.code).toBe('AGENTOS_MESH_STATE_INVALID')
    expect(result.steps[0]?.status).toBe('failed')
    expect(harness.shellCalls).toHaveLength(0)
    expect(harness.remoteCalls).toHaveLength(0)
    expect(harness.rt.taskMesh.getTask(TASK_ID).state).toBe('cancelled')
    expect(harness.rt.taskMesh.listTasks({ parentTaskId: TASK_ID })).toHaveLength(0)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
    expect(harness.rt.mesh.log.replay('dag:dag-e2e').some(event => event.type === 'mesh.dag.failed')).toBe(true)
  })
})
