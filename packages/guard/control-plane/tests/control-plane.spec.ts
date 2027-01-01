import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONTROL_DOMAINS,
  ControlPlaneError,
  OwnershipRegistry,
  REQUIRED_TRACE_DOMAINS,
  formatTraceparent,
  parseTraceparent,
  redactTraceAttributes,
} from '../src/index.ts'
import { ControlPlaneService } from '../src/service.ts'

const temporaryDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirs.push(dir)
  return dir
}

/** Complete service config: Cordis normalizes schema defaults into required fields. */
function controlPlaneConfig(dataDir: string) {
  return {
    dataDir,
    maxInMemoryTraces: 5000,
    persistTraces: true,
    redactAttributes: true,
    maxAttributeLength: 512,
    registerDefaults: true,
  }
}

afterEach(() => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('ownership convergence', () => {
  it('declares the four canonical authorities and convergent delegation chains', () => {
    const registry = new OwnershipRegistry()
    expect(registry.specification('schedule').authorityId).toBe('dsh:schedule')
    expect(registry.specification('approval').authorityId).toBe('dsh:approval-hub')
    expect(registry.specification('sandbox').authorityId).toBe('dsh:sandbox')
    expect(registry.specification('memory').authorityId).toBe('agentos:memory')

    for (const domain of CONTROL_DOMAINS) {
      for (const participant of registry.participants(domain)) {
        const chain = registry.delegationChain(domain, participant.id)
        expect(chain.at(-1)).toBe(registry.specification(domain).authorityId)
      }
    }
    expect(registry.isAuthoritative('schedule', 'dsh:schedule')).toBe(true)
    expect(registry.isAuthoritative('schedule', 'teamagent:schedule')).toBe(false)
    expect(registry.delegationChain('schedule', 'teamagent:schedule')).toEqual(['teamagent:schedule', 'dsh:schedule'])
  })

  it('rejects a second authority and cross-domain delegation (fail closed)', () => {
    const registry = new OwnershipRegistry()
    expect(() => registry.register({ domain: 'schedule', id: 'agentos:scheduler', role: 'authority', delegatesTo: null }))
      .toThrow(ControlPlaneError)
    expect(() => registry.register({ domain: 'schedule', id: 'rogue:scheduler', role: 'authority', delegatesTo: null }))
      .toThrow(/already has authority/u)
    expect(() => registry.register({
      domain: 'approval',
      id: 'approval:foreign',
      role: 'adapter',
      delegatesTo: 'dsh:schedule',
    })).toThrow(/belongs to domain schedule/u)
    expect(() => registry.register({
      domain: 'memory',
      id: 'memory:orphan',
      role: 'adapter',
      delegatesTo: 'missing:gateway',
    })).toThrow(/not registered/u)
    expect(() => registry.register({
      domain: 'memory',
      id: 'memory:loop-target',
      role: 'adapter',
      delegatesTo: null,
    })).toThrow(/delegatesTo/u)
    expect(registry.isAuthoritative('memory', 'scaffold:memory-federation')).toBe(false)
    expect(registry.delegationChain('memory', 'scaffold:memory-federation')).toEqual([
      'scaffold:memory-federation',
      'agentos:memory',
    ])
  })

  it('requires explicit reason for overrideAuthority and keeps chains convergent', () => {
    const registry = new OwnershipRegistry()
    expect(() => registry.overrideAuthority('sandbox', 'sandbox:next', '   ')).toThrow(/reason/u)
    const updated = registry.overrideAuthority('sandbox', 'sandbox:next', 'migrating sandbox policy authority')
    expect(updated.authorityId).toBe('sandbox:next')
    expect(registry.isAuthoritative('sandbox', 'sandbox:next')).toBe(true)
    expect(registry.isAuthoritative('sandbox', 'dsh:sandbox')).toBe(false)
    // Former authority is now an adapter delegating to the new authority, and its dependents still converge.
    expect(registry.delegationChain('sandbox', 'dsh:execution-broker')).toEqual([
      'dsh:execution-broker',
      'dsh:sandbox',
      'sandbox:next',
    ])
  })

  it('audits live mounting, service-key collisions and missing required authorities', () => {
    const registry = new OwnershipRegistry()
    const mounted = { schedule: {}, approvalHub: {}, sandbox: {} }
    const clean = registry.audit(key => (mounted as Record<string, unknown>)[key])
    expect(clean.converged).toBe(true)
    expect(clean.domains.find(d => d.domain === 'memory')?.authorityMounted).toBeNull()

    const missingSchedule = registry.audit(() => undefined, { requireMountedAuthorities: true })
    expect(missingSchedule.converged).toBe(false)
    expect(missingSchedule.findings.some(f => f.includes('ctx.schedule'))).toBe(true)

    const collision = new OwnershipRegistry()
    collision.register({
      domain: 'approval',
      id: 'rogue:approval-adapter',
      role: 'adapter',
      delegatesTo: 'dsh:approval-hub',
      serviceKey: 'schedule',
    })
    const report = collision.audit(() => ({}))
    expect(report.converged).toBe(false)
    expect(report.findings.some(f => f.includes('Service key collision'))).toBe(true)
  })

  it('persists ownership atomically and rejects corrupt state on reload', async () => {
    const dir = tempDir('cp-owner-')
    const ctx = new Context()
    await ctx.plugin(ControlPlaneService, controlPlaneConfig(dir))
    const service = ctx.controlPlane
    service.registerParticipant({
      domain: 'memory',
      id: 'external:mem0:tenant-a',
      role: 'adapter',
      delegatesTo: 'scaffold:memory-federation',
      description: 'Mem0 provider scoped to tenant-a',
    })
    expect(service.verifyAuditChain().ok).toBe(true)

    const ctx2 = new Context()
    await ctx2.plugin(ControlPlaneService, controlPlaneConfig(dir))
    const reloaded = ctx2.controlPlane
    expect(reloaded.participants('memory').some(p => p.id === 'external:mem0:tenant-a')).toBe(true)
    expect(reloaded.delegationChain('memory', 'external:mem0:tenant-a')).toEqual([
      'external:mem0:tenant-a',
      'scaffold:memory-federation',
      'agentos:memory',
    ])
    await ctx2.fiber.dispose()
    await ctx.fiber.dispose()

    writeFileSync(join(dir, 'ownership.json'), '{"schemaVersion":999}', 'utf8')
    const ctx3 = new Context()
    await expect(ctx3.plugin(ControlPlaneService, controlPlaneConfig(dir))).rejects.toThrow(/schemaVersion/u)
    expect(JSON.parse(readFileSync(join(dir, 'ownership.json'), 'utf8'))).toEqual({ schemaVersion: 999 })
  })
})

describe('unified trace specification', () => {
  it('round-trips W3C traceparent and rejects malformed or all-zero headers', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const spanId = '00f067aa0ba902b7'
    const header = formatTraceparent({ traceId, spanId, traceFlags: '01' })
    expect(header).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
    expect(parseTraceparent(header)).toEqual({ traceId, spanId, traceFlags: '01' })
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeUndefined()
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeUndefined()
    expect(parseTraceparent('garbage')).toBeUndefined()
    expect(parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01')).toBeUndefined()
  })

  it('redacts sensitive keys, inline tokens and nested payloads', () => {
    const redacted = redactTraceAttributes({
      apiKey: 'sk-secret-value-123456',
      note: 'connect with Bearer abcdef123456.token or ghp_abcdefghijklmnopqrstuvwx',
      auth: 'Authorization: Basic abc123',
      payload: { password: 'should-never-appear-plain' },
      retry: 3,
      cached: false,
    }, { enabled: true, maxLength: 200 })
    expect(redacted['apiKey']).toBe('[REDACTED]')
    expect(redacted['note']).not.toContain('abcdef123456')
    expect(redacted['note']).not.toContain('ghp_')
    expect(redacted['auth']).not.toContain('Basic abc123')
    expect(String(redacted['payload'])).not.toContain('should-never-appear-plain')
    expect(redacted['retry']).toBe(3)
    expect(redacted['cached']).toBe(false)
  })

  it('traces spans across all 7 domains, propagates parent ids, persists and survives restart', async () => {
    const dir = tempDir('cp-trace-')
    const ctx = new Context()
    await ctx.plugin(ControlPlaneService, controlPlaneConfig(dir))
    const service = ctx.controlPlane
    expect(service.traceCoverage().complete).toBe(false)
    expect(service.traceCoverage().missing.length).toBe(7)

    const turn = service.traceSpan('turn', 'agent-turn-1', { sessionId: 's-1' })
    for (const domain of REQUIRED_TRACE_DOMAINS) {
      const child = domain === 'turn' ? turn : turn.child(domain, `${domain}-work`)
      child.addAttributes({ tool: domain, password: 'top-secret-pw', inputLength: 42 })
      child.end('ok')
    }
    // Idempotent end must not record a second span.
    expect(turn.end('error').status).toBe('ok')
    service.traceEvent({ domain: 'delivery', name: 'channel-receipt', sessionId: 's-1', attributes: { ok: true } })
    expect(service.traceCoverage('s-1').complete).toBe(true)
    expect(service.traceCoverage('s-1').missing).toEqual([])
    expect(service.traceQuery({ domain: 'tool' }).some(e => e.parentSpanId === turn.spanId)).toBe(true)

    const toolEvents = service.traceQuery({ domain: 'tool' })
    expect(toolEvents.length).toBeGreaterThan(0)
    expect(toolEvents[0]?.attributes['password']).toBe('[REDACTED]')
    await ctx.fiber.dispose()

    const ctx2 = new Context()
    await ctx2.plugin(ControlPlaneService, controlPlaneConfig(dir))
    const restored = ctx2.controlPlane
    expect(restored.traceCoverage('s-1').complete).toBe(true)
    expect(restored.traceStats().count).toBeGreaterThanOrEqual(8)
    expect(restored.traceQuery({ traceId: turn.traceId }).length).toBeGreaterThanOrEqual(7)
    await ctx2.fiber.dispose()
  })
})
