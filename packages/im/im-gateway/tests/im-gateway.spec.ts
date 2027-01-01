import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import ImGatewayService, { CHANNEL_PRIORITY, type GatewayDeliveryRequest } from '@deepseek-ai/dsh-im-gateway'
import ApprovalHubService from '@deepseek-ai/dsh-approval-hub'
import type { ImActivity, ImButtonEvent } from '@deepseek-ai/dsh-im'

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'im-gateway-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function activity(overrides: Partial<ImActivity> = {}): ImActivity {
  return {
    session: {
      key: 'im:dispatcher:lark-bot', owner: 'dispatcher', sessionId: 'session-im-1' as ImActivity['session']['sessionId'], generation: 0,
      composition: { agentPreset: 'default', cwd: '/tmp', provider: 'mock', model: 'mock' },
      chat: 'lark:bot-1|chat-1' as NonNullable<ImActivity['session']['chat']>,
      createdAt: 0, lastActiveAt: 0,
    },
    turn: 1, status: 'done', startedAt: 100, updatedAt: 200,
    segments: [{ kind: 'text', text: '自动最终回复内容' }],
    ...overrides,
  }
}

async function mount(config: Record<string, unknown> = {}, dataDir = join(tempDir(), 'gw')): Promise<{ ctx: Context; gateway: ImGatewayService; dataDir: string }> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(ImGatewayService, { dataDir, ...config })
  return { ctx, gateway: ctx.imGateway, dataDir }
}

describe('im gateway final reply, outbox, and restart recovery', () => {
  it('default final-reply policy delivers a session with no explicit output renderer once and dedupes by turn', async () => {
    const { ctx, gateway } = await mount()
    const sent: GatewayDeliveryRequest[] = []
    gateway.setDeliveryTransport({ id: 'fake', async send(request) { sent.push(request); return { ok: true, receiptId: `m-${sent.length}` } } })
    ctx.emit('im/activity', activity(), 'end')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      chatKey: 'lark:bot-1|chat-1', botId: 'lark:bot-1', channel: 'lark', kind: 'final-reply', content: '自动最终回复内容',
      idempotencyKey: 'final:session-im-1:1', sessionId: 'session-im-1', turn: 1,
    })
    expect(gateway.outbox()).toHaveLength(1)
    expect(gateway.outbox()[0]!.status).toBe('sent')
    expect(gateway.outbox()[0]!.receipt).toBe('m-1')
    // A repeated end event for the same turn never sends twice.
    const duplicate = await gateway.submitFinalReply({ sessionId: 'session-im-1', turn: 1, chatKey: 'lark:bot-1|chat-1', text: '自动最终回复内容' })
    expect(duplicate.idempotencyKey).toBe('final:session-im-1:1')
    expect(sent).toHaveLength(1)
    // Explicit renderer id also uses the final-reply path; error status produces a concise failure reply if no text.
    const result = await gateway.submitFinalReply({ sessionId: 'session-im-1', turn: 2, chatKey: 'lark:bot-1|chat-1', text: '执行失败：model unavailable' })
    expect(result.status).toBe('sent')
    expect(sent.at(-1)!.content).toBe('执行失败：model unavailable')
  })

  it('recovers pending outbox deliveries after restart and does not duplicate them', async () => {
    const dataDir = join(tempDir(), 'gw-restart')
    const first = await mount({}, dataDir)
    const pending = await first.gateway.submitFinalReply({ sessionId: 's-restart', turn: 1, chatKey: 'feishu:bot-9|chat-9', text: 'restart me' })
    expect(pending.status).toBe('pending')
    expect(first.gateway.pendingOutbox()).toHaveLength(1)
    await first.ctx.fiber.dispose()
    // New process reads the durable outbox and flushes through its transport.
    const sent: GatewayDeliveryRequest[] = []
    const second = await mount({}, dataDir)
    expect(second.gateway.pendingOutbox()).toHaveLength(1)
    second.gateway.setDeliveryTransport({ id: 'fake-2', async send(request) { sent.push(request); return { ok: true, receiptId: 'after-restart' } } })
    await second.gateway.flushOutbox()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ content: 'restart me', idempotencyKey: 'final:s-restart:1', chatKey: 'feishu:bot-9|chat-9' })
    expect(second.gateway.pendingOutbox()).toHaveLength(0)
    expect(second.gateway.outbox()[0]).toMatchObject({ status: 'sent', receipt: 'after-restart', attempts: 1 })
    await second.gateway.flushOutbox()
    expect(sent).toHaveLength(1)
    // A third restart sees only delivered state and sends nothing.
    const third = await mount({}, dataDir)
    expect(third.gateway.pendingOutbox()).toHaveLength(0)
  })
})

