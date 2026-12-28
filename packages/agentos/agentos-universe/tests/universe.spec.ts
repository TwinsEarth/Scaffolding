import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLedger, AgentOsError, DEFAULT_FEATURE_FLAGS, type FeatureFlags } from '@deepseek-ai/dsh-agentos-core'
import { TokenIntelligence, TokenPolicyStore } from '@deepseek-ai/dsh-agentos-token'
import { UniversePolicyGate } from '@deepseek-ai/dsh-agentos-policy'
import { LocalSandboxProvider, SandboxManager } from '@deepseek-ai/dsh-agentos-sandbox'
import { TaskMesh } from '@deepseek-ai/dsh-agentos-task-mesh'
import { AgentNet } from '@deepseek-ai/dsh-agentos-network'
import { describe, expect, it, onTestFinished, vi, type Mock } from 'vitest'
import { UniverseController } from '../src/universe.ts'
import { MAIN_AGENT_TOOL_NAMES, createMainAgentToolSpecs } from '../src/tools.ts'
import type { UniverseControllerOptions, UniverseHostBridge } from '../src/types.ts'

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(AgentOsError)
  expect((caught as AgentOsError).code).toBe(code)
}

function catchSyncCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof AgentOsError ? error.code : 'UNKNOWN'
  }
  return undefined
}

type HostMethod<K extends keyof UniverseHostBridge> = NonNullable<UniverseHostBridge[K]>

interface Harness {
  root: string
  dataDir: string
  workspaceDir: string
  audit: AuditLedger
  tokens: TokenIntelligence
  policy: UniversePolicyGate
  sandbox: SandboxManager
  policyStore: TokenPolicyStore
  controller: UniverseController
  mesh: TaskMesh
  emitted: { sessionId: string; type: string; data: Record<string, unknown> }[]
  failIdle: { current: Set<string> }
  onExplicitLeave: Mock<HostMethod<'onExplicitLeave'>>
  readSessionEvents: Mock<HostMethod<'readSessionEvents'>>
  requestUserConfirmation: Mock<HostMethod<'requestUserConfirmation'>>
  createMainAgent: Mock<HostMethod<'createMainAgent'>>
  w2mBridgeCall: ReturnType<typeof vi.fn>
  close: () => void
}

function makeHostBundle(workspaceDir: string, emitted: Harness['emitted'], failIdle: { current: Set<string> }, shared?: Partial<Harness>) {
  const onExplicitLeave = shared?.onExplicitLeave ?? vi.fn<HostMethod<'onExplicitLeave'>>(() => {})
  const readSessionEvents = shared?.readSessionEvents ?? vi.fn<HostMethod<'readSessionEvents'>>(async () => [{ type: 'user/message' }])
  const requestUserConfirmation = shared?.requestUserConfirmation ?? vi.fn<HostMethod<'requestUserConfirmation'>>(async () => ({ approved: true }))
  const createMainAgent = shared?.createMainAgent ?? vi.fn<HostMethod<'createMainAgent'>>(async () => ({ sessionId: 'main-session-1', agentId: 'main-agent-1' }))
  const host: UniverseHostBridge = {
    appendEvent: (sessionId, type, data) => { emitted.push({ sessionId, type, data }) },
    createMainAgent: input => createMainAgent(input),
    whenAgentIdle: async (sessionId) => {
      if (failIdle.current.has(sessionId)) {
        throw new AgentOsError('AGENTOS_BUNDLE_UNHEALTHY', 'simulated resume failure for child')
      }
    },
    onExplicitLeave: (sessionId) => { onExplicitLeave(sessionId) },
    readSessionEvents: (sessionId, limit) => readSessionEvents(sessionId, limit),
    requestUserConfirmation: input => requestUserConfirmation(input),
    getSessionCwd: () => workspaceDir,
  }
  return { host, onExplicitLeave, readSessionEvents, requestUserConfirmation, createMainAgent }
}

