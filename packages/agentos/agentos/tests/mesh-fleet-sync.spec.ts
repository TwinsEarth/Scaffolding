import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { W2mBridge } from '@deepseek-ai/dsh-agentos-universe'
import { AgentOsRuntime } from '../src/runtime.ts'
import { MeshFleetSync, type MeshFleetTransport } from '../src/mesh-fleet-sync.ts'

interface FakeFleetState {
  devices: unknown
  available: boolean
}

function fakeBridge(state: FakeFleetState): W2mBridge {
  return {
    isReady: () => state.available,
    call: async (toolName: string): Promise<unknown> => {
      if (toolName === 'w2m_devices') return state.devices
      if (toolName === 'w2m_status') return { ok: state.available }
      if (toolName === 'w2m_tasks') return []
      return {}
    },
  }
}

function makeRuntime(options: {
  readonly devices?: unknown
  readonly available?: boolean
  readonly ownedDeviceIds?: readonly string[]
  readonly meshAutoLeader?: boolean
} = {}): { rt: AgentOsRuntime; state: FakeFleetState } {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-fleet-sync-'))
  const state: FakeFleetState = {
    devices: options.devices ?? ['win-1', 'mac-1', 'rogue-9'],
    available: options.available ?? true,
  }
  const rt = new AgentOsRuntime(ctx, {
    dataDir,
    meshAutoLeader: options.meshAutoLeader ?? false,
    w2m: {
      bridge: fakeBridge(state),
      ownedDeviceIds: options.ownedDeviceIds ?? ['win-1', 'mac-1'],
    },
  })
  onTestFinished(() => {
    rt.dispose()
    void ctx.fiber.dispose()
  })
  return { rt, state }
}

describe('MeshFleetSync owned W2M mirror and cursor sync (v3.2.1 Step 03)', () => {
  it('mirrors only owned devices as restricted remote nodes and never registers rogue ids', async () => {
    const { rt } = makeRuntime()
    const result = await rt.meshFleet.syncOnce()
    expect(result.available).toBe(true)
    expect(result.registered).toEqual(['win-1', 'mac-1'])
    const nodes = rt.mesh.registry.listNodes()
    expect(nodes.map(node => node.nodeId).sort()).toEqual(['mac-1', 'win-1'])
    for (const node of nodes) {
      expect(node.owned).toBe(true)
      expect(node.trust).toBe('restricted')
      expect(node.isLocal).toBe(false)
      expect(node.capabilities).toEqual(['remote-exec'])
      expect(node.isolationTiers).toEqual(['process'])
      expect(node.labels['source']).toBe('w2m')
      expect(node.status).toBe('online')
    }
    expect(rt.mesh.registry.getNode('rogue-9')).toBeUndefined()
    expect(rt.meshFleet.snapshot().mirroredNodeIds).toEqual(['mac-1', 'win-1'])
  })

  it('does not throw or register when W2M status is unavailable', async () => {
    const { rt } = makeRuntime({ available: false })
    const result = await rt.meshFleet.syncOnce()
    expect(result).toEqual({ available: false, reason: 'w2m-bridge-not-ready', registered: [], offline: [] })
    expect(rt.mesh.registry.listNodes()).toEqual([])
    expect(rt.meshFleet.snapshot().available).toBe(false)
  })

  it('marks a previously mirrored owned device offline after the configured misses', async () => {
    const { rt, state } = makeRuntime()
    await rt.meshFleet.syncOnce()
    state.devices = ['win-1']
    const firstMiss = await rt.meshFleet.syncOnce()
    expect(firstMiss.offline).toEqual([])
    expect(rt.mesh.registry.getNode('mac-1')?.status).toBe('online')
    const secondMiss = await rt.meshFleet.syncOnce()
    expect(secondMiss.offline).toEqual(['mac-1'])
    expect(rt.mesh.registry.getNode('mac-1')?.status).toBe('offline')
    expect(rt.meshFleet.snapshot().misses['mac-1']).toBe(2)
  })

  it('exports and imports mesh log batches idempotently while the log verifies', () => {
    const first = makeRuntime()
    first.rt.mesh.registry.registerNode({
      nodeId: 'alpha',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      isLocal: true,
    })
    first.rt.mesh.registry.claimLeadership('alpha', {})
    first.rt.mesh.appendAsLeader({
      streamId: 'session:alpha',
      type: 'mesh.note',
      payload: { hello: 'batch' },
    })
    const batch = first.rt.meshFleet.exportBatch()
    expect(batch.events).toHaveLength(1)

    const second = makeRuntime()
    expect(second.rt.meshFleet.ingestBatch(batch)).toEqual({ imported: 1, skipped: 0 })
    expect(second.rt.meshFleet.ingestBatch(batch)).toEqual({ imported: 0, skipped: 1 })
    expect(second.rt.mesh.log.verify()).toEqual({ ok: true, count: 1, streams: 1 })
  })

  it('fails pushTo with a typed error without transport and calls transport once when provided', async () => {
    const { rt } = makeRuntime()
    await expect(rt.meshFleet.pushTo('mac-1')).rejects.toMatchObject({
      code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
    })
    const sent: Array<{ readonly peerDeviceId: string; readonly eventCount: number }> = []
    const transport: MeshFleetTransport = {
      sendBatch: async (peerDeviceId, batch) => {
        sent.push({ peerDeviceId, eventCount: batch.events.length })
      },
    }
    const fleet = new MeshFleetSync({
      mesh: rt.mesh,
      w2m: rt.controller.w2m,
      ownedDeviceIds: ['win-1', 'mac-1'],
      transport,
      audit: rt.audit,
    })
    await fleet.pushTo('mac-1')
    expect(sent).toEqual([{ peerDeviceId: 'mac-1', eventCount: 0 }])
  })

  it('forwards the w2m option through AgentOsRuntime so controller.w2m.status uses the fake bridge', async () => {
    const { rt } = makeRuntime()
    const status = await rt.controller.w2m.status()
    expect(status['available']).toBe(true)
    expect(status['devices']).toEqual(['win-1', 'mac-1', 'rogue-9'])
  })

  it('audits invalid device ids from the status payload without throwing', async () => {
    const { rt } = makeRuntime({ devices: ['win-1', 'ag_bad', 'mac-1'] })
    const result = await rt.meshFleet.syncOnce()
    expect(result.available).toBe(true)
    expect(result.registered).toEqual(['win-1', 'mac-1'])
    expect(rt.mesh.registry.getNode('ag_bad')).toBeUndefined()
    expect(rt.audit.list({ kindPrefix: 'mesh.fleet.invalid_device' })).not.toHaveLength(0)
  })
})
