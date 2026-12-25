import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, SessionLogOffset, SessionSeq, buildForkSeed } from '@deepseek-ai/dsh-session'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AgentOsRuntime, type AgentOsRuntimeOptions } from '../src/runtime.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'bridge/secret': { password: string; label: string }
  }
}

class FakeAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
  }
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
    resolve() { throw new HarnessError('session bridge tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('session bridge tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('session bridge tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  ctx.llm.registerAdapter(['deepseek-official'], new FakeAdapter())
  return ctx
}

async function mountRuntime(
  options: Partial<Omit<AgentOsRuntimeOptions, 'dataDir'>> = {},
  dataDir = mkdtempSync(join(tmpdir(), 'agentos-session-bridge-')),
): Promise<{ ctx: Context; rt: AgentOsRuntime; dataDir: string }> {
  const ctx = await mountHost()
  const rt = new AgentOsRuntime(ctx, { dataDir, ...options })
  await rt.mount()
  onTestFinished(() => {
    rt.dispose()
  })
  return { ctx, rt, dataDir }
}

function payloadSeqOf(payload: Readonly<Record<string, unknown>>): number | undefined {
  const seq = payload['seq']
  return typeof seq === 'number' ? seq : undefined
}

function payloadSessionIdOf(payload: Readonly<Record<string, unknown>>): string | undefined {
  const sessionId = payload['sessionId']
  return typeof sessionId === 'string' ? sessionId : undefined
}

describe('MeshSessionBridge (v3.2.1 Step 02)', () => {
  it('mirrors live DSH events into one mesh stream and redacts secret fields', async () => {
    const { ctx, rt } = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-mothership' })
    const session = await createLiveSession(ctx, { id: SessionId('bridge-main') })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('bridge/secret', { password: 'bridge-secret-value', label: 'probe' })
    session.append('step/end', { turn: 1, step: 1 })

    const events = rt.mesh.log.replay('session:bridge-main')
    expect(events.map(event => event.type)).toEqual(['turn/start', 'step/start', 'bridge/secret', 'step/end'])
    expect(events.map(event => payloadSessionIdOf(event.payload))).toEqual([
      'bridge-main', 'bridge-main', 'bridge-main', 'bridge-main',
    ])
    expect(events.map(event => payloadSeqOf(event.payload))).toEqual([0, 1, 2, 3])
    const secretEvent = events[2]
    expect(JSON.stringify(secretEvent?.payload)).not.toContain('bridge-secret-value')
    const secretPayloadEvent = secretEvent?.payload['event']
    expect(typeof secretPayloadEvent).toBe('object')
    const secretData = typeof secretPayloadEvent === 'object' && secretPayloadEvent !== null
      && 'data' in secretPayloadEvent && typeof secretPayloadEvent.data === 'object' && secretPayloadEvent.data !== null
      ? secretPayloadEvent.data
      : undefined
    expect(secretData).toBeDefined()
    expect(JSON.stringify(secretData)).toContain('[REDACTED]')
    expect(rt.mesh.log.verify().ok).toBe(true)

    await rt.meshSession.catchUp(session)
    expect(rt.mesh.log.replay('session:bridge-main')).toHaveLength(4)
    expect(rt.meshSession.snapshot().lastSyncedSeq['bridge-main']).toBe(3)
  })

  it('recovers persisted streams without duplicating events after a bridge restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agentos-session-bridge-restart-'))
    const first = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-restart-mothership' }, dataDir)
    const firstSession = await createLiveSession(first.ctx, { id: SessionId('bridge-restart') })
    firstSession.append('turn/start', { turn: 1 })
    firstSession.append('step/start', { turn: 1, step: 1 })
    const oldEvents = await firstSession.readEvents()
    const firstReplay = first.rt.mesh.log.replay('session:bridge-restart')
    expect(firstReplay.map(event => payloadSeqOf(event.payload))).toEqual([0, 1])
    first.rt.dispose()

    const second = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-restart-mothership' }, dataDir)
    expect(second.rt.meshSession.snapshot().recoveredSessions).toBeGreaterThanOrEqual(1)
    const resumed = await createLiveSession(second.ctx, {
      id: SessionId('bridge-restart'),
      seed: oldEvents,
      meta: { isSeeded: true },
      inheritedEventCount: SessionLogOffset(oldEvents.length),
    })
    await second.rt.meshSession.catchUp(resumed)
    resumed.append('turn/start', { turn: 2 })
    await second.rt.meshSession.catchUp(resumed)

    const replay = second.rt.mesh.log.replay('session:bridge-restart')
    const seqs = replay.map(event => payloadSeqOf(event.payload))
    expect(seqs).toEqual([0, 1, 2, 3])
    expect(new Set(seqs).size).toBe(seqs.length)
    expect(replay.filter(event => payloadSeqOf(event.payload) === 0)).toHaveLength(1)
    expect(replay.filter(event => payloadSeqOf(event.payload) === 1)).toHaveLength(1)
    expect(second.rt.mesh.log.verify().ok).toBe(true)
  })

  it('links fork children with mesh/stream.forked source metadata and preserves original DSH seqs', async () => {
    const { ctx, rt } = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-fork-mothership' })
    const parent = await createLiveSession(ctx, { id: SessionId('bridge-parent') })
    parent.append('turn/start', { turn: 1 })
    parent.append('step/start', { turn: 1, step: 1 })
    parent.append('step/end', { turn: 1, step: 1 })
    const parentEvents = await parent.readEvents()
    const seed = buildForkSeed(parentEvents, SessionSeq(1))
    const child = await createLiveSession(ctx, {
      id: SessionId('bridge-child'),
      seed,
      meta: { parentSession: parent.id, isSeeded: true },
      inheritedEventCount: SessionLogOffset(2),
    })
    await rt.meshSession.catchUp(child)
    child.append('turn/start', { turn: 2 })
    await rt.meshSession.catchUp(child)

    const childStream = rt.mesh.log.replay('session:bridge-child')
    expect(childStream[0]?.type).toBe('mesh/stream.forked')
    expect(childStream[0]?.payload['sourceStreamId']).toBe('session:bridge-parent')
    expect(childStream[0]?.payload['atSeq']).toBe(2)
    expect(childStream.filter(event => event.type === 'mesh/stream.forked')).toHaveLength(1)
    expect(payloadSessionIdOf(childStream[1]?.payload ?? {})).toBe('bridge-parent')
    expect(payloadSeqOf(childStream[1]?.payload ?? {})).toBe(0)
    expect(payloadSessionIdOf(childStream[2]?.payload ?? {})).toBe('bridge-parent')
    expect(payloadSeqOf(childStream[2]?.payload ?? {})).toBe(1)
    const childOwn = childStream.filter(event => payloadSessionIdOf(event.payload) === 'bridge-child')
    expect(childOwn.length).toBeGreaterThan(0)
    const lastOwn = childOwn.at(-1)
    expect(lastOwn?.type).toBe('turn/start')
    expect(payloadSeqOf(lastOwn?.payload ?? {})).toBeGreaterThan(2)
    expect(rt.mesh.log.verify().ok).toBe(true)
  })

  it('audits fork_unlinked and syncs only own events when the parent stream is missing', async () => {
    const scratchCtx = await mountHost()
    const ghostParent = await createLiveSession(scratchCtx, { id: SessionId('bridge-ghost-parent') })
    ghostParent.append('turn/start', { turn: 1 })
    ghostParent.append('step/start', { turn: 1, step: 1 })
    const ghostEvents = await ghostParent.readEvents()

    const { ctx, rt } = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-unlinked-mothership' })
    const seed = buildForkSeed(ghostEvents, SessionSeq(1))
    const orphan = await createLiveSession(ctx, {
      id: SessionId('bridge-orphan'),
      seed,
      meta: { parentSession: ghostParent.id, isSeeded: true },
      inheritedEventCount: SessionLogOffset(2),
    })
    await rt.meshSession.catchUp(orphan)

    const replay = rt.mesh.log.replay('session:bridge-orphan')
    expect(replay.some(event => event.type === 'mesh/stream.forked')).toBe(false)
    expect(replay.length).toBeGreaterThan(0)
    expect(replay.every(event => payloadSessionIdOf(event.payload) === 'bridge-orphan')).toBe(true)
    expect(replay.every(event => (payloadSeqOf(event.payload) ?? -1) >= 2)).toBe(true)
    const unlinked = rt.audit.list({ kindPrefix: 'mesh.session.fork_unlinked' })
    expect(unlinked.length).toBeGreaterThan(0)
    expect(unlinked.at(-1)?.payload['sessionId']).toBe('bridge-orphan')
    expect(unlinked.at(-1)?.payload['reason']).toBe('parent-stream-missing-or-short')
    expect(rt.mesh.log.verify().ok).toBe(true)
  })

  it('keeps unsynced events when no leader exists and retries after leadership is available', async () => {
    const { ctx, rt } = await mountRuntime({ meshAutoLeader: false })
    const session = await createLiveSession(ctx, { id: SessionId('bridge-no-leader') })
    expect(() => { session.append('turn/start', { turn: 1 }) }).not.toThrow()
    expect(rt.mesh.log.replay('session:bridge-no-leader')).toHaveLength(0)
    expect(rt.audit.list({ kindPrefix: 'mesh.session.sync_failed' }).length).toBeGreaterThan(0)
    expect(rt.meshSession.snapshot().lastSyncedSeq['bridge-no-leader']).toBe(-1)

    rt.mesh.registry.registerNode({
      nodeId: 'late-mothership',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      capabilities: ['filesystem'],
      isolationTiers: ['directory'],
    })
    rt.mesh.registry.claimLeadership('late-mothership')
    expect(() => { session.append('step/start', { turn: 1, step: 1 }) }).not.toThrow()
    await rt.meshSession.catchUp(session)

    const replay = rt.mesh.log.replay('session:bridge-no-leader')
    expect(replay.map(event => payloadSeqOf(event.payload))).toEqual([0, 1])
    expect(replay.map(event => event.type)).toEqual(['turn/start', 'step/start'])
    expect(rt.mesh.log.verify().ok).toBe(true)
  })

  it('contains append failures from observer callbacks and retries the missed event', async () => {
    const { ctx, rt } = await mountRuntime({ meshAutoLeader: true, meshNodeId: 'bridge-isolation-mothership' })
    const session = await createLiveSession(ctx, { id: SessionId('bridge-isolation') })
    const spy = vi.spyOn(rt.mesh, 'appendAsLeader').mockImplementation(() => {
      throw new AgentOsError('AGENTOS_MESH_LEADER_EPOCH_STALE', 'simulated stale leader for observer isolation')
    })
    expect(() => { session.append('turn/start', { turn: 1 }) }).not.toThrow()
    expect(rt.mesh.log.replay('session:bridge-isolation')).toHaveLength(0)
    expect(rt.audit.list({ kindPrefix: 'mesh.session.sync_failed' }).length).toBeGreaterThan(0)
    spy.mockRestore()

    await rt.meshSession.catchUp(session)
    const replay = rt.mesh.log.replay('session:bridge-isolation')
    expect(replay).toHaveLength(1)
    expect(replay[0]?.type).toBe('turn/start')
    expect(payloadSeqOf(replay[0]?.payload ?? {})).toBe(0)
    expect(rt.mesh.log.verify().ok).toBe(true)
  })

  it('catches up a session that was already live before the runtime mounted without duplicates', async () => {
    const ctx = await mountHost()
    const session = await createLiveSession(ctx, { id: SessionId('bridge-existing') })
    session.append('turn/start', { turn: 1 })
    const dataDir = mkdtempSync(join(tmpdir(), 'agentos-session-bridge-existing-'))
    const rt = new AgentOsRuntime(ctx, { dataDir, meshAutoLeader: true, meshNodeId: 'bridge-existing-mothership' })
    await rt.mount()
    onTestFinished(() => {
      rt.dispose()
    })
    await rt.meshSession.catchUp()
    const replay = rt.mesh.log.replay('session:bridge-existing')
    expect(replay).toHaveLength(1)
    expect(payloadSeqOf(replay[0]?.payload ?? {})).toBe(0)
    expect(rt.meshSession.snapshot().lastSyncedSeq['bridge-existing']).toBe(0)
    await rt.meshSession.catchUp(session)
    expect(rt.mesh.log.replay('session:bridge-existing')).toHaveLength(1)
    expect(rt.mesh.log.verify().ok).toBe(true)
  })
})