function makeUniverse(opts: { confirmToken?: boolean; flags?: FeatureFlags } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'agentos-univ-'))
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  writeFileSync(join(workspaceDir, 'base.txt'), 'base content', 'utf8')

  const audit = new AuditLedger({ directory: join(root, 'audit') })
  const policyStore = new TokenPolicyStore({ filePath: join(dataDir, 'token-policy.json') })
  if (opts.confirmToken !== false) policyStore.confirm({})
  const tokens = new TokenIntelligence({ policyStore, audit, stateDirectory: join(dataDir, 'token-state') })
  const policy = new UniversePolicyGate({ audit })

  const verifyRef: { fn: (token: string) => boolean } = { fn: () => false }
  const processProvider = new LocalSandboxProvider('process', {
    rootDir: join(root, 'sandboxes'),
    baseWorkspaceDir: workspaceDir,
    providerId: 'process',
    audit,
    verifyG2Token: token => verifyRef.fn(token),
  })
  const sandbox = new SandboxManager({ process: processProvider, maxConcurrent: 8 })

  const mesh = new TaskMesh({ dbPath: join(dataDir, 'mesh.sqlite'), audit })
  const network = new AgentNet({ dataDir: join(dataDir, 'net'), audit })
  const emitted: Harness['emitted'] = []
  const failIdle = { current: new Set<string>() }
  const {
    host,
    onExplicitLeave,
    readSessionEvents,
    requestUserConfirmation,
    createMainAgent,
  } = makeHostBundle(workspaceDir, emitted, failIdle)
  const w2mBridgeCall = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({
    results: [{ machine_id: 'dev-1', task_id: 'wt-1', exit_code: 0 }],
  }))

  const controllerOptions: UniverseControllerOptions = {
    dataDir,
    cwd: workspaceDir,
    audit,
    tokens,
    policy,
    sandbox,
    mesh,
    network,
    host,
    flags: opts.flags ?? DEFAULT_FEATURE_FLAGS,
    w2m: {
      ownedDeviceIds: ['dev-1'],
      allowedRootPaths: [workspaceDir],
      bridge: { call: w2mBridgeCall },
    },
  }
  const controller = new UniverseController(controllerOptions)
  verifyRef.fn = controller.verifyPromoteG2Token

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    controller.registry.close()
    mesh.close()
  }
  onTestFinished(() => { close() })

  return {
    root, dataDir, workspaceDir, audit, tokens, policy, sandbox, policyStore,
    controller, mesh, emitted, failIdle, onExplicitLeave, readSessionEvents,
    requestUserConfirmation, createMainAgent, w2mBridgeCall, close,
  }
}