describe('im gateway channels, webhooks, single-writer locks, and multi-process coordination', () => {
  it('orders channels with Feishu/Lark/QQ first and gates disabled channels', async () => {
    const { gateway } = await mount({ enabledChannels: ['email', 'qq', 'feishu', 'lark', 'wecom', 'dingtalk', 'slack', 'discord'] })
    expect(gateway.channels()).toEqual([...CHANNEL_PRIORITY])
    const disabled = await gateway.handleWebhook('telegram', { body: { id: 'x' } })
    expect(disabled).toEqual({ accepted: false, duplicate: false, error: 'channel-disabled' })
  })

  it('dedupes webhook events 100%, verifies signatures, and coordinates via single-writer locks across instances', async () => {
    const dataDir = join(tempDir(), 'gw-webhook')
    const secret = 'top-secret'
    const first = await mount({ webhookSecrets: { feishu: secret } }, dataDir)
    const second = await mount({ webhookSecrets: { feishu: secret }, ownerId: 'second-process' }, dataDir)
    let handled = 0
    first.gateway.registerWebhookHandler('feishu', async (event) => { handled += 1; return { ok: true, eventId: event.eventId } })
    const body = { header: { event_id: 'evt-1' }, event: { message: { message_id: 'm1', text: 'hello' } } }
    const rawBody = JSON.stringify(body)
    const signature = ImGatewayService.signWebhook(secret, rawBody)
    const bad = await first.gateway.handleWebhook('feishu', { headers: { 'x-signature': 'sha256=deadbeef' }, body, rawBody })
    expect(bad).toMatchObject({ accepted: false, error: 'invalid-signature' })
    // Process A owns the writer lock; Process B returns retryable lock-held instead of double processing.
    const held = first.gateway.acquireWriterLock('webhook:feishu', 30_000)
    expect(held.acquired).toBe(true)
    const blocked = await second.gateway.handleWebhook('feishu', { headers: { 'x-signature': signature }, body, rawBody })
    expect(blocked).toMatchObject({ accepted: false, duplicate: false, retryable: true })
    expect(blocked.error).toContain('held')
    expect(first.gateway.releaseWriterLock('webhook:feishu')).toBe(true)
    const accepted = await second.gateway.handleWebhook('feishu', { headers: { 'x-signature': signature }, body, rawBody })
    expect(accepted).toEqual({ accepted: true, duplicate: false, eventId: 'evt-1', response: { accepted: true } })
    expect(handled).toBe(0) // handler belongs to process A; job accepted by B but not double-run
    // Duplicate retry after success is dropped by the durable idempotency key.
    const duplicate = await first.gateway.handleWebhook('feishu', { headers: { 'x-idempotency-key': 'evt-1', 'x-signature': signature }, body, rawBody })
    expect(duplicate).toEqual({ accepted: false, duplicate: true, eventId: 'evt-1' })
    const acceptedFirst = await first.gateway.handleWebhook('feishu', { headers: { 'x-signature': signature }, body: { ...body, header: { event_id: 'evt-2' } }, rawBody: JSON.stringify({ ...body, header: { event_id: 'evt-2' } }) })
    // Signature was computed for evt-1 raw body, so evt-2 fails signature unless re-signed.
    expect(acceptedFirst).toMatchObject({ accepted: false, error: 'invalid-signature' })
    const body2 = { ...body, header: { event_id: 'evt-2' } }
    const raw2 = JSON.stringify(body2)
    const ok2 = await first.gateway.handleWebhook('feishu', { headers: { 'x-signature': ImGatewayService.signWebhook(secret, raw2) }, body: body2, rawBody: raw2 })
    expect(ok2.accepted).toBe(true)
    expect(handled).toBe(1)
    // Same event processed by a second process after release is deduped via shared durable state.
    const dupSecond = await second.gateway.handleWebhook('feishu', { headers: { 'x-signature': signature }, body, rawBody })
    expect(dupSecond.duplicate).toBe(true)
  })

  it('supports stale lock takeover and refuses release by non-owner', async () => {
    const dataDir = join(tempDir(), 'gw-lock')
    const first = await mount({ lockTtlMs: 20, ownerId: 'owner-a' }, dataDir)
    const second = await mount({ lockTtlMs: 20, ownerId: 'owner-b' }, dataDir)
    const held = first.gateway.acquireWriterLock('job', 20)
    expect(held.acquired).toBe(true)
    expect(second.gateway.acquireWriterLock('job', 20).acquired).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(second.gateway.acquireWriterLock('job', 20).acquired).toBe(true)
    expect(first.gateway.releaseWriterLock('job')).toBe(false)
    expect(second.gateway.releaseWriterLock('job')).toBe(true)
    const ran = await second.gateway.withWriterLock('job2', () => 'ok')
    expect(ran).toBe('ok')
  })
})

