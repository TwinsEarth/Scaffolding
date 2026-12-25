import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BindCapabilityInput } from '@deepseek-ai/dsh-agentos-mesh'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AgentOsRuntime } from '../src/runtime.ts'
import {
  capabilityActionDigest,
  type MeshCapabilityRequest,
  type MeshCuaPort,
  type MeshShellPort,
} from '../src/mesh-capability-broker.ts'

const NODE_ID = 'local-1'

interface BrokerHarness {
  readonly rt: AgentOsRuntime
  readonly root: string
  readonly shellCalls: () => number
  readonly cuaCalls: () => number
}

function baseBindings(root: string): BindCapabilityInput[] {
  return [
    {
      providerId: 'fs-local',
      kind: 'filesystem',
      nodeId: NODE_ID,
      isolation: 'directory',
      allowedRoots: [root],
    },
    {
      providerId: 'shell-local',
      kind: 'shell',
      nodeId: NODE_ID,
      isolation: 'process',
      allowedRoots: [root],
    },
    {
      providerId: 'cua-local',
      kind: 'cua',
      nodeId: NODE_ID,
      isolation: 'process',
      allowedRoots: [root],
    },
  ]
}

function makeHarness(options: {
  readonly bindings?: readonly BindCapabilityInput[]
  readonly withShell?: boolean
  readonly withCua?: boolean
  readonly readOnlyFs?: boolean
} = {}): BrokerHarness {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-capability-broker-'))
  const root = join(dataDir, 'workspace')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'inside.txt'), 'hello inside', 'utf8')
  let shellCalls = 0
  let cuaCalls = 0
  const shell: MeshShellPort = {
    exec: async () => {
      shellCalls += 1
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  }
  const cua: MeshCuaPort = {
    invoke: async () => {
      cuaCalls += 1
      return { clicked: true }
    },
  }
  const bindings = (options.bindings ?? baseBindings(root)).map(binding =>
    binding.kind === 'filesystem' && options.readOnlyFs === true ? { ...binding, readOnly: true } : binding,
  )
  const rt = new AgentOsRuntime(ctx, {
    dataDir,
    meshNodeId: NODE_ID,
    meshCapabilityBindings: bindings,
    ...(options.withShell === true ? { meshShell: shell } : {}),
    ...(options.withCua === true ? { meshCua: cua } : {}),
  })
  rt.mesh.registry.registerNode({
    nodeId: NODE_ID,
    role: 'mothership',
    owned: true,
    trust: 'trusted',
    isLocal: true,
  })
  onTestFinished(() => {
    rt.dispose()
    void ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { rt, root, shellCalls: () => shellCalls, cuaCalls: () => cuaCalls }
}

function submitAndApprove(
  rt: AgentOsRuntime,
  request: MeshCapabilityRequest,
  actionKind: 'capability.shell' | 'capability.cua',
): { requestId: string; actionKind: string; actionDigest: string } {
  const actionDigest = capabilityActionDigest(request)
  const submitted = rt.mesh.approvals.submit({
    actionKind,
    actionDigest,
    riskClass: 'G2',
    originNodeId: NODE_ID,
  })
  rt.mesh.approvals.approve(submitted.requestId, 'owner')
  return { requestId: submitted.requestId, actionKind, actionDigest }
}

describe('MeshCapabilityBroker (v3.2.1 Step 04)', () => {
  it('reads files inside bound roots and rejects outside or symlink-escaped reads', async () => {
    const harness = makeHarness()
    const inside = await harness.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(harness.root, 'inside.txt'),
    })
    expect(inside).toMatchObject({ kind: 'filesystem', content: 'hello inside', operation: 'read' })

    const outsideDir = mkdtempSync(join(tmpdir(), 'agentos-capability-outside-'))
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret', 'utf8')
    symlinkSync(join(outsideDir, 'secret.txt'), join(harness.root, 'escape-link'), 'file')
    onTestFinished(() => {
      rmSync(outsideDir, { recursive: true, force: true })
    })
    await expect(harness.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(harness.root, 'escape-link'),
    })).rejects.toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })
    await expect(harness.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(outsideDir, 'secret.txt'),
    })).rejects.toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })
  })

  it('allows writes on a writable binding and rejects writes when readOnly applies', async () => {
    const writable = makeHarness()
    const writeResult = await writable.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(writable.root, 'new.txt'),
      operation: 'write',
      content: 'written',
    })
    expect(writeResult).toMatchObject({ operation: 'write', bytes: 7 })
    await expect(writable.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(writable.root, 'new.txt'),
      operation: 'write',
      content: 'blocked',
      readOnly: true,
    })).rejects.toMatchObject({ code: 'AGENTOS_POLICY_DENIED' })

    const readOnly = makeHarness({ readOnlyFs: true })
    await expect(readOnly.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: NODE_ID,
      path: join(readOnly.root, 'inside.txt'),
      operation: 'write',
      content: 'blocked',
    })).rejects.toMatchObject({ code: 'AGENTOS_POLICY_DENIED' })
  })

  it('rejects shell without approval before invoking the port and consumes approval once', async () => {
    const harness = makeHarness({ withShell: true })
    const request: MeshCapabilityRequest = {
      kind: 'shell',
      targetNodeId: NODE_ID,
      command: 'echo hi',
      cwd: harness.root,
    }
    await expect(harness.rt.meshCapabilities.execute(request)).rejects.toMatchObject({
      code: 'AGENTOS_POLICY_DENIED',
    })
    expect(harness.shellCalls()).toBe(0)

    const approval = submitAndApprove(harness.rt, request, 'capability.shell')
    const approved: MeshCapabilityRequest = { ...request, approval }
    const result = await harness.rt.meshCapabilities.execute(approved)
    expect(result).toMatchObject({ kind: 'shell', exitCode: 0, stdout: 'ok' })
    expect(harness.shellCalls()).toBe(1)

    await expect(harness.rt.meshCapabilities.execute(approved)).rejects.toMatchObject({
      code: 'AGENTOS_APPROVAL_ALREADY_USED',
    })
    expect(harness.shellCalls()).toBe(1)
    expect(harness.rt.meshCapabilities.snapshot()).toMatchObject({ invocations: 3, succeeded: 1, failed: 2 })
  })

  it('rejects untrusted nodes, missing bindings and missing ports fail-closed', async () => {
    const harness = makeHarness()
    harness.rt.mesh.registry.registerNode({
      nodeId: 'untrusted-1',
      role: 'compute',
      owned: true,
      trust: 'restricted',
      isLocal: false,
    })
    harness.rt.mesh.capabilities.bind({
      providerId: 'fs-untrusted',
      kind: 'filesystem',
      nodeId: 'untrusted-1',
      isolation: 'directory',
      allowedRoots: [harness.root],
    })
    await expect(harness.rt.meshCapabilities.execute({
      kind: 'filesystem',
      targetNodeId: 'untrusted-1',
      path: join(harness.root, 'inside.txt'),
    })).rejects.toMatchObject({
      code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
      details: { reason: 'node-not-eligible' },
    })

    await expect(harness.rt.meshCapabilities.execute({
      kind: 'shell',
      targetNodeId: NODE_ID,
      command: 'echo no-port',
    })).rejects.toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })

    await expect(harness.rt.meshCapabilities.execute({
      kind: 'cua',
      targetNodeId: NODE_ID,
      cuaAction: 'click',
    })).rejects.toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })

    const noCuaBinding = makeHarness({
      bindings: baseBindings(harness.root).filter(binding => binding.kind !== 'cua'),
      withCua: true,
    })
    await expect(noCuaBinding.rt.meshCapabilities.execute({
      kind: 'cua',
      targetNodeId: NODE_ID,
      cuaAction: 'click',
    })).rejects.toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })
    expect(noCuaBinding.cuaCalls()).toBe(0)
  })

  it('requires and consumes a G2 approval for CUA before invoking the port', async () => {
    const harness = makeHarness({ withCua: true })
    const request: MeshCapabilityRequest = {
      kind: 'cua',
      targetNodeId: NODE_ID,
      cuaAction: 'click',
      cuaArgs: { x: 1, y: 2 },
    }
    await expect(harness.rt.meshCapabilities.execute(request)).rejects.toMatchObject({
      code: 'AGENTOS_POLICY_DENIED',
    })
    expect(harness.cuaCalls()).toBe(0)

    const approval = submitAndApprove(harness.rt, request, 'capability.cua')
    const result = await harness.rt.meshCapabilities.execute({ ...request, approval })
    expect(result).toMatchObject({ kind: 'cua', result: { clicked: true } })
    expect(harness.cuaCalls()).toBe(1)
  })

  it('rejects a mismatched approval digest without consuming or invoking', async () => {
    const harness = makeHarness({ withShell: true })
    const request: MeshCapabilityRequest = {
      kind: 'shell',
      targetNodeId: NODE_ID,
      command: 'echo original',
    }
    const approved = submitAndApprove(harness.rt, request, 'capability.shell')
    await expect(harness.rt.meshCapabilities.execute({
      ...request,
      command: 'echo changed',
      approval: approved,
    })).rejects.toMatchObject({ code: 'AGENTOS_POLICY_DENIED' })
    expect(harness.shellCalls()).toBe(0)
    expect(harness.rt.mesh.approvals.get(approved.requestId).status).toBe('approved')
  })
})