function userMsg(text: string) {
  return { source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function mainMsg(text: string, adoptionId: string) {
  return { source: { kind: 'agentos.main', adoptionId }, content: [{ type: 'text', text }] }
}

describe('UniverseController admission, lifecycle, ACL & tools (Decisions 1, 2, 5, 6, 7, 9)', () => {
  it('Decision 1: unconfirmed Token blocks Universe entry BEFORE any event write; ordinary chat unaffected', async () => {
    const h = makeUniverse({ confirmToken: false })
    await rejectsCode(h.controller.enter('child-blocked', { role: 'child' }), 'AGENTOS_TOKEN_UNCONFIGURED')
    expect(h.controller.statusOf('child-blocked')).toBe('unadopted')
    expect(h.emitted).toHaveLength(0)
    expect(h.createMainAgent).not.toHaveBeenCalled()
    expect(h.controller.routePreStep('child-blocked', [userMsg('hi')])).toEqual({ action: 'next' })
    expect(h.controller.isGovernedSession('child-blocked')).toBe(false)
  })

  it('adoption lifecycle: enter -> active, hidden main marker written once, revision consistency, explicit leave & fresh adoptionId', async () => {
    const h = makeUniverse()
    const r1 = await h.controller.enter('child-1', { role: 'child', parentSessionId: 'parent-sess' })
    expect(r1.status).toBe('active')
    expect(r1.parentSessionId).toBe('parent-sess')
    await h.controller.enter('child-2', { role: 'child' })

    expect(h.createMainAgent).toHaveBeenCalledTimes(1)
    expect(h.emitted.filter(e => e.type === 'agentos/main')).toHaveLength(1)
    const activeStatusEvents = h.emitted.filter(e => e.sessionId === 'child-1' && e.type === 'universe/status' && e.data['status'] === 'active')
    expect(activeStatusEvents.length).toBeGreaterThanOrEqual(1)
    const latestRecord = h.controller.registry.getAdoption('child-1')
    expect(latestRecord).toBeDefined()
    expect(activeStatusEvents[activeStatusEvents.length - 1]!.data['revision']).toBe(latestRecord!.revision)
    expect(h.controller.viewOf('child-1').status).toBe('active')

    // Router: main -> next; unadopted -> next; active child splits main directives vs user text and drops stale adoptionId directives.
    expect(h.controller.routePreStep('main-session-1', [userMsg('hi')])).toEqual({ action: 'next' })
    expect(h.controller.routePreStep('ordinary-chat', [userMsg('chat')])).toEqual({ action: 'next' })
    const route = h.controller.routePreStep('child-1', [
      userMsg('user input'),
      mainMsg('valid directive', r1.adoptionId),
      mainMsg('stale directive', 'uad_stale_previous'),
    ])
    expect(route.action).toBe('route')
    if (route.action === 'route') {
      expect(route.enterMessages).toHaveLength(1)
      expect(route.forwardTexts).toEqual(['user input'])
    }

    // Non-explicit leave does not invoke onExplicitLeave preset restoration callback.
    h.controller.leave('child-2', 'non-user reason', false)
    expect(h.onExplicitLeave).not.toHaveBeenCalled()

    // Explicit user leave restores preset via host bridge, returns unadopted status.
    const left = h.controller.leave('child-1', 'user command', true)
    expect(left.status).toBe('unadopted')
    expect(h.onExplicitLeave).toHaveBeenCalledTimes(1)
    expect(h.onExplicitLeave).toHaveBeenCalledWith('child-1')
    const view = h.controller.viewOf('child-1')
    expect(view.status).toBe('unadopted')
    expect(h.controller.routePreStep('child-1', [userMsg('after leave')])).toEqual({ action: 'next' })

    // Re-entry mints a brand new adoptionId so stale directives cannot route.
    const r3 = await h.controller.enter('child-1', { role: 'child' })
    expect(r3.status).toBe('active')
    expect(r3.adoptionId).not.toBe(r1.adoptionId)
    expect(h.audit.verifyChain().ok).toBe(true)
  })

  it('v3.2.5 G2 regression: explicit leave clears the global mainSessionId so the old main session is no longer governed', async () => {
    const h = makeUniverse()
    await h.controller.enter('main-leave-session', { role: 'main' })
    expect(h.controller.getMainSessionId()).toBe('main-leave-session')
    expect(h.controller.isMainSession('main-leave-session')).toBe(true)
    expect(h.controller.isGovernedSession('main-leave-session')).toBe(true)

    h.controller.leave('main-leave-session', 'user command', true)

    expect(h.controller.getMainSessionId()).toBeUndefined()
    expect(h.controller.isMainSession('main-leave-session')).toBe(false)
    expect(h.controller.isGovernedSession('main-leave-session')).toBe(false)
    expect(h.controller.routePreStep('main-leave-session', [userMsg('after leave')])).toEqual({ action: 'next' })
    expect(h.audit.verifyChain().ok).toBe(true)

    // Leaving a child must not clear a different main session binding.
    await h.controller.enter('new-main-session', { role: 'main' })
    await h.controller.enter('some-child', { role: 'child', parentSessionId: 'new-main-session' })
    h.controller.leave('some-child', 'user leave child', true)
    expect(h.controller.getMainSessionId()).toBe('new-main-session')
    expect(h.controller.isGovernedSession('some-child')).toBe(false)
    expect(h.controller.isGovernedSession('new-main-session')).toBe(true)
  })

  it('restart recovery: persisted active resumes via resuming -> active; failure holds resume_failed (non-active, reject routing, no leave)', async () => {
    const h1 = makeUniverse()
    await h1.controller.enter('res-child-ok', { role: 'child' })
    await h1.controller.enter('res-child-bad', { role: 'child' })
    h1.onExplicitLeave.mockClear()
    h1.close()

    const mesh2 = new TaskMesh({ dbPath: join(h1.dataDir, 'mesh.sqlite'), audit: h1.audit })
    const network2 = new AgentNet({ dataDir: join(h1.dataDir, 'net2'), audit: h1.audit })
    const emitted2: Harness['emitted'] = []
    const { host: host2 } = makeHostBundle(h1.workspaceDir, emitted2, h1.failIdle, {
      onExplicitLeave: h1.onExplicitLeave,
      readSessionEvents: h1.readSessionEvents,
      requestUserConfirmation: h1.requestUserConfirmation,
      createMainAgent: h1.createMainAgent,
    })
    const controller2 = new UniverseController({
      dataDir: h1.dataDir,
      cwd: h1.workspaceDir,
      audit: h1.audit,
      tokens: h1.tokens,
      policy: h1.policy,
      sandbox: h1.sandbox,
      mesh: mesh2,
      network: network2,
      host: host2,
      flags: DEFAULT_FEATURE_FLAGS,
    })
    onTestFinished(() => {
      mesh2.close()
      controller2.registry.close()
    })

    // Persisted active is treated as non-active `resuming` until resumed.
    expect(controller2.statusOf('res-child-ok')).toBe('resuming')
    expect(controller2.isActive('res-child-ok')).toBe(false)
    expect(controller2.routePreStep('res-child-ok', [userMsg('x')]).action).toBe('reject')

    await controller2.resumeAfterRestart('res-child-ok')
    expect(controller2.statusOf('res-child-ok')).toBe('active')

    h1.failIdle.current.add('res-child-bad')
    await rejectsCode(controller2.resumeAfterRestart('res-child-bad'), 'AGENTOS_ADOPTION_RESUME_FAILED')
    expect(controller2.statusOf('res-child-bad')).toBe('resume_failed')
    expect(controller2.isActive('res-child-bad')).toBe(false)
    expect(controller2.routePreStep('res-child-bad', [userMsg('bypass')])).toMatchObject({ action: 'reject' })
    expect(h1.onExplicitLeave).not.toHaveBeenCalled()
    expect(h1.audit.verifyChain().ok).toBe(true)
  })

  it('regression v3.3.1: restoring a standalone user session promotes it to visible main instead of hidden-main child', async () => {
    const h = makeUniverse()
    // Legacy broken state: standalone session persisted as active child under a hidden main created by createMainAgent.
    await h.controller.enter('session-legacy-user', { role: 'child' })
    expect(h.controller.getMainSessionId()).toBe('main-session-1')
    expect(h.controller.isSpawnedChildSession('session-legacy-user')).toBe(false)
    expect(h.controller.routePreStep('session-legacy-user', [userMsg('hello')]).action).toBe('route')

    h.controller.startRestoreFromPreset('session-legacy-user')

    await vi.waitFor(() => {
      expect(h.controller.getMainSessionId()).toBe('session-legacy-user')
      expect(h.controller.statusOf('session-legacy-user')).toBe('active')
    })
    expect(h.controller.isMainSession('session-legacy-user')).toBe(true)
    expect(h.controller.registry.getAdoption('session-legacy-user')?.role).toBe('main')
    expect(h.controller.registry.getAdoption('session-legacy-user')?.parentSessionId).toBeUndefined()
    // User input in the restored visible session is no longer swallowed by child forwarding.
    expect(h.controller.routePreStep('session-legacy-user', [userMsg('hello')])).toEqual({ action: 'next' })
    expect(h.audit.verifyChain().ok).toBe(true)
  })

  it('regression v3.3.1: restoring a spawned child (with parent lineage) stays a child under its main', async () => {
    const h = makeUniverse()
    await h.controller.enter('main-user', { role: 'main' })
    const child = await h.controller.enter('child-spawned', { role: 'child', parentSessionId: 'main-user' })
    expect(child.role).toBe('child')
    expect(h.controller.isSpawnedChildSession('child-spawned')).toBe(true)

    h.controller.startRestoreFromPreset('child-spawned')

    await vi.waitFor(() => {
      expect(h.controller.statusOf('child-spawned')).toBe('active')
    })
    await vi.waitFor(() => {
      expect(h.emitted.some(e => e.sessionId === 'child-spawned' && e.type === 'universe/status' && e.data['status'] === 'resuming')).toBe(true)
    })
    expect(h.controller.registry.getAdoption('child-spawned')?.role).toBe('child')
    expect(h.controller.registry.getAdoption('child-spawned')?.parentSessionId).toBe('main-user')
    expect(h.controller.getMainSessionId()).toBe('main-user')
    expect(h.controller.routePreStep('child-spawned', [userMsg('still user input')]).action).toBe('route')
  })

  it('Decision 6: main Agent cross-session ACL allows main, active universe sessions, and user-explicit refs only', async () => {
    const h = makeUniverse()
    await h.controller.enter('acl-child', { role: 'child' })

    expect(h.controller.canMainAgentRead('main-session-1')).toBe(true)
    expect(h.controller.canMainAgentRead('acl-child')).toBe(true)
    expect(h.controller.canMainAgentRead('stranger-session')).toBe(false)
    expect(h.controller.canMainAgentRead('stranger-session', ['stranger-session'])).toBe(true)

    await rejectsCode(h.controller.readSessionForMain('stranger-session'), 'AGENTOS_CROSS_SESSION_FORBIDDEN')
    expect(h.readSessionEvents).not.toHaveBeenCalled()

    const result = await h.controller.readSessionForMain('stranger-session', ['stranger-session'], 5)
    expect(result).toBeDefined()
    expect(h.readSessionEvents).toHaveBeenCalledTimes(1)
    expect(h.readSessionEvents.mock.calls[0]![0]).toBe('stranger-session')

    // Leaving the universe revokes implicit access to the former child session.
    h.controller.leave('acl-child', 'user', true)
    expect(h.controller.canMainAgentRead('acl-child')).toBe(false)
    await rejectsCode(h.controller.readSessionForMain('acl-child'), 'AGENTOS_CROSS_SESSION_FORBIDDEN')
  })

  it('promoteSandbox never trusts model args: requires host.requestUserConfirmation AND consumes single-use G2 token bound to action', async () => {
    const h = makeUniverse()
    await h.controller.enter('promote-caller', { role: 'child' })
    const caller = h.controller.registry.getMainSessionId()!

    const spawned = await h.controller.spawnSandbox({ taskId: 'promote-task-1', preference: 'process' })
    const sandboxId = String(spawned['sandboxId'])
    const handle = h.controller.getSandboxHandle(sandboxId)

    // Modify workspace file inside sandbox.
    writeFileSync(join(handle.workspaceDir, 'base.txt'), 'updated inside sandbox', 'utf8')
    const snap = await h.controller.snapshotSandbox(sandboxId, 'ready-for-promote')
    const snapshotRef = String(snap['snapshotRef'])

    // User rejects confirmation -> workspace untouched.
    h.requestUserConfirmation.mockResolvedValueOnce({ approved: false })
    await rejectsCode(h.controller.promoteSandbox({ sandboxId, snapshotRef, testPassed: true, testSummary: 'ok' }, caller), 'AGENTOS_SANDBOX_PROMOTE_UNVERIFIED')
    expect(readFileSync(join(h.workspaceDir, 'base.txt'), 'utf8')).toBe('base content')

    // Missing test evidence -> rejected before user confirmation.
    const confirmCallsBefore = h.requestUserConfirmation.mock.calls.length
    await rejectsCode(h.controller.promoteSandbox({ sandboxId, snapshotRef, testPassed: false, testSummary: '' }, caller), 'AGENTOS_SANDBOX_PROMOTE_UNVERIFIED')
    expect(h.requestUserConfirmation.mock.calls.length).toBe(confirmCallsBefore)

    // Direct token verification without issuance fails (closed loop).
    expect(h.controller.verifyPromoteG2Token('forged-promote-token')).toBe(false)

    // Approved user + testPassed -> promoted and workspace updated.
    const promoted = await h.controller.promoteSandbox({ sandboxId, snapshotRef, testPassed: true, testSummary: 'vitest green' }, caller)
    expect(promoted.promotedFiles).toBeTypeOf('number')
    expect(readFileSync(join(h.workspaceDir, 'base.txt'), 'utf8')).toBe('updated inside sandbox')
  })

  it('Decisions 7 & 9: 27 main-only tools, authority immutability, feature flag cumulative gating, emergency stop rules', async () => {
    const h = makeUniverse()
    await h.controller.enter('tools-child', { role: 'child' })
    const mainCaller = { callerSessionId: 'main-session-1', invocationId: 'inv-tool-1' }
    const specs = createMainAgentToolSpecs(h.controller)
    expect(specs.map(s => s.name)).toEqual([...MAIN_AGENT_TOOL_NAMES])
    expect(specs).toHaveLength(27)
    for (const forbidden of ['permission_set', 'token_limit_set', 'audit_disable', 'emergency_stop_clear', 'policy_update']) {
      expect(specs.some(s => s.name === forbidden)).toBe(false)
    }

    // Even an active universe child session cannot invoke main-only tools.
    await rejectsCode(specs.find(s => s.name === 'token_intelligence_status')!.execute({}, {
      callerSessionId: 'tools-child', invocationId: 'inv-child',
    }), 'AGENTOS_TOOL_SCOPE_FORBIDDEN')
    await rejectsCode(specs.find(s => s.name === 'token_intelligence_status')!.execute({}, {
      callerSessionId: 'unrelated-session', invocationId: 'inv-other',
    }), 'AGENTOS_TOOL_SCOPE_FORBIDDEN')

    // Authority immutability rejects every protected category.
    for (const kind of ['permission-preset', 'policy-gate', 'token-limit', 'audit', 'emergency-stop'] as const) {
      expect(catchSyncCode(() => { h.controller.assertAuthorityImmutable(kind) })).toBe('AGENTOS_AUTHORITY_FORBIDDEN')
    }

    // G2 flag off blocks G2 tools (sandbox_spawn) and cumulatively disables G3, while G0 status tool still runs.
    const h2 = makeUniverse({ flags: { master: true, G0: true, G1: true, G2: false, G3: true } })
    h2.controller.registry.setMainSessionId('main-session-1')
    expect(h2.controller.isStageEnabled('G0')).toBe(true)
    expect(h2.controller.isStageEnabled('G2')).toBe(false)
    expect(h2.controller.isStageEnabled('G3')).toBe(false)
    const h2Specs = createMainAgentToolSpecs(h2.controller)
    await rejectsCode(h2Specs.find(s => s.name === 'sandbox_spawn')!.execute({ taskId: 't' }, mainCaller), 'AGENTOS_FEATURE_DISABLED')
    const statusOut = await h2Specs.find(s => s.name === 'token_intelligence_status')!.execute({}, mainCaller)
    expect(statusOut['confirmed']).toBe(true)

    // master: false disables even G0 tools.
    const h3 = makeUniverse({ flags: { master: false, G0: true, G1: true, G2: true, G3: true } })
    h3.controller.registry.setMainSessionId('main-session-1')
    expect(h3.controller.isStageEnabled('G0')).toBe(false)
    await rejectsCode(createMainAgentToolSpecs(h3.controller).find(s => s.name === 'token_intelligence_status')!.execute({}, mainCaller), 'AGENTOS_FEATURE_DISABLED')

    // Emergency stop blocks G2 tools and can ONLY be cleared by user:/universe, never by the agent.
    h.controller.engageEmergencyStop('user:/universe')
    expect(h.controller.isEmergencyStop()).toBe(true)
    await rejectsCode(createMainAgentToolSpecs(h.controller).find(s => s.name === 'sandbox_spawn')!.execute({ taskId: 't' }, mainCaller), 'AGENTOS_EMERGENCY_STOP_ACTIVE')
    expect(catchSyncCode(() => { h.controller.clearEmergencyStop('main-agent') })).toBe('AGENTOS_AUTHORITY_FORBIDDEN')
    expect(catchSyncCode(() => { h.controller.clearEmergencyStop('agent:agentos.main') })).toBe('AGENTOS_AUTHORITY_FORBIDDEN')
    expect(h.controller.isEmergencyStop()).toBe(true)
    h.controller.clearEmergencyStop('user:/universe')
    expect(h.controller.isEmergencyStop()).toBe(false)
  })

  it('W2M fleet dispatch restricts to user-owned devices and configured workspace roots', async () => {
    const h = makeUniverse()
    await rejectsCode(h.controller.w2m.dispatch({ mode: 'split', deviceIds: ['dev-foreign'], prompt: 'task' }), 'AGENTOS_W2M_DEVICE_NOT_OWNED')
    await rejectsCode(h.controller.w2m.dispatch({ mode: 'split', deviceIds: ['ag_12345'], prompt: 'task' }), 'AGENTOS_W2M_DEVICE_NOT_OWNED')
    expect(h.w2mBridgeCall).not.toHaveBeenCalled()

    // Known session id is never accepted as a machine id.
    await h.controller.enter('w2m-known-session', { role: 'child' })
    await rejectsCode(h.controller.w2m.dispatch({ mode: 'split', deviceIds: ['w2m-known-session'], prompt: 'task' }), 'AGENTOS_W2M_DEVICE_NOT_OWNED')

    // Path outside allowedRootPaths is rejected.
    await rejectsCode(h.controller.w2m.dispatch({ mode: 'split', deviceIds: ['dev-1'], prompt: 'task', cwd: tmpdir() }), 'AGENTOS_W2M_PATH_FORBIDDEN')
    expect(h.w2mBridgeCall).not.toHaveBeenCalled()
  })

  it('audit chain stays valid across all universe operations and opens cleanly on disk', async () => {
    const h = makeUniverse()
    await h.controller.enter('audit-child', { role: 'child' })
    h.controller.engageEmergencyStop('user:/universe')
    h.controller.clearEmergencyStop('user:/universe')
    h.controller.leave('audit-child', 'done', true)
    const check = h.audit.verifyChain()
    expect(check).toMatchObject({ ok: true })
    expect(existsSync(join(h.root, 'audit', 'audit.jsonl'))).toBe(true)

    // Reopening AuditLedger from the JSONL file on disk verifies full chain integrity.
    const reopened = new AuditLedger({ directory: join(h.root, 'audit') })
    expect(reopened.verifyChain().ok).toBe(true)
    expect(reopened.list({ limit: 1 })).toHaveLength(1)
  })
})
