import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AgentOsRuntime, type AgentOsRuntimeOptions } from '../src/runtime.ts'
import { mapHostPlatform } from '../src/mesh-mothership.ts'

class FakeAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
  }
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return ''
}

async function mountHost(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('mothership tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('mothership tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('mothership tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  ctx.llm.registerAdapter(['deepseek-official'], new FakeAdapter())
  return ctx
}

async function mountRuntime(
  options: Partial<Omit<AgentOsRuntimeOptions, 'dataDir'>> = {},
): Promise<{ ctx: Context; rt: AgentOsRuntime; dataDir: string }> {
  const ctx = await mountHost()
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-mothership-'))
  const rt = new AgentOsRuntime(ctx, { dataDir, ...options })
  await rt.mount()
  onTestFinished(() => {
    rt.dispose()
  })
  return { ctx, rt, dataDir }
}

describe('MeshMothership local bootstrap (v3.2.1 Step 01)', () => {
  it('stays inactive by default so existing runtimes keep their own leader choice', async () => {
    const { rt } = await mountRuntime()
    expect(rt.meshMothership.leader()).toBeNull()
    expect(rt.mesh.registry.getNode(rt.meshMothership.nodeId)).toBeUndefined()
    expect(rt.mesh.registry.listNodes()).toEqual([])
  })

  it('registers an owned trusted local mothership node, claims leadership and enables fenced append', async () => {
    const { rt } = await mountRuntime({ meshAutoLeader: true })
    const localId = rt.meshMothership.nodeId
    expect(localId).toMatch(/^mothership-[0-9a-f]{12}$/u)
    const node = rt.mesh.registry.getNode(localId)
    expect(node).toBeDefined()
    expect(node?.role).toBe('mothership')
    expect(node?.platform).toBe(mapHostPlatform(process.platform))
    expect(node?.owned).toBe(true)
    expect(node?.trust).toBe('trusted')
    expect(node?.isLocal).toBe(true)
    expect(node?.capabilities).toEqual(['filesystem', 'shell'])
    expect(node?.isolationTiers).toEqual(['directory', 'process'])
    expect(rt.meshMothership.leader()?.nodeId).toBe(localId)
    const event = rt.mesh.appendAsLeader({
      streamId: 'session:mothership',
      type: 'mesh.note',
      payload: { hello: 'mothership' },
    })
    expect(event.nodeId).toBe(localId)
    expect(rt.mesh.log.verify()).toEqual({ ok: true, count: 1, streams: 1 })
  })

  it('tick renews the lease without changing the fencing epoch', async () => {
    const { rt } = await mountRuntime({ meshAutoLeader: true })
    const firstLeader = rt.meshMothership.leader()
    expect(firstLeader).not.toBeNull()
    const renewSpy = vi.spyOn(rt.mesh.registry, 'renewLeadership')
    rt.meshMothership.tick()
    expect(renewSpy).toHaveBeenCalledWith(rt.meshMothership.nodeId, firstLeader?.epoch, rt.meshMothership.leaseMs)
    const leader = rt.meshMothership.leader()
    expect(leader?.nodeId).toBe(rt.meshMothership.nodeId)
    expect(leader?.epoch).toBe(firstLeader?.epoch)
  })

  it('does not steal a valid leader lease held by another owned trusted node', async () => {
    const ctx = await mountHost()
    const dataDir = mkdtempSync(join(tmpdir(), 'agentos-mothership-existing-'))
    const rt = new AgentOsRuntime(ctx, { dataDir, meshAutoLeader: true })
    rt.mesh.registry.registerNode({
      nodeId: 'win-mothership',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      capabilities: ['shell'],
      isolationTiers: ['directory', 'process'],
    })
    const existing = rt.mesh.registry.claimLeadership('win-mothership')
    await rt.mount()
    onTestFinished(() => {
      rt.dispose()
    })
    expect(rt.meshMothership.leader()?.nodeId).toBe('win-mothership')
    expect(rt.meshMothership.leader()?.epoch).toBe(existing.epoch)
    expect(rt.mesh.registry.getNode(rt.meshMothership.nodeId)?.role).toBe('mothership')
    rt.meshMothership.tick()
    expect(rt.meshMothership.leader()?.nodeId).toBe('win-mothership')
    const event = rt.mesh.appendAsLeader({ streamId: 'session:other', type: 'mesh.note' })
    expect(event.nodeId).toBe('win-mothership')
  })

  it('validates heartbeat, lease and node id options with typed errors', async () => {
    const ctx = await mountHost()
    const dataDir = mkdtempSync(join(tmpdir(), 'agentos-mothership-invalid-'))
    const cases: Array<[Partial<AgentOsRuntimeOptions>, string]> = [
      [{ meshHeartbeatMs: 500 }, 'AGENTOS_MESH_STATE_INVALID'],
      [{ meshHeartbeatMs: 10_000, meshLeaseMs: 15_000 }, 'AGENTOS_MESH_STATE_INVALID'],
      [{ meshLeaseMs: 30_000.5 }, 'AGENTOS_MESH_STATE_INVALID'],
      [{ meshNodeId: 'bad id!' }, 'AGENTOS_MESH_INVALID_NODE'],
      [{ meshNodeId: 'main-hidden' }, 'AGENTOS_MESH_INVALID_NODE'],
    ]
    for (const [extra, expected] of cases) {
      let caught: unknown
      try {
        new AgentOsRuntime(ctx, { dataDir, ...extra })
      } catch (error) {
        caught = error
      }
      expect(codeOf(caught)).toBe(expected)
    }
    expect(() => new AgentOsRuntime(ctx, { dataDir, meshHeartbeatMs: 1_000, meshLeaseMs: 2_000, meshNodeId: 'local-mothership' })).not.toThrow()
  })

  it('dispose stops timers and marks the node offline; repeated dispose is safe', async () => {
    const { rt } = await mountRuntime({ meshAutoLeader: true })
    const localId = rt.meshMothership.nodeId
    rt.dispose()
    expect(rt.meshMothership.snapshot().started).toBe(false)
    expect(rt.meshMothership.leader()).toBeNull()
    expect(rt.mesh.registry.getNode(localId)?.status).toBe('offline')
    expect(() => { rt.dispose() }).not.toThrow()
  })

  it('derives deterministic default node ids from hostname and dataDir, and maps host platforms', async () => {
    const ctx = await mountHost()
    const first = mkdtempSync(join(tmpdir(), 'agentos-mothership-a-'))
    const second = mkdtempSync(join(tmpdir(), 'agentos-mothership-b-'))
    const a1 = new AgentOsRuntime(ctx, { dataDir: first })
    const a2 = new AgentOsRuntime(ctx, { dataDir: first })
    const b = new AgentOsRuntime(ctx, { dataDir: second })
    expect(a1.meshMothership.nodeId).toBe(a2.meshMothership.nodeId)
    expect(a1.meshMothership.nodeId).not.toBe(b.meshMothership.nodeId)
    expect(a1.meshMothership.nodeId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u)
    expect(mapHostPlatform('darwin')).toBe('macos')
    expect(mapHostPlatform('win32')).toBe('windows')
    expect(mapHostPlatform('linux')).toBe('linux')
    expect(mapHostPlatform('freebsd')).toBe('unknown')
    const overridden = new AgentOsRuntime(ctx, { dataDir: second, meshNodeId: 'explicit-local', meshCapabilities: ['shell', 'filesystem', 'shell'], meshPlatform: 'linux' })
    expect(overridden.meshMothership.nodeId).toBe('explicit-local')
    expect(overridden.meshMothership.capabilities).toEqual(['shell', 'filesystem'])
    expect(overridden.meshMothership.platform).toBe('linux')
  })
})
