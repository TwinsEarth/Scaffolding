import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService, { ApprovalRequestId, type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-tools'
import {
  AGENT_UNIVERSE_BADGE,
  AGENT_UNIVERSE_PRESET,
  effectiveStageFlags,
  type FeatureFlags,
} from '@deepseek-ai/dsh-agentos-core'
import { DEFAULT_TOKEN_POLICY_CONFIG } from '@deepseek-ai/dsh-agentos-token'
import { MAIN_AGENT_TOOL_NAMES } from '@deepseek-ai/dsh-agentos-universe'
import {
  FANG_PLUGIN_PACKAGE_NAME,
  FANG_PLUGIN_EXACT_VERSION,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  W2M_PLUGIN_PACKAGE_NAME,
  W2M_PLUGIN_EXACT_VERSION,
} from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AgentOsRuntime } from '../src/runtime.ts'
import * as AgentOsPlugin from '../src/index.ts'

class FakeAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    this.calls.push(options)
    yield { type: 'text-delta', index: 0, text: 'ok' }
  }
}

const ALL_FLAGS: FeatureFlags = { master: true, G0: true, G1: true, G2: true, G3: true }

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return ''
}

function errorCodeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return codeOf(error) || 'NO_CODE'
  }
  return undefined
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function mountBaseHost(): Promise<{ ctx: Context; fake: FakeAdapter }> {
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('agentos runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('agentos runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('agentos runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  const fake = new FakeAdapter()
  ctx.llm.registerAdapter(['deepseek-official', 'other-provider'], fake)
  return { ctx, fake }
}

async function mountStandalone(
  options: Partial<ConstructorParameters<typeof AgentOsRuntime>[1]> = {},
): Promise<{ ctx: Context; rt: AgentOsRuntime; fake: FakeAdapter }> {
  const { ctx, fake } = await mountBaseHost()
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-runtime-'))
  const rt = new AgentOsRuntime(ctx, { dataDir, ...options })
  await rt.mount()
  onTestFinished(() => {
    rt.dispose()
  })
  return { ctx, rt, fake }
}

function llmRequest(session: Session, model: string, provider = 'deepseek-official'): GenerateOptions {
  return {
    provider,
    model,
    sessionId: session.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  }
}

describe('AgentOsRuntime host integration (Decisions 1-2, 9)', () => {
  it('Decision 1 & 2: 10M/1M/8192 Flash defaults, fifth preset metadata, first-use token confirm and fail-closed model gate', async () => {
    expect(DEFAULT_TOKEN_POLICY_CONFIG.dailyLimit).toBe(10_000_000)
    expect(DEFAULT_TOKEN_POLICY_CONFIG.taskLimit).toBe(1_000_000)
    expect(DEFAULT_TOKEN_POLICY_CONFIG.outputReserve).toBe(8192)
    expect(DEFAULT_TOKEN_POLICY_CONFIG.allowModelUpgrade).toBe(false)
    expect(DEFAULT_TOKEN_POLICY_CONFIG.defaultProvider).toBe('deepseek-official')
    expect(DEFAULT_TOKEN_POLICY_CONFIG.defaultModel).toBe('deepseek-flash')

    const { ctx, rt, fake } = await mountStandalone()

    expect(ctx.permissionPresets.names).toContain(AGENT_UNIVERSE_PRESET)
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toContain(AGENT_UNIVERSE_PRESET)
    expect(ctx.permissionPresets.catalog().defaultOptions.map(option => option.value)).not.toContain(AGENT_UNIVERSE_PRESET)
    expect(ctx.permissionPresets.catalog().defaultPreset).not.toBe(AGENT_UNIVERSE_PRESET)
    expect(ctx.permissionPresets.optionOf(AGENT_UNIVERSE_PRESET).name).toBe('智能体宇宙')
    expect(AGENT_UNIVERSE_BADGE).toBe('OS')
    const presetSpec = ctx.permissionPresets.resolve(AGENT_UNIVERSE_PRESET)
    expect(presetSpec.sandbox).toBe('workspace-write')
    expect(presetSpec.approval).toBe('ask')

    const session = await createLiveSession(ctx, { id: SessionId('universe-candidate-main') })
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(false)

    const beforePreset = session.snapshotEvents().filter(e => e.type === 'permission/preset').length
    expect(errorCodeOf(() => { ctx.permissionPresets.set(session, AGENT_UNIVERSE_PRESET) })).toBe('AGENTOS_TOKEN_UNCONFIGURED')
    expect(session.snapshotEvents().filter(e => e.type === 'permission/preset').length).toBe(beforePreset)
    expect(ctx.permissionPresets.current(session)).not.toBe(AGENT_UNIVERSE_PRESET)

    const chat = await createLiveSession(ctx, { id: SessionId('ordinary-chat-session') })
    await drain(ctx.llm.stream(llmRequest(chat, 'deepseek-flash')))
    expect(fake.calls.length).toBe(1)

    rt.confirmTokenPolicy()
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(true)
    ctx.permissionPresets.set(session, AGENT_UNIVERSE_PRESET)
    expect(ctx.permissionPresets.current(session)).toBe(AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(session)?.status).toBe('active')
    })
    expect(rt.controller.getMainSessionId()).toBe(String(session.id))

    rt.tokenPolicyStore.updateSettings({ allowModelUpgrade: true })
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(false)
    const callsBeforeBlock = fake.calls.length
    await expect(drain(ctx.llm.stream(llmRequest(session, 'deepseek-flash')))).rejects.toMatchObject({
      code: 'AGENTOS_TOKEN_UNCONFIGURED',
    })
    expect(fake.calls.length).toBe(callsBeforeBlock)
    await drain(ctx.llm.stream(llmRequest(chat, 'deepseek-flash')))
    expect(fake.calls.length).toBe(callsBeforeBlock + 1)

    rt.confirmTokenPolicy({ allowModelUpgrade: false })
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(true)
    await drain(ctx.llm.stream(llmRequest(session, 'deepseek-flash')))
    const callsBeforeUpgradeDeny = fake.calls.length
    await expect(drain(ctx.llm.stream(llmRequest(session, 'deepseek-pro')))).rejects.toMatchObject({
      code: 'AGENTOS_POLICY_DENIED',
    })
    expect(fake.calls.length).toBe(callsBeforeUpgradeDeny)

    rt.tokenPolicyStore.updateSettings({ allowModelUpgrade: true })
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(false)
    rt.confirmTokenPolicy()
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(true)
    await drain(ctx.llm.stream(llmRequest(session, 'deepseek-pro')))
    expect(fake.calls.length).toBe(callsBeforeUpgradeDeny + 1)

    rt.tokenPolicyStore.updateSettings({ dailyLimit: 5_000_000 })
    expect(rt.tokenPolicyStore.isConfirmed()).toBe(true)
  })

  it('Decision 1 & 2: fresh process restore with persisted preset and unconfirmed Token fails closed (never active)', async () => {
    const first = await mountStandalone()
    first.rt.confirmTokenPolicy()
    const firstSession = await createLiveSession(first.ctx, { id: SessionId('restored-universe-session') })
    first.ctx.permissionPresets.set(firstSession, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(first.rt.universeView(firstSession)?.status).toBe('active')
    })
    const persistedEvents = firstSession.snapshotEvents()
    const presetEventCount = persistedEvents.filter(e => e.type === 'permission/preset').length
    expect(presetEventCount).toBeGreaterThan(0)

    // Fresh host context with independent dataDir (Token policy unconfigured).
    const second = await mountStandalone()
    expect(second.rt.tokenPolicyStore.isConfirmed()).toBe(false)
    const restoreTarget = await createLiveSession(second.ctx, { id: SessionId('restart-restore-target') })
    expect(errorCodeOf(() => { second.ctx.permissionPresets.set(restoreTarget, AGENT_UNIVERSE_PRESET) })).toBe('AGENTOS_TOKEN_UNCONFIGURED')
    const presetBefore = restoreTarget.snapshotEvents().filter(e => e.type === 'permission/preset').length
    restoreTarget.append('permission/preset', { preset: AGENT_UNIVERSE_PRESET })
    expect(restoreTarget.snapshotEvents().filter(e => e.type === 'permission/preset').length).toBe(presetBefore + 1)
    second.rt.controller.startRestoreFromPreset(String(restoreTarget.id))
    // Allow async enter()->assertAdmission() rejection and catch handler to settle.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(second.rt.controller.statusOf(String(restoreTarget.id))).toBe('unadopted')
    expect(second.rt.controller.isActive(String(restoreTarget.id))).toBe(false)
    expect(second.rt.universeView(restoreTarget)?.status ?? 'unadopted').not.toBe('active')
    expect(restoreTarget.snapshotEvents().some(e => e.type === 'universe/adopt')).toBe(false)
  })

  it('disposes the live preset cleanly without recording host.dispose_error', async () => {
    const { rt } = await mountStandalone()
    expect(rt.audit.list({ kindPrefix: 'host.dispose_error' })).toHaveLength(0)
    expect(() => { rt.dispose() }).not.toThrow()
    expect(rt.audit.list({ kindPrefix: 'host.dispose_error' })).toHaveLength(0)
  })

  it('regression v3.3.1: visible user sessions selecting/restoring 智能体宇宙 run as main instead of forwarding into a hidden main', async () => {
    const { ctx, rt, fake } = await mountStandalone()
    rt.confirmTokenPolicy()
    const first = await createLiveSession(ctx, { id: SessionId('session-visible-first') })
    ctx.permissionPresets.set(first, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(first)?.status).toBe('active')
      expect(rt.controller.isMainSession(String(first.id))).toBe(true)
    })

    const second = await createLiveSession(ctx, { id: SessionId('session-visible-second') })
    ctx.permissionPresets.set(second, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(second)?.status).toBe('active')
      expect(rt.controller.isMainSession(String(second.id))).toBe(true)
    })
    expect(rt.controller.registry.getAdoption(String(second.id))?.role).toBe('main')

    // A standalone session persisted as an active child (legacy broken state) promotes itself to main on restore.
    const restored = await createLiveSession(ctx, { id: SessionId('session-legacy-child') })
    await rt.controller.enter(String(restored.id), { role: 'child' })
    expect(rt.controller.isMainSession(String(restored.id))).toBe(false)
    rt.controller.startRestoreFromPreset(String(restored.id))
    await vi.waitFor(() => {
      expect(rt.controller.isMainSession(String(restored.id))).toBe(true)
      expect(rt.universeView(restored)?.status).toBe('active')
    })
    expect(rt.controller.registry.getAdoption(String(restored.id))?.role).toBe('main')

    const callsBefore = fake.calls.length
    await drain(ctx.llm.stream(llmRequest(first, 'deepseek-flash')))
    await drain(ctx.llm.stream(llmRequest(second, 'deepseek-flash')))
    await drain(ctx.llm.stream(llmRequest(restored, 'deepseek-flash')))
    expect(fake.calls.length).toBe(callsBefore + 3)
  })

  it('Decision 9: effectiveStageFlags cumulative semantics and admission/stage convergence inside v3.2.0', async () => {
    expect(effectiveStageFlags({ master: false, G0: true, G1: true, G2: true, G3: true })).toEqual({
      G0: false, G1: false, G2: false, G3: false,
    })
    expect(effectiveStageFlags({ master: true, G0: true, G1: false, G2: true, G3: true })).toEqual({
      G0: true, G1: false, G2: false, G3: false,
    })
    expect(effectiveStageFlags({ master: true, G0: false, G1: true, G2: true, G3: true })).toEqual({
      G0: false, G1: false, G2: false, G3: false,
    })
    expect(effectiveStageFlags({ master: true, G0: true, G1: true, G2: true, G3: false })).toEqual({
      G0: true, G1: true, G2: true, G3: false,
    })
    expect(effectiveStageFlags(ALL_FLAGS)).toEqual({ G0: true, G1: true, G2: true, G3: true })

    const disabledMaster = await mountStandalone({ flags: { master: false, G0: true, G1: true, G2: true, G3: true } })
    disabledMaster.rt.confirmTokenPolicy()
    expect(errorCodeOf(() => { disabledMaster.rt.controller.assertAdmission('any-session') })).toBe('AGENTOS_FEATURE_DISABLED')

    const g2Off = await mountStandalone({ flags: { master: true, G0: true, G1: true, G2: false, G3: true } })
    g2Off.rt.confirmTokenPolicy()
    expect(errorCodeOf(() => { g2Off.rt.controller.assertAdmission('any-session') })).toBe('AGENTOS_FEATURE_DISABLED')
    const session = await createLiveSession(g2Off.ctx, { id: SessionId('flag-gated-session') })
    expect(errorCodeOf(() => { g2Off.ctx.permissionPresets.set(session, AGENT_UNIVERSE_PRESET) })).toBe('AGENTOS_FEATURE_DISABLED')

    const g3Off = await mountStandalone({ flags: { master: true, G0: true, G1: true, G2: true, G3: false } })
    g3Off.rt.confirmTokenPolicy()
    const main = await createLiveSession(g3Off.ctx, { id: SessionId('g3-off-main') })
    await g3Off.rt.controller.enter(String(main.id), { role: 'main' })
    const g3Tool = g3Off.rt.toolSpecs.find(spec => spec.requiredStage === 'G3')
    if (g3Tool !== undefined) {
      await expect(g3Tool.execute({}, { callerSessionId: String(main.id), invocationId: 'flag-g3' })).rejects.toMatchObject({
        code: 'AGENTOS_FEATURE_DISABLED',
      })
    }
  })

  it('Cordis plugin entry mounts cleanly and registers 27 main tools and fifth preset', async () => {
    const { ctx } = await mountBaseHost()
    const dataDir = mkdtempSync(join(tmpdir(), 'agentos-plugin-entry-'))
    await ctx.plugin(AgentOsPlugin, {
      dataDir,
      featureMaster: true,
      featureG0: true,
      featureG1: true,
      featureG2: true,
      featureG3: true,
      maxConcurrentSandboxes: 4,
      adoptionTimeoutMs: 10_000,
    })
    expect(ctx.permissionPresets.catalog().options.map(o => o.value)).toContain(AGENT_UNIVERSE_PRESET)
    for (const name of MAIN_AGENT_TOOL_NAMES) {
      expect(ctx.tools.get(name)).toBeDefined()
    }
    expect(MAIN_AGENT_TOOL_NAMES.length).toBe(27)
  })

  it('27 main tools are scoped to main session, cross-session reads gated, audit chain valid and explicit leave restores preset', async () => {
    const { ctx, rt } = await mountStandalone()
    expect(rt.toolSpecs.map(spec => spec.name).sort()).toEqual([...MAIN_AGENT_TOOL_NAMES].sort())
    for (const name of MAIN_AGENT_TOOL_NAMES) {
      expect(ctx.tools.get(name)).toBeDefined()
    }

    rt.confirmTokenPolicy()
    const main = await createLiveSession(ctx, { id: SessionId('main-scope-session') })
    ctx.permissionPresets.set(main, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.controller.getMainSessionId()).toBe(String(main.id))
      expect(rt.universeView(main)?.status).toBe('active')
    })

    const outsider = await createLiveSession(ctx, { id: SessionId('outsider-caller-session') })
    for (const spec of rt.toolSpecs) {
      await expect(spec.execute({}, { callerSessionId: String(outsider.id), invocationId: `inv-${spec.name}` })).rejects.toMatchObject({
        code: 'AGENTOS_TOOL_SCOPE_FORBIDDEN',
      })
    }

    const child = await createLiveSession(ctx, { id: SessionId('universe-child-session') })
    await rt.controller.enter(String(child.id), { role: 'child', parentSessionId: String(main.id) })
    const plain = await createLiveSession(ctx, { id: SessionId('plain-non-universe-session') })
    await expect(rt.controller.readSessionForMain(String(main.id))).resolves.toMatchObject({ sessionId: String(main.id) })
    await expect(rt.controller.readSessionForMain(String(child.id))).resolves.toMatchObject({ sessionId: String(child.id) })
    await expect(rt.controller.readSessionForMain(String(plain.id))).rejects.toMatchObject({
      code: 'AGENTOS_CROSS_SESSION_FORBIDDEN',
    })
    await expect(rt.controller.readSessionForMain(String(plain.id), [String(plain.id)])).resolves.toMatchObject({
      sessionId: String(plain.id),
    })

    expect(rt.audit.verifyChain().ok).toBe(true)
    rt.controller.leave(String(main.id), 'user-leave-test', true)
    await vi.waitFor(() => {
      expect(ctx.permissionPresets.current(main)).toBe('workspace-write')
    })
    await vi.waitFor(() => {
      expect(rt.universeView(main)?.status).toBe('unadopted')
    })
    // v3.2.5 G2 regression: after leaving, the old main session must no longer be governed and routine
    // tools must stop asking for G2 user approval (workspace-write delegates to host policy).
    expect(rt.controller.getMainSessionId()).toBeUndefined()
    expect(rt.controller.isMainSession(String(main.id))).toBe(false)
    expect(rt.controller.isGovernedSession(String(main.id))).toBe(false)
    const afterLeave = rt.evaluateToolCall('bash', { command: 'ls -la' }, String(main.id), 'inv-after-leave')
    expect(afterLeave.kind).not.toBe('ask')
    expect(afterLeave.kind).toBe('allow')
    expect(rt.audit.verifyChain().ok).toBe(true)
  })
})