describe('im gateway approval cards and multi-bot session isolation', () => {
  it('routes approval cards per bound session, approves in-card, binds one-shot grants, and enforces expiry', async () => {
    const dataDir = join(tempDir(), 'gw-approval')
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(ApprovalHubService, { dataDir: join(dataDir, 'hub'), ttlMs: 60_000, grantTtlMs: 60_000 })
    await ctx.plugin(ImGatewayService, { dataDir })
    const gateway = ctx.imGateway
    const hub = ctx.approvalHub
    const cards: Array<{ chatKey: string; botId: string; approvalId: string; card: unknown }> = []
    gateway.setApprovalCardTransport({
      async sendCard(chatKey, botId, record, card) {
        cards.push({ chatKey, botId, approvalId: record.id, card })
        return { ok: true, messageId: `card-${cards.length}` }
      },
    })
    gateway.bindSessionChat('sess-a', 'lark:bot-a|chat-a')
    gateway.bindSessionChat('sess-b', 'qq:bot-b|chat-b')
    const agent = (sessionId: string) => ({ id: `agent-${sessionId}`, session: { id: sessionId, snapshotEvents: () => [] } })
    const pendingA = hub.request({ agent: agent('sess-a'), toolName: 'bash', params: { cmd: 'ls' }, reason: 'run command' })
    const pendingB = hub.request({ agent: agent('sess-b'), toolName: 'write', params: { path: 'a.txt' }, reason: 'write file' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(cards).toHaveLength(2)
    expect(cards.find(card => card.chatKey === 'lark:bot-a|chat-a')?.botId).toBe('lark:bot-a')
    expect(cards.find(card => card.chatKey === 'qq:bot-b|chat-b')?.botId).toBe('qq:bot-b')
    const idA = hub.pendingRecords().find(record => record.sessionId === 'sess-a')!.id
    const idB = hub.pendingRecords().find(record => record.sessionId === 'sess-b')!.id
    expect(cards.find(card => card.approvalId === idA)?.chatKey).toBe('lark:bot-a|chat-a')
    expect(cards.find(card => card.approvalId === idB)?.chatKey).toBe('qq:bot-b|chat-b')
    // Cross-chat button is rejected; correct chat approval wins only once.
    expect(gateway.handleApprovalAction({ approvalId: idA, decision: 'approve', userId: 'alice', chatKey: 'qq:bot-b|chat-b' })).toEqual({ decided: false, reason: 'chat-mismatch' })
    expect(gateway.handleApprovalAction({ approvalId: idA, decision: 'approve', userId: 'alice', chatKey: 'lark:bot-a|chat-a' })).toEqual({ decided: true, outcome: 'allowed-once' })
    await expect(pendingA).resolves.toBe('allowed-once')
    expect(gateway.handleApprovalAction({ approvalId: idA, decision: 'reject', userId: 'alice', chatKey: 'lark:bot-a|chat-a' })).toEqual({ decided: false, reason: 'not-pending-or-expired' })
    // Session B stays pending and is unaffected by A's decision.
    expect(hub.pendingRecords().map(record => record.id)).toEqual([idB])
    // Limited-time one-shot grant is bound to session, tool, params hash and expiry.
    expect(hub.consumeGrant({ sessionId: 'sess-a', toolName: 'bash', params: { cmd: 'ls' } })).toBe(true)
    expect(hub.consumeGrant({ sessionId: 'sess-b', toolName: 'bash', params: { cmd: 'ls' } })).toBe(false)
    expect(hub.consumeGrant({ sessionId: 'sess-a', toolName: 'bash', params: { cmd: 'ls' } })).toBe(false)
    // Reject via the IM button event path for session B.
    ctx.emit('im/button', {
      id: `approval:reject:${idB}`, chat: { key: 'qq:bot-b|chat-b' }, user: { id: 'bob' },
    } as ImButtonEvent)
    await expect(pendingB).resolves.toBe('rejected')
    // Expired request auto-rejects and later buttons do nothing.
    const expired = hub.request({ agent: agent('sess-a'), toolName: 'bash', params: { cmd: 'rm' }, ttlMs: 20 })
    await expect(expired).resolves.toBe('rejected')
    const expiredId = hub.list()[hub.list().length - 1]!.id
    expect(gateway.handleApprovalAction({ approvalId: expiredId, decision: 'approve', userId: 'alice', chatKey: 'lark:bot-a|chat-a' })).toEqual({ decided: false, reason: 'not-pending-or-expired' })
  })
})
