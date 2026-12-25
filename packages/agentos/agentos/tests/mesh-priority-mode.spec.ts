import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AuditLedger,
  canonicalJson,
  sha256Hex,
} from '@deepseek-ai/dsh-agentos-core'
import { PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  MeshPriorityModeCoordinator,
  PRIORITY_MODE_ACTION_KIND,
  isMeshPriorityMode,
  priorityModeActionDigest,
  type MeshPriorityMode,
  type MeshPriorityModePort,
  type MeshPriorityModeStatus,
} from '../src/mesh-priority-mode.ts'

const NODE_ID = 'priority-node-1'

class FakePriorityPort implements MeshPriorityModePort {
  readonly supported: boolean
  statusCalls = 0
  readonly beginCalls: Array<{ mode: MeshPriorityMode; requestId: string }> = []
  failWith: unknown = undefined

  constructor(supported: boolean) {
    this.supported = supported
  }

  status(): MeshPriorityModeStatus {
    this.statusCalls += 1
    return { supported: this.supported, mode: 'standard', phase: 'idle' }
  }

  async begin(input: { mode: MeshPriorityMode; requestId: string }): Promise<unknown> {
    this.beginCalls.push(input)
    if (this.failWith !== undefined) throw this.failWith
    return {
      ok: true,
      accepted: true,
      operationId: 'op-1',
      requestId: input.requestId,
      mode: input.mode,
      phase: 'applying',
    }
  }
}

interface Harness {
  readonly mesh: PersonalAgentMesh
  readonly audit: AuditLedger
  readonly port: FakePriorityPort | undefined
  readonly coordinator: MeshPriorityModeCoordinator
}

function makeHarness(options: { port?: FakePriorityPort } = {}): Harness {
  const base = mkdtempSync(join(tmpdir(), 'agentos-priority-mode-'))
  const audit = new AuditLedger()
  const mesh = new PersonalAgentMesh({ dataDir: join(base, 'mesh'), audit })
  const port = options.port
  const coordinator = new MeshPriorityModeCoordinator({
    mesh,
    audit,
    nodeId: NODE_ID,
    ...(port !== undefined ? { port } : {}),
  })
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true })
  })
  return { mesh, audit, port, coordinator }
}

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
      return error.code
    }
    return 'NO_CODE'
  }
  return 'RESOLVED'
}