describe('AgentOsRuntime red lines and network/consent gates (Decisions 3-5, 7)', () => {
  it('Decision 3: fiat payment/withdrawal is hard deny (never ask) in every session; credits escrow works and fiat conversion throws', async () => {
    const { ctx, rt } = await mountStandalone()
    rt.confirmTokenPolicy()
    const plain = await createLiveSession(ctx, { id: SessionId('fiat-plain-session') })
    const main = await createLiveSession(ctx, { id: SessionId('fiat-universe-main') })
    ctx.permissionPresets.set(main, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(main)?.status).toBe('active')
    })

    for (const sid of [String(plain.id), String(main.id), '']) {
      const out = rt.evaluateToolCall('payment', { fiatAmount: 100, currency: 'CNY' }, sid, 'inv-fiat')
      expect(out.kind).toBe('deny')
      expect(out.code).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
      const withdraw = rt.evaluateToolCall('withdraw', { fiatAmount: 50 }, sid, 'inv-withdraw')
      expect(withdraw.kind).toBe('deny')
      expect(withdraw.code).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
    }

    rt.taskMesh.credits.createAccount('payer-account', 500)
    rt.taskMesh.credits.createAccount('worker-account', 0)
    const lock = rt.taskMesh.credits.lockCredits('bounty-task-1', 'payer-account', 120, 'op-lock-credits-1')
    expect(lock.amount).toBe(120)
    expect(lock.state).toBe('locked')
    const receipt = rt.taskMesh.credits.settleLock(lock.lockId, 'worker-account', 'op-settle-credits-1')
    expect(rt.taskMesh.credits.verifyReceipt(receipt)).toBe(true)
    expect(rt.taskMesh.credits.getAccount('worker-account').balance).toBe(120)
    expect(rt.taskMesh.credits.getAccount('payer-account').balance).toBe(380)
    expect(rt.taskMesh.credits.getAccount('payer-account').locked).toBe(0)
    expect(rt.taskMesh.credits.getAccount('payer-account').balance + rt.taskMesh.credits.getAccount('worker-account').balance).toBe(500)
    expect(errorCodeOf(() => { rt.taskMesh.credits.assertNoFiatConversion() })).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
  })

  it('Decision 4: NetworkConsent default off, explicit settings, action/capability/quota whitelists and Universe-only gate', async () => {
    const { ctx, rt } = await mountStandalone()
    expect(rt.network.consent.getState().active).toBe(false)
    expect(rt.network.consent.isActive()).toBe(false)
    expect(errorCodeOf(() => { rt.network.consent.assertAllowed('publish-task', 0) })).toBe('AGENTOS_NETWORK_CONSENT_REQUIRED')

    rt.confirmTokenPolicy()
    const plain = await createLiveSession(ctx, { id: SessionId('net-plain-session') })
    const main = await createLiveSession(ctx, { id: SessionId('net-universe-main') })
    ctx.permissionPresets.set(main, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(main)?.status).toBe('active')
    })

    const outsideNet = rt.evaluateToolCall('network_publish', {
      task: 't1', rewardCredits: 0, networkConsentEnabled: true, withinConsentQuota: true,
    }, String(plain.id), 'inv-net-plain')
    expect(outsideNet.kind).toBe('deny')
    expect(outsideNet.code).toBe('AGENTOS_NETWORK_CONSENT_REQUIRED')

    const unconsentedNet = rt.evaluateToolCall('network_publish', {
      task: 't1', rewardCredits: 0, networkConsentEnabled: true, withinConsentQuota: true,
    }, String(main.id), 'inv-net-unconsented')
    expect(unconsentedNet.kind).toBe('deny')
    expect(unconsentedNet.code).toBe('AGENTOS_NETWORK_CONSENT_REQUIRED')

    expect(errorCodeOf(() => rt.network.consent.enable({
      allowedActions: [],
      perTaskCreditLimit: 100,
      dailyCreditLimit: 500,
      capabilityWhitelist: ['code'],
      maxParallelTasks: 2,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }))).toBe('AGENTOS_NETWORK_CONSENT_INVALID')

    rt.network.consent.enable({
      allowedActions: ['publish-task'],
      perTaskCreditLimit: 100,
      dailyCreditLimit: 500,
      capabilityWhitelist: ['code'],
      maxParallelTasks: 2,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(rt.network.consent.isActive()).toBe(true)
    expect(() => { rt.network.consent.assertAllowed('publish-task', 10, { capability: 'code' }) }).not.toThrow()
    expect(errorCodeOf(() => { rt.network.consent.assertAllowed('claim-task', 0) })).toBe('AGENTOS_NETWORK_ACTION_FORBIDDEN')
    expect(errorCodeOf(() => { rt.network.consent.assertAllowed('publish-task', 150) })).toBe('AGENTOS_NETWORK_QUOTA_EXCEEDED')
    expect(errorCodeOf(() => { rt.network.consent.assertAllowed('publish-task', 10, { capability: 'other-cap' }) })).toBe('AGENTOS_NETWORK_CAPABILITY_FORBIDDEN')

    const consentedNet = rt.evaluateToolCall('network_publish', { task: 't1', rewardCredits: 0 }, String(main.id), 'inv-net-consented')
    expect(consentedNet.code).not.toBe('AGENTOS_NETWORK_CONSENT_REQUIRED')
    expect(consentedNet.kind).toBe('ask')

    rt.network.consent.disable()
    expect(rt.network.consent.isActive()).toBe(false)
  })

  it('Decision 5: external untrusted tasks without container are denied (ignoring forged containerAvailable args)', async () => {
    const { ctx, rt } = await mountStandalone()
    const plain = await createLiveSession(ctx, { id: SessionId('sandbox-plain-session') })
    const outPlain = rt.evaluateToolCall('sandbox_exec', {
      command: 'echo hi', externalUntrusted: true, containerAvailable: true,
    }, String(plain.id), 'inv-sbx-1')
    expect(outPlain.kind).toBe('deny')
    expect(outPlain.code).toBe('AGENTOS_CONTAINER_REQUIRED')

    const execSpy = vi.fn(() => 'executed')
    expect(errorCodeOf(() => { rt.network.executeExternalUntrustedTask('untrusted text', false, execSpy) })).toBe('AGENTOS_CONTAINER_REQUIRED')
    expect(execSpy).not.toHaveBeenCalled()
    expect(rt.network.executeExternalUntrustedTask('untrusted text', true, execSpy)).toBe('executed')
    expect(execSpy).toHaveBeenCalledTimes(1)
  })

  it('Decision 7: unknown source plugins never auto-install or auto-invoke; preapproved plugins allowed', async () => {
    const { rt } = await mountStandalone()
    expect(errorCodeOf(() => { rt.capabilities.assertNeverAutoInstall('@unknown/third-party') })).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
    expect(rt.capabilities.canAutoInvoke('@unknown/third-party').allowed).toBe(false)

    for (const sid of ['', 'plain-session-id']) {
      const install = rt.evaluateToolCall('plugin_install', { package: '@unknown/third-party@9.9.9' }, sid, 'inv-plug-1')
      expect(install.kind).toBe('deny')
      expect(install.code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
      const cli = rt.evaluateToolCall('bash', { command: 'pnpm add some-unknown-dsh-plugin' }, sid, 'inv-plug-2')
      expect(cli.kind).toBe('deny')
      expect(cli.code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
      const known = rt.evaluateToolCall('plugin_install', { package: `${FANG_PLUGIN_PACKAGE_NAME}@${FANG_PLUGIN_EXACT_VERSION}` }, sid, 'inv-plug-3')
      expect(known.code).not.toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
    }
    expect(rt.capabilities.canAutoInvoke(FANG_PLUGIN_PACKAGE_NAME).allowed).toBe(true)
    expect(rt.capabilities.canAutoInvoke(W2M_PLUGIN_PACKAGE_NAME).allowed).toBe(true)
    expect(FANG_PLUGIN_EXACT_VERSION).toBe('3.13.5')
    expect(W2M_PLUGIN_EXACT_VERSION).toBe('3.10.1')
    expect(FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES.length).toBe(5)
  })

  it('Bundle health failure closes admission to the universe (AGENTOS_BUNDLE_UNHEALTHY)', async () => {
    let healthy = false
    const { rt } = await mountStandalone({ bundleHealth: () => (healthy ? { ok: true } : { ok: false, detail: 'bundle unhealthy test' }) })
    rt.confirmTokenPolicy()
    expect(errorCodeOf(() => { rt.controller.assertAdmission('health-gated-session') })).toBe('AGENTOS_BUNDLE_UNHEALTHY')
    healthy = true
    expect(() => { rt.controller.assertAdmission('health-gated-session') }).not.toThrow()
  })

  it('v3.2.1: Personal Agent Mesh control plane is wired with leader-fenced log and unified approvals', async () => {
    const { rt } = await mountStandalone()
    expect(rt.mesh.snapshot().protocolVersion).toBe('1')
    expect(rt.mesh.snapshot().identity.commanderId.length).toBeGreaterThan(0)
    rt.mesh.registry.registerNode({
      nodeId: 'win-mothership',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      capabilities: ['shell'],
      isolationTiers: ['directory', 'process'],
    })
    const leader = rt.mesh.registry.claimLeadership('win-mothership')
    const event = rt.mesh.appendAsLeader({
      streamId: 'session:main',
      type: 'mesh.note',
      payload: { password: 'runtime-secret' },
    })
    expect(event.nodeId).toBe('win-mothership')
    expect(event.epoch).toBe(leader.epoch)
    expect(JSON.stringify(event.payload)).not.toContain('runtime-secret')
    expect(rt.mesh.log.verify()).toEqual({ ok: true, count: 1, streams: 1 })
    expect(rt.mesh.approvals.submit({
      actionKind: 'shell.exec',
      actionDigest: 'digest-runtime',
      riskClass: 'G2',
      originNodeId: 'win-mothership',
    }).status).toBe('pending')
    expect(rt.mesh.snapshot().pendingApprovals).toBe(1)
    expect(errorCodeOf(() => {
      rt.mesh.approvals.submit({
        actionKind: 'shell.exec',
        actionDigest: 'digest-g3',
        riskClass: 'G3',
        originNodeId: 'win-mothership',
      })
    })).toBe('AGENTOS_POLICY_DENIED')
    expect(rt.installer).toBeDefined()
  })

  it('v3.2.2: Agent Memory is wired into the runtime with shared audit, extraction, retrieval and evolution', async () => {
    const { rt } = await mountStandalone()
    const scope = { userId: 'runtime-user', projectId: 'runtime-project', visibility: 'private' as const, sessionId: 'runtime-session' }
    const write = rt.memory.writeInput({
      scope,
      userText: 'User prefers Vitest for unit tests and strict TypeScript checks in the Scaffold workspace.',
      toolResults: [{ name: 'shell', content: 'pnpm test completed with 18 passing tests', ref: 'job:runtime' }],
    })
    expect(write.created).toBeGreaterThanOrEqual(2)
    const hits = rt.memory.retrieve({ scope, text: 'Vitest strict TypeScript', recordAccess: false }).hits
    expect(hits.some(hit => hit.memory.content.includes('Vitest'))).toBe(true)
    const context = rt.memory.assembleContext({ scope, task: 'Which test runner does the user prefer?', tokenBudget: 300 })
    expect(context.prompt).toContain('[memory:')
    const evolution = rt.memory.evolve({
      scope,
      task: 'Run memory runtime verification',
      result: 'Runtime memory test passed',
      success: true,
      evaluation: { score: 0.9, notes: 'Keep memory runtime checks deterministic and offline.' },
    })
    expect(evolution.feedback.label).toBe('success')
    expect(evolution.writes.some(item => item.decision === 'created')).toBe(true)
    expect(rt.memory.verify().ok).toBe(true)
    expect(rt.audit.list({ kindPrefix: 'memory.' }).length).toBeGreaterThan(0)
    expect(rt.memory.stats({ userId: 'runtime-user', projectId: 'runtime-project' }).total).toBeGreaterThan(0)
    expect(rt.memory.getWorking(scope).items.length).toBeGreaterThan(0)
    expect(rt.memory.policy.workingWindowSize).toBe(8)
  })

  it('v3.2.3: TeamAgent is wired into the runtime with shared audit, built-in SOPs and role-resolved approvals', async () => {
    const { rt } = await mountStandalone()
    expect(rt.teamAgent.executors.list()).toHaveLength(10)
    const owner = rt.teamAgent.directory.registerAccount({ username: 'rt-owner', password: 'password123', displayName: 'Runtime Owner' })
    const productLead = rt.teamAgent.directory.registerAccount({ username: 'rt-pm', password: 'password123', displayName: 'Runtime PM' })
    rt.teamAgent.directory.createProject({
      id: 'proj-runtime',
      name: 'Runtime TeamAgent',
      description: 'runtime integration',
      ownerId: owner.id,
      ownerName: 'Runtime Owner',
      defaultBranch: 'main',
    })
    rt.teamAgent.directory.upsertMember('proj-runtime', { memberId: productLead.id, name: 'Runtime PM', role: 'product-lead' })
    expect(rt.teamAgent.sops.resolvePublished('product-proposal').status).toBe('published')
    const run = await rt.teamAgent.runs.start({
      projectId: 'proj-runtime',
      sopId: 'product-proposal',
      input: 'Runtime TeamAgent verification',
      actorId: owner.id,
      model: 'deepseek-chat',
    })
    expect(run.status).toBe('waiting_approval')
    const gate = rt.teamAgent.approvals.pending('proj-runtime')[0]
    expect(gate?.approvers).toEqual([productLead.id])
    await rt.teamAgent.runs.decideApproval(gate?.id ?? '', { action: 'approve', actorId: productLead.id, comment: 'runtime approved' })
    expect(rt.teamAgent.runs.get(run.id).status).toBe('succeeded')
    expect(rt.audit.list({ kindPrefix: 'teamagent.' }).length).toBeGreaterThan(0)
    expect(rt.teamAgent.openApi()['openapi']).toBe('3.1.0')
    expect(rt.teamAgent.mcpTools().length).toBeGreaterThanOrEqual(15)
    expect(rt.teamAgent.local.descriptor.npxCommand).toBe('npx loopforge-cli install')
  })
})

