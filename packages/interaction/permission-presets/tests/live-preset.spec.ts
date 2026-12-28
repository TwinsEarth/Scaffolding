import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createDetachedSession, createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { type SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

async function mountPresets() {
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('live-preset tests never execute shell commands', 'LIVE_PRESET_TEST_NO_SHELL') },
    run() { throw new HarnessError('live-preset tests never execute shell commands', 'LIVE_PRESET_TEST_NO_SHELL') },
    start() { throw new HarnessError('live-preset tests never execute shell commands', 'LIVE_PRESET_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  return ctx
}

function liveSpec(value: string, overrides: Partial<Parameters<PermissionPresetService['registerLivePreset']>[0]> = {}) {
  return {
    value,
    spec: { sandbox: 'workspace-write' as const, approval: 'ask' as const, name: '智能体宇宙', description: 'AgentOS governed universe preset' },
    admit: () => {},
    ...overrides,
  }
}

function errorCodeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    if (error instanceof HarnessError) return error.code
    if (typeof error === 'object' && error !== null && 'code' in error) return String(error.code)
    return 'NO_CODE'
  }
  return undefined
}

describe('PermissionPresetService.registerLivePreset (Decision 2: fifth preset)', () => {
  it('rejects reserved values, collisions, invalid knobs, and duplicate registrations', async () => {
    const ctx = await mountPresets()
    const svc = ctx.permissionPresets

    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('custom')))).toBe('PERMISSION_LIVE_PRESET_INVALID')
    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('auto')))).toBe('PERMISSION_LIVE_PRESET_INVALID')
    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('   ')))).toBe('PERMISSION_LIVE_PRESET_INVALID')
    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('workspace-write')))).toBe('PERMISSION_LIVE_PRESET_COLLISION')
    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('bad-sandbox', {
      spec: { sandbox: 'no-such-mode' as SandboxMode, approval: 'ask' },
    })))).toBe('PERMISSION_LIVE_PRESET_INVALID')

    const dispose = svc.registerLivePreset(liveSpec('agent-universe'))
    expect(errorCodeOf(() => svc.registerLivePreset(liveSpec('agent-universe')))).toBe('PERMISSION_LIVE_PRESET_DUPLICATE')
    await dispose()
    expect(svc.names).not.toContain('agent-universe')
  })

  it('appears in live names/catalog options but never in defaultOptions, and disposer removes it', async () => {
    const ctx = await mountPresets()
    const svc = ctx.permissionPresets
    const dispose = svc.registerLivePreset(liveSpec('agent-universe'))

    expect(svc.names).toContain('agent-universe')
    const cat = svc.catalog()
    expect(cat.options.map(o => o.value)).toContain('agent-universe')
    expect(cat.defaultOptions.map(o => o.value)).not.toContain('agent-universe')
    expect(svc.optionOf('agent-universe').name).toBe('智能体宇宙')
    expect(cat.defaultPreset).not.toBe('agent-universe')

    await dispose()
    expect(svc.names).not.toContain('agent-universe')
    expect(() => svc.resolve('agent-universe')).toThrow()
  })

  it('runs admit BEFORE any permission event, preserves idempotence, and orders leave -> select hooks', async () => {
    const ctx = await mountPresets()
    const svc = ctx.permissionPresets
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-select-session') })
    expect(svc.current(session)).toBe('workspace-write')

    const admitRefuse = vi.fn(() => {
      throw new HarnessError('Token policy not confirmed', 'AGENTOS_TOKEN_UNCONFIGURED')
    })
    const onSelectRefuse = vi.fn()
    svc.registerLivePreset(liveSpec('agent-universe', { admit: admitRefuse, onSelect: onSelectRefuse }))
    const beforeEvents = session.snapshotEvents().length
    expect(errorCodeOf(() => { svc.set(session, 'agent-universe') })).toBe('AGENTOS_TOKEN_UNCONFIGURED')
    expect(admitRefuse).toHaveBeenCalledTimes(1)
    expect(onSelectRefuse).not.toHaveBeenCalled()
    expect(session.snapshotEvents().length).toBe(beforeEvents)
    expect(svc.current(session)).toBe('workspace-write')

    // Re-register healthy hooks after disposing the refusing registration via a separate preset id.
    const order: string[] = []
    const admit = vi.fn((s: Parameters<typeof svc.current>[0]) => {
      const presetEvents = s.snapshotEvents().filter(e => e.type === 'permission/preset')
      order.push(`admit:${String(presetEvents.length)}`)
    })
    const onSelect = vi.fn((s: Parameters<typeof svc.current>[0]) => {
      const lastPreset = [...s.snapshotEvents()].reverse().find(e => e.type === 'permission/preset')
      order.push(`onSelect:${lastPreset !== undefined && lastPreset.type === 'permission/preset' ? lastPreset.data.preset : 'none'}`)
    })
    const onLeave = vi.fn((s: Parameters<typeof svc.current>[0]) => {
      const lastPreset = [...s.snapshotEvents()].reverse().find(e => e.type === 'permission/preset')
      order.push(`onLeave:${lastPreset !== undefined && lastPreset.type === 'permission/preset' ? lastPreset.data.preset : 'none'}`)
    })

    svc.registerLivePreset(liveSpec('universe-a', {
      admit,
      onSelect,
      onLeave: () => { order.push('onLeave-a') },
    }))
    svc.registerLivePreset(liveSpec('universe-b', {
      admit: () => { order.push('admit-b') },
      onLeave,
      onSelect: () => { order.push('onSelect-b') },
    }))

    svc.set(session, 'universe-a')
    expect(svc.current(session)).toBe('universe-a')
    expect(order[0]).toBe('admit:0')
    expect(order).toContain('onSelect:universe-a')

    // Re-selecting current live preset re-checks admission, writes 0 events, skips onSelect.
    order.length = 0
    const countAfterFirst = session.snapshotEvents().filter(e => e.type === 'permission/preset').length
    svc.set(session, 'universe-a')
    expect(order).toEqual(['admit:1'])
    expect(session.snapshotEvents().filter(e => e.type === 'permission/preset')).toHaveLength(countAfterFirst)

    // Moving to another live preset records preset event, calls previous onLeave, then target onSelect.
    order.length = 0
    svc.set(session, 'universe-b')
    expect(svc.current(session)).toBe('universe-b')
    expect(order.indexOf('onLeave-a')).toBeGreaterThan(order.indexOf('admit-b'))
    expect(order[order.length - 1]).toBe('onSelect-b')

    // Leaving a live preset back to workspace-write calls onLeave exactly once.
    order.length = 0
    svc.set(session, 'workspace-write')
    expect(svc.current(session)).toBe('workspace-write')
    expect(order).toEqual(['onLeave:workspace-write'])
  })

  it('restores live preset via admit + onRestore and rolls back Agent creation on admit failure (0 published)', async () => {
    const ctx = await mountPresets()
    const svc = ctx.permissionPresets

    const seedFor = async (id: string) => {
      const source = await createDetachedSession(ctx, { id: brandString<SessionId>(`${id}-source`) })
      source.append('permission/preset', { preset: 'agent-universe' })
      source.append('sandbox/mode', { mode: 'workspace-write' })
      source.append('approval/policy', { policy: 'ask' })
      return source.snapshotEvents()
    }

    const admit = vi.fn()
    const onRestore = vi.fn()
    const onSelect = vi.fn()
    svc.registerLivePreset(liveSpec('agent-universe', { admit, onRestore, onSelect }))

    const okId = brandString<SessionId>('restore-ok-agent')
    const okSeed = await seedFor('restore-ok')
    const { agent } = await ctx.agents.createFromData(
      await ctx.sessionData.create(okId, undefined, { seed: okSeed }),
    )
    expect(admit).toHaveBeenCalledTimes(1)
    expect(onRestore).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
    expect(svc.current(agent.session)).toBe('agent-universe')
    expect(ctx.approval.overrideOf(agent.session)).toBe('ask')

    // Now make admit refuse: creation must roll back with zero publication.
    admit.mockImplementationOnce(() => {
      throw new HarnessError('Token policy unconfirmed at restore', 'AGENTOS_TOKEN_UNCONFIGURED')
    })
    const failId = brandString<SessionId>('restore-fail-agent')
    const failSeed = await seedFor('restore-fail')
    const published = vi.fn()
    ctx.on('agent/created', published)

    await expect(ctx.agents.createFromData(
      await ctx.sessionData.create(failId, undefined, { seed: failSeed }),
    )).rejects.toThrow()
    expect(published).not.toHaveBeenCalled()
    expect(ctx.agents.get(failId)).toBeUndefined()
    expect(ctx.sessions.get(failId)).toBeUndefined()
    expect(svc.current(agent.session)).toBe('agent-universe')
  })
})