describe('MeshPriorityModeCoordinator (v3.2.1 Step 08)', () => {
  it('fails closed without a port: request rejects, no approval is queued and snapshot is unsupported', async () => {
    const harness = makeHarness()
    await expect(harness.coordinator.request('performance')).rejects.toMatchObject({
      code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
      details: { reason: 'PORT_NOT_CONFIGURED' },
    })
    expect(harness.mesh.approvals.pendingCount()).toBe(0)

    const snapshot = await harness.coordinator.snapshot()
    expect(snapshot.status).toMatchObject({ supported: false, phase: 'unavailable' })
    expect(snapshot.pending).toEqual([])

    expect(await rejectionCode(harness.coordinator.applyApproved('mapr_missing'))).toBe('AGENTOS_APPROVAL_INVALID')
  })

  it('fails closed when the port reports unsupported without calling begin', async () => {
    const port = new FakePriorityPort(false)
    const harness = makeHarness({ port })

    await expect(harness.coordinator.request('hibernate')).rejects.toMatchObject({
      code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
      details: { reason: 'PORT_UNSUPPORTED' },
    })
    expect(port.statusCalls).toBe(1)
    expect(port.beginCalls).toEqual([])
    expect(harness.mesh.approvals.pendingCount()).toBe(0)
    expect((await harness.coordinator.status()).supported).toBe(false)
  })

  it('creates a pending G2 approval bound to the canonical digest without calling the port', async () => {
    const port = new FakePriorityPort(true)
    const harness = makeHarness({ port })
    const expectedDigest = sha256Hex(canonicalJson({ mode: 'performance', requestedBy: 'main-agent' }))

    const requested = await harness.coordinator.request('performance')
    expect(requested).toEqual({
      requestId: requested.requestId,
      actionKind: PRIORITY_MODE_ACTION_KIND,
      actionDigest: expectedDigest,
      status: 'pending',
    })
    expect(expectedDigest).toBe(priorityModeActionDigest('performance'))
    expect(port.statusCalls).toBe(1)
    expect(port.beginCalls).toEqual([])

    const approval = harness.mesh.approvals.get(requested.requestId)
    expect(approval).toMatchObject({
      actionKind: 'priority-mode.change',
      actionDigest: expectedDigest,
      riskClass: 'G2',
      originNodeId: NODE_ID,
      summary: 'priority mode -> performance',
      status: 'pending',
    })

    const snapshot = await harness.coordinator.snapshot()
    expect(snapshot.status).toMatchObject({ supported: true, mode: 'standard', phase: 'idle' })
    expect(snapshot.pending).toEqual([{
      requestId: requested.requestId,
      mode: 'performance',
      actionDigest: expectedDigest,
      requestedBy: 'main-agent',
      approvalStatus: 'pending',
    }])
  })

  it('refuses to apply before approval and keeps the request pending with zero port calls', async () => {
    const port = new FakePriorityPort(true)
    const harness = makeHarness({ port })
    const requested = await harness.coordinator.request('performance')

    await expect(harness.coordinator.applyApproved(requested.requestId)).rejects.toMatchObject({
      code: 'AGENTOS_POLICY_DENIED',
      details: { status: 'pending', reason: 'PRIORITY_MODE_NOT_APPROVED' },
    })
    expect(port.beginCalls).toEqual([])
    expect(harness.mesh.approvals.get(requested.requestId).status).toBe('pending')
    const snapshot = await harness.coordinator.snapshot()
    expect(snapshot.pending).toHaveLength(1)
    expect(snapshot.pending[0]?.approvalStatus).toBe('pending')
  })

  it('consumes one approved request, calls the port once and rejects a second apply as already used', async () => {
    const port = new FakePriorityPort(true)
    const harness = makeHarness({ port })
    const requested = await harness.coordinator.request('performance')
    harness.mesh.approvals.approve(requested.requestId, 'owner')

    const approvedSnapshot = await harness.coordinator.snapshot()
    expect(approvedSnapshot.pending[0]?.approvalStatus).toBe('approved')

    const applied = await harness.coordinator.applyApproved(requested.requestId)
    expect(applied).toMatchObject({
      requestId: requested.requestId,
      mode: 'performance',
      status: 'applied',
      result: { ok: true, accepted: true, phase: 'applying' },
    })
    expect(port.beginCalls).toEqual([{ mode: 'performance', requestId: requested.requestId }])
    expect(harness.mesh.approvals.get(requested.requestId).status).toBe('consumed')

    const appliedAudit = harness.audit.list({ kindPrefix: 'mesh.priority_mode.applied' })
    expect(appliedAudit).toHaveLength(1)
    expect(appliedAudit[0]?.payload).toMatchObject({
      requestId: requested.requestId,
      mode: 'performance',
      requestedBy: 'main-agent',
      result: { kind: 'object', ok: true, accepted: true, phase: 'applying' },
    })
    expect(appliedAudit[0]?.payload['result']).not.toHaveProperty('operationId')

    expect(await rejectionCode(harness.coordinator.applyApproved(requested.requestId))).toBe('AGENTOS_APPROVAL_ALREADY_USED')
    expect(port.beginCalls).toHaveLength(1)
    expect((await harness.coordinator.snapshot()).pending).toEqual([])
  })

  it('propagates a port failure after consume, audits it and never retries automatically', async () => {
    const port = new FakePriorityPort(true)
    const failure = Object.assign(new Error('priority helper unavailable'), { code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })
    port.failWith = failure
    const harness = makeHarness({ port })
    const requested = await harness.coordinator.request('hibernate')
    harness.mesh.approvals.approve(requested.requestId, 'owner')

    await expect(harness.coordinator.applyApproved(requested.requestId)).rejects.toBe(failure)
    expect(port.beginCalls).toHaveLength(1)
    expect(harness.mesh.approvals.get(requested.requestId).status).toBe('consumed')

    const failedAudit = harness.audit.list({ kindPrefix: 'mesh.priority_mode.apply_failed' })
    expect(failedAudit).toHaveLength(1)
    expect(failedAudit[0]?.payload).toMatchObject({
      requestId: requested.requestId,
      mode: 'hibernate',
      requestedBy: 'main-agent',
      errorCode: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
    })
    expect(JSON.stringify(failedAudit[0]?.payload)).not.toContain('priority helper unavailable')

    expect(await rejectionCode(harness.coordinator.applyApproved(requested.requestId))).toBe('AGENTOS_APPROVAL_ALREADY_USED')
    expect(port.beginCalls).toHaveLength(1)
    expect((await harness.coordinator.snapshot()).pending).toEqual([])
  })

  it('rejects invalid modes, unknown requests and reconciles denied requests out of the snapshot', async () => {
    const port = new FakePriorityPort(true)
    const harness = makeHarness({ port })

    await expect(harness.coordinator.request('turbo' as never)).rejects.toMatchObject({
      code: 'AGENTOS_MESH_STATE_INVALID',
      details: { reason: 'INVALID_PRIORITY_MODE' },
    })
    expect(port.statusCalls).toBe(0)
    expect(isMeshPriorityMode('turbo')).toBe(false)
    expect(isMeshPriorityMode('standard')).toBe(true)

    expect(await rejectionCode(harness.coordinator.applyApproved(''))).toBe('AGENTOS_APPROVAL_INVALID')
    expect(await rejectionCode(harness.coordinator.applyApproved('mapr_unknown'))).toBe('AGENTOS_APPROVAL_INVALID')

    const requested = await harness.coordinator.request('standard')
    harness.mesh.approvals.deny(requested.requestId, 'owner')
    expect(await rejectionCode(harness.coordinator.applyApproved(requested.requestId))).toBe('AGENTOS_POLICY_DENIED')
    expect(port.beginCalls).toEqual([])
    expect((await harness.coordinator.snapshot()).pending).toEqual([])
  })

  it('derives a stable digest from custom requestedBy and reports port status mapping', async () => {
    const port = new FakePriorityPort(true)
    const base = mkdtempSync(join(tmpdir(), 'agentos-priority-mode-'))
    const audit = new AuditLedger()
    const mesh = new PersonalAgentMesh({ dataDir: join(base, 'mesh'), audit })
    const coordinator = new MeshPriorityModeCoordinator({
      mesh,
      audit,
      nodeId: NODE_ID,
      port,
      requestedBy: 'desktop-owner',
    })
    onTestFinished(() => {
      rmSync(base, { recursive: true, force: true })
    })

    const requested = await coordinator.request('standard')
    const expected = sha256Hex(canonicalJson({ mode: 'standard', requestedBy: 'desktop-owner' }))
    expect(requested.actionDigest).toBe(expected)
    expect(requested.actionDigest).toBe(priorityModeActionDigest('standard', 'desktop-owner'))

    const snapshot = await coordinator.snapshot()
    expect(snapshot.status).toEqual({ supported: true, mode: 'standard', phase: 'idle' })
    expect(snapshot.pending[0]?.requestedBy).toBe('desktop-owner')
  })
})