describe('AgentOsRuntime G2 automatic approval (v3.3.1)', () => {
  let approvalSeq = 0

  function emitApproval(
    session: Session,
    callId: string,
    toolName: string,
    outcome: ApprovalOutcome,
  ): void {
    approvalSeq += 1
    const id = ApprovalRequestId(`g2-auto-request-${String(approvalSeq)}`)
    session.append('approval/asked', {
      id,
      toolName,
      callId: brandString<ToolCallId>(callId),
    })
    session.append('approval/decided', { id, outcome })
  }

  async function enterUniverse(rt: AgentOsRuntime, ctx: Context, id: string): Promise<Session> {
    const session = await createLiveSession(ctx, { id: SessionId(id) })
    ctx.permissionPresets.set(session, AGENT_UNIVERSE_PRESET)
    await vi.waitFor(() => {
      expect(rt.universeView(session)?.status).toBe('active')
    })
    return session
  }

  it('records manual approval, offers the 3s countdown on reuse, completes auto approval, and clears trust on rejection', async () => {
    const { ctx, rt } = await mountStandalone()
    rt.confirmTokenPolicy()
    const session = await enterUniverse(rt, ctx, 'g2-auto-approval-session')
    const sid = String(session.id)

    const manual = rt.evaluateToolCall('bash', { command: 'rm -rf build' }, sid, 'g2-call-manual')
    expect(manual).toMatchObject({ kind: 'ask' })
    expect(manual.autoApproval).toBeUndefined()
    emitApproval(session, 'g2-call-manual', 'bash', 'allowed-once')
    expect(rt.g2AutoApproval.snapshot(sid, 'bash')).toMatchObject({ tier: 'recent', eligible: true })

    await new Promise(resolve => setTimeout(resolve, 2))
    const auto = rt.evaluateToolCall('bash', { command: 'rm -rf build' }, sid, 'g2-call-auto')
    expect(auto).toMatchObject({ kind: 'ask', autoApproval: { countdownMs: 3_000 } })
    expect(rt.g2AutoApproval.snapshot(sid, 'bash')).toMatchObject({ pendingReservations: 1, remainingQuota: 9 })
    emitApproval(session, 'g2-call-auto', 'bash', 'allowed-once')
    expect(rt.g2AutoApproval.snapshot(sid, 'bash')).toMatchObject({
      automaticApprovalsInWindow: 1,
      pendingReservations: 0,
      tier: 'recent',
    })

    await new Promise(resolve => setTimeout(resolve, 2))
    const rejected = rt.evaluateToolCall('bash', { command: 'rm -rf build' }, sid, 'g2-call-reject')
    expect(rejected.autoApproval).toEqual({ countdownMs: 3_000 })
    emitApproval(session, 'g2-call-reject', 'bash', 'rejected')
    expect(rt.g2AutoApproval.snapshot(sid, 'bash')).toMatchObject({
      eligible: false,
      tier: 'none',
      pendingReservations: 0,
      automaticApprovalsInWindow: 1,
    })

    const afterReject = rt.evaluateToolCall('bash', { command: 'rm -rf build' }, sid, 'g2-call-after-reject')
    expect(afterReject.kind).toBe('ask')
    expect(afterReject.autoApproval).toBeUndefined()
  })

  it('clears trust, quota, and pending reservations when switching preset or explicitly leaving', async () => {
    const { ctx, rt } = await mountStandalone()
    rt.confirmTokenPolicy()

    const switched = await enterUniverse(rt, ctx, 'g2-auto-preset-switch')
    const switchedId = String(switched.id)
    rt.evaluateToolCall('bash', { command: 'rm -rf build' }, switchedId, 'switch-call-1')
    emitApproval(switched, 'switch-call-1', 'bash', 'allowed-once')
    await new Promise(resolve => setTimeout(resolve, 2))
    const pending = rt.evaluateToolCall('bash', { command: 'rm -rf build' }, switchedId, 'switch-call-2')
    expect(pending.autoApproval).toEqual({ countdownMs: 3_000 })
    expect(rt.g2AutoApproval.snapshot(switchedId, 'bash').pendingReservations).toBe(1)

    ctx.permissionPresets.set(switched, 'workspace-write')
    await vi.waitFor(() => {
      expect(rt.universeView(switched)?.status).toBe('unadopted')
    })
    expect(rt.g2AutoApproval.snapshot(switchedId, 'bash')).toMatchObject({
      eligible: false,
      pendingReservations: 0,
      automaticApprovalsInWindow: 0,
      remainingQuota: 10,
    })

    const explicit = await enterUniverse(rt, ctx, 'g2-auto-explicit-leave')
    const explicitId = String(explicit.id)
    rt.evaluateToolCall('bash', { command: 'rm -rf build' }, explicitId, 'leave-call-1')
    emitApproval(explicit, 'leave-call-1', 'bash', 'allowed-once')
    expect(rt.g2AutoApproval.snapshot(explicitId, 'bash').tier).toBe('recent')

    rt.controller.leave(explicitId, 'explicit-test', true)
    await vi.waitFor(() => {
      expect(rt.g2AutoApproval.snapshot(explicitId, 'bash').eligible).toBe(false)
    })
    expect(ctx.permissionPresets.current(explicit)).toBe('workspace-write')
  })
})
