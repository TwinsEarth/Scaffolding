import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import ApprovalHubService, { type ApprovalHubRecord } from '@deepseek-ai/dsh-approval-hub'

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'approval-hub-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function agentFor(sessionId: string, events: Array<{ type: string; data: Record<string, unknown> }> = []) {
  return { id: `agent-${sessionId}`, session: { id: sessionId, readEvents: async () => events } }
}

async function mount(dataDir: string, config: Record<string, unknown> = {}): Promise<{ ctx: Context; hub: ApprovalHubService }> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(ApprovalHubService, { dataDir, ...config })
  return { ctx, hub: ctx.approvalHub }
}

describe('approval hub unified pending and cross-channel decisions', () => {
  it('stores one pending record and broadcasts it once to every channel; first decision wins globally', async () => {
    const { hub } = await mount(dir())
    const seen: Array<{ channel: string; id: string }> = []
    const offDesktop = hub.registerChannel({ id: 'desktop', present: (record) => { seen.push({ channel: 'desktop', id: record.id }) } })
    hub.registerChannel({ id: 'web', present: (record: ApprovalHubRecord) => { seen.push({ channel: 'web', id: record.id }) } })
    hub.registerChannel({ id: 'im', present: (record) => { seen.push({ channel: 'im', id: record.id }) } })
    const pending = hub.request({ agent: agentFor('session-1'), toolName: 'bash', params: { command: 'ls' } })
    hub.registerChannel({ id: 'acp', present: (record) => { seen.push({ channel: 'acp', id: record.id }) } })
    await Promise.resolve()
    expect(hub.pendingRecords()).toHaveLength(1)
    const id = hub.pendingRecords()[0]!.id
    expect(seen.map(item => item.id)).toEqual([id, id, id])
    expect(hub.decide(id, 'allowed-once', { channel: 'web', userId: 'alice' })).toBe(true)
    expect(hub.decide(id, 'rejected', { channel: 'desktop', userId: 'alice' })).toBe(false)
    expect(hub.decide(id, 'rejected', { channel: 'im', userId: 'alice' })).toBe(false)
    await expect(pending).resolves.toBe('allowed-once')
    expect(hub.pendingRecords()).toHaveLength(0)
    expect(hub.list()).toHaveLength(1)
    expect(hub.list()[0]!.decidedBy).toBe('web:alice')
    offDesktop()
    expect(hub.channelCount()).toBe(3)
    // duplicate submission with the same dedupe key joins the existing pending promise
    const first = hub.request({ agent: agentFor('s2'), toolName: 'write', callId: 'c1' })
    const second = hub.request({ agent: agentFor('s2'), toolName: 'write', callId: 'c1' })
    expect(hub.pendingRecords()).toHaveLength(1)
    const secondId = hub.pendingRecords()[0]!.id
    hub.decide(secondId, 'rejected', { channel: 'im', userId: 'bob' })
    await expect(first).resolves.toBe('rejected')
    await expect(second).resolves.toBe('rejected')
  })

  it('binds allowed-once grants to session, tool, params hash and expiry, and consumes only once', async () => {
    const { hub } = await mount(dir(), { grantTtlMs: 1000 })
    const params = { command: 'git status', cwd: '/repo' }
    const pending = hub.request({ agent: agentFor('sess-grant'), toolName: 'bash', params, callId: 'call-1' })
    const id = hub.pendingRecords()[0]!.id
    hub.decide(id, 'allowed-once', { channel: 'im', userId: 'u1' })
    await expect(pending).resolves.toBe('allowed-once')
    const hash = hub.listGrants()[0]!.paramsHash
    expect(hub.hasValidGrant({ sessionId: 'sess-grant', toolName: 'bash', paramsHash: hash })).toBe(true)
    // wrong session, tool, or hash never matches
    expect(hub.consumeGrant({ sessionId: 'other', toolName: 'bash', paramsHash: hash })).toBe(false)
    expect(hub.consumeGrant({ sessionId: 'sess-grant', toolName: 'write', paramsHash: hash })).toBe(false)
    expect(hub.consumeGrant({ sessionId: 'sess-grant', toolName: 'bash', paramsHash: '0'.repeat(64) })).toBe(false)
    expect(hub.consumeGrant({ sessionId: 'sess-grant', toolName: 'bash', paramsHash: hash })).toBe(true)
    expect(hub.consumeGrant({ sessionId: 'sess-grant', toolName: 'bash', paramsHash: hash })).toBe(false)
    // default deny when no grant matches; expired grant is rejected
    expect(hub.consumeGrant({ sessionId: 'unknown', toolName: 'bash', params: {} })).toBe(false)
    const second = hub.request({ agent: agentFor('sess-exp'), toolName: 'bash', params: { a: 1 } })
    const secondId = hub.pendingRecords()[0]!.id
    hub.decide(secondId, 'allowed-once', { channel: 'web', userId: 'u2' })
    await second
    const grant = hub.listGrants().find(item => item.sessionId === 'sess-exp')!
    expect(hub.consumeGrant({ sessionId: 'sess-exp', toolName: 'bash', paramsHash: grant.paramsHash, nowMs: Date.parse(grant.expiresAt) + 1 })).toBe(false)
  })

  it('derives argument hash from session tool/call event and audits every transition for replay', async () => {
    const { hub } = await mount(dir())
    hub.registerChannel({ id: 'desktop', present: () => {} })
    const events = [{ type: 'tool/call', data: { callId: 'call-9', name: 'bash', arguments: '{"cmd":"rm -rf /tmp/x"}' } }]
    const derived = await hub.paramsHashFor(agentFor('sess-hash', events), 'bash', 'call-9')
    const pending = hub.request({ agent: agentFor('sess-hash', events), toolName: 'bash', callId: 'call-9', paramsHash: derived })
    void pending
    const record = hub.pendingRecords()[0]!
    const other = hub.request({ agent: agentFor('sess-hash-2'), toolName: 'bash', params: { cmd: 'rm -rf /tmp/x' } })
    void other
    const otherRecord = hub.pendingRecords().find(item => item.id !== record.id)!
    expect(record.paramsHash).toBe(otherRecord.paramsHash)
    hub.decide(record.id, 'rejected', { channel: 'desktop', userId: 'u3' })
    hub.decide(otherRecord.id, 'rejected', { channel: 'desktop', userId: 'u3' })
    await Promise.all([pending, other])
    const replay = hub.replayAudit()
    expect(replay[record.id]?.status).toBe('decided')
    expect(replay[record.id]?.outcome).toBe('rejected')
    expect(hub.auditLog().map(entry => entry.event)).toEqual(['requested', 'requested', 'decided', 'decided'])
    expect(hub.auditLog()[1]!.seq).toBe(2)
  })

  it('expires pending requests as rejected automatically', async () => {
    const { hub } = await mount(dir(), { ttlMs: 30 })
    hub.registerChannel({ id: 'im', present: () => {} })
    const outcome = await hub.request({ agent: agentFor('sess-ttl'), toolName: 'bash', params: { x: 1 }, ttlMs: 25 })
    expect(outcome).toBe('rejected')
    expect(hub.pendingRecords()).toHaveLength(0)
    expect(hub.list()[0]!.status).toBe('expired')
    expect(hub.list()[0]!.expired).toBe(true)
    expect(hub.auditLog().map(entry => entry.event)).toEqual(['requested', 'expired'])
    expect(hub.replayAudit()[hub.list()[0]!.id]?.status).toBe('expired')
  })

  it('rejects a pending record left by a previous process on restart and preserves audit history', async () => {
    const dataDir = dir()
    const first = await mount(dataDir, { ttlMs: 60_000 })
    first.hub.registerChannel({ id: 'web', present: () => {} })
    const pending = first.hub.request({ agent: agentFor('sess-restart'), toolName: 'bash', params: { y: 2 } })
    const id = first.hub.pendingRecords()[0]!.id
    // A second process starts with the same durable store while the first still holds the request.
    const second = await mount(dataDir, { ttlMs: 60_000 })
    const record = second.hub.list().find(item => item.id === id)!
    expect(record.status).toBe('expired')
    expect(record.decidedBy).toBe('restart')
    expect(record.outcome).toBe('rejected')
    expect(second.hub.auditLog().some(entry => entry.event === 'restart-rejected' && entry.id === id)).toBe(true)
    // The old process can still be disposed without corrupting the restarted state.
    await first.ctx.fiber.dispose()
    await expect(pending).resolves.toBe('cancelled')
  })
})
