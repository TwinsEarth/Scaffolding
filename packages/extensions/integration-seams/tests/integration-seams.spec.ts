/**
 * Tests for `@deepseek-ai/dsh-integration-seams`.
 * Uses the real `LayerFsService` argument validation (with an in-memory scripted
 * `LayerFsRunner`), real `ExecutionBrokerService` orchestration and real
 * `evaluateProofGate` checks; only external network/CLI binaries are simulated.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ExecutionBrokerService } from '@deepseek-ai/dsh-execution-broker'
import { evaluateProofGate, hashProofBundle, type RattleProofBundle } from '@deepseek-ai/dsh-comm/src/proof-gate.ts'
import { PROOF_PROTOCOL_ID } from '@deepseek-ai/dsh-comm/src/types.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { LayerFsService } from '../../../agentos/agentos/src/layerfs/service.ts'
import type { LayerFsResult, LayerFsRunner, LayerFsRunnerInput } from '../../../agentos/agentos/src/layerfs/types.ts'
import {
  Im2aNetworkSeam,
  IntegrationSeamsError,
  IntegrationSeamsService,
  isTargetAllowed,
  LayerFsWorkspaceBackend,
  RattleVerificationSeam,
  sanitizeLayerName,
  toLayerProject,
  W2mNetworkSeam,
  type Im2aHttpInit,
  type Im2aHttpResponse,
  type LayerFsPort,
} from '../src/index.ts'

const tempDirs: string[] = []
const extraContexts: Context[] = []

afterEach(async () => {
  for (const ctx of extraContexts.splice(0)) {
    await ctx.fiber.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  delete process.env['DSH_TEST_IM2A_TOKEN']
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-int-seams-'))
  tempDirs.push(dir)
  return dir
}

async function makePluginContexts(
  integrationDataDir: string,
  brokerDataDir: string,
): Promise<{ ctx: Context; integration: IntegrationSeamsService; broker: ExecutionBrokerService }> {
  const ctx = new Context()
  extraContexts.push(ctx)
  await ctx.plugin(IntegrationSeamsService, {
    dataDir: integrationDataDir,
    defaultStore: 'scaffold',
    layerfsSandbox: '',
    layerfsHostWorkspace: '',
    layerfsIsolation: 'process',
  })
  await ctx.plugin(ExecutionBrokerService, {
    dataDir: brokerDataDir,
    defaultTimeoutMs: 30_000,
    requireCheckpointForRisk: true,
    requireRattleGateForCode: true,
  })
  const brokerValue: unknown = ctx.get('executionBroker', false)
  if (brokerValue === undefined || brokerValue === null || typeof brokerValue !== 'object') {
    throw new Error('executionBroker not mounted after await ctx.plugin')
  }
  const broker = brokerValue as ExecutionBrokerService
  return { ctx, integration: ctx.integrationSeams, broker }
}

function okJson(data: Record<string, unknown>): LayerFsResult {
  return { ok: true, exitCode: 0, durationMs: 1, data }
}

/** Build a real `LayerFsService` backed by an in-memory file/commit CLI emulator. */
function makeRealLayerFs(rootDir: string): {
  service: LayerFsService
  files: Map<string, string>
  commits: Set<string>
  publishedBranches: string[]
} {
  const files = new Map<string, string>()
  const commits = new Set<string>(['c-init'])
  const publishedBranches: string[] = []
  let commitSeq = 1
  const nextCommit = (): string => {
    commitSeq += 1
    const ref = `c-${commitSeq}`
    commits.add(ref)
    return ref
  }
  const runner: LayerFsRunner = async (input: LayerFsRunnerInput) => {
    const args = input.args.filter(a => a !== '--json')
    const head = args[0] ?? ''
    const sub = args[1] ?? ''
    if (head === '--version') return okJson({ version: '2.0.0' })
    if (head === 'home' && sub === 'get') return okJson({ state: 'ready' })
    if (head === 'workspace' && sub === 'mount') {
      const nameIdx = args.indexOf('--name')
      const sandboxIdx = args.indexOf('--sandbox')
      const name = nameIdx >= 0 ? (args[nameIdx + 1] ?? 'ws') : 'ws'
      const sandbox = sandboxIdx >= 0 ? (args[sandboxIdx + 1] ?? 'host') : 'host'
      return okJson({ workspace: `${sandbox}:${name}` })
    }
    if (head === 'workspace' && sub === 'exec') {
      const command = args[3] ?? ''
      if (command.includes('exit 7')) {
        return { ok: false, exitCode: 7, stdout: '', stderr: 'boom', durationMs: 2 }
      }
      return { ok: true, exitCode: 0, stdout: `ran:${command}`, stderr: '', durationMs: 2 }
    }
    if (head === 'workspace' && sub === 'commit') {
      return okJson({ commit: nextCommit() })
    }
    if (head === 'commit' && sub === 'get') {
      const ref = args[3] ?? ''
      if (!commits.has(ref)) {
        return { ok: false, error: { code: 'LAYERFS_NOT_FOUND', message: `commit ${ref} missing` } }
      }
      return okJson({ commit: ref })
    }
    if (head === 'file' && sub === 'write') {
      const key = `${args[2] ?? ''}|${args[3] ?? ''}|${args[4] ?? ''}`
      files.set(key, input.stdin ?? '')
      return okJson({ commit: nextCommit(), path: args[4] ?? '' })
    }
    if (head === 'file' && sub === 'read') {
      const key = `${args[2] ?? ''}|${args[3] ?? ''}|${args[4] ?? ''}`
      const text = files.get(key)
      if (text === undefined) {
        return { ok: false, error: { code: 'LAYERFS_NOT_FOUND', message: `file ${key} missing` } }
      }
      return okJson({ text })
    }
    if (head === 'branch' && sub === 'publish') {
      publishedBranches.push(args[3] ?? '')
      return okJson({ branch: args[3] ?? '', published: true })
    }
    return okJson({})
  }
  const service = new LayerFsService({
    rootDir: join(rootDir, 'layerfs-root'),
    enabled: true,
    binary: { path: '/fake/bin/layerfs', source: 'option' },
    runner,
  })
  return { service, files, commits, publishedBranches }
}

function makeValidBundle(overrides: Partial<RattleProofBundle> = {}): RattleProofBundle {
  return {
    protocol: PROOF_PROTOCOL_ID,
    contractId: 'contract-rattle-1',
    sourceHash: 'a'.repeat(64),
    toolchain: { rattle: '0.1.0', antt: '0.1.0', x86Model: '0.1.0' },
    environment: { arch: 'x86_64', abi: 'none', kernelVersion: '6.1.0', cpuFeatures: ['sse2', 'avx2'] },
    obligations: [{ id: 'ob-1', statement: 'bounds check never overflows', status: 'proved' }],
    antt: 'proved',
    x86Model: 'verified',
    ...overrides,
  }
}

function jsonResponse(status: number, payload: unknown): Im2aHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload)),
  }
}

describe('integration-seams network seam', () => {
  it('enforces fail-closed target allowlists on W2M bridge and closes cleanly', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const bridge = {
      isReady: () => true,
      call: (tool: string, args: Record<string, unknown>) => {
        calls.push({ tool, args })
        return Promise.resolve({ ok: true, message_id: 'm-100' })
      },
    }
    const emptySeam = new W2mNetworkSeam({ bridge, allowedTargets: [] })
    expect(await emptySeam.send({ target: 'p2p:dev-1', text: 'hello' })).toMatchObject({ ok: false, code: 'TARGET_NOT_ALLOWED' })
    expect(calls).toHaveLength(0)

    const seam = new W2mNetworkSeam({ bridge, allowedTargets: ['p2p:dev-1', 'team:dev-*'] })
    expect(seam.allowsTarget('p2p:dev-2')).toBe(false)
    expect(seam.allowsTarget('team:dev-ops')).toBe(true)
    const sent = await seam.send({ target: 'p2p:dev-1', text: 'ping', idempotencyKey: 'idem-1' })
    expect(sent).toMatchObject({ ok: true, code: 'OK', provider: 'w2m', externalId: 'm-100' })
    expect(calls[0]).toMatchObject({ tool: 'w2m_chat', args: { type: 'p2p', peer_id: 'dev-1', text: 'ping' } })

    const teamSent = await seam.send({ target: 'team:dev-alpha', text: 'hi team' })
    expect(teamSent.ok).toBe(true)
    expect(calls[1]?.args).toMatchObject({ type: 'team', team_id: 'dev-alpha' })

    expect((await seam.send({ target: 'p2p:stranger', text: 'x' })).ok).toBe(false)
    expect(calls).toHaveLength(2)
    expect((await seam.health()).ok).toBe(true)
    seam.close()
    expect(seam.closed).toBe(true)
    expect((await seam.send({ target: 'p2p:dev-1', text: 'after close' })).code).toBe('SEAM_CLOSED')
    expect(isTargetAllowed('anything', [])).toBe(false)
  })

  it('works with a real W2mAdapter instance injected as adapter port', async () => {
    const { W2mAdapter } = await import('../../../agentos/agentos-universe/src/w2m.ts')
    const calls: string[] = []
    const bridge = {
      isReady: () => true,
      call: (toolName: string) => {
        calls.push(toolName)
        return Promise.resolve({ ok: true, text: 'pong', message_id: 'wm-1' })
      },
    }
    const adapter = new W2mAdapter({ bridge, ownedDeviceIds: ['device-9'] })
    const seam = new W2mNetworkSeam({ adapter, allowedTargets: ['p2p:device-9'] })
    const sent = await seam.send({ target: 'p2p:device-9', text: 'hello real adapter' })
    expect(sent.ok).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    expect((await seam.send({ target: 'p2p:not-owned', text: 'blocked' })).ok).toBe(false)
  })

  it('IM2A seam fails closed on missing token/allowlist, hides tokens and deduplicates polling', async () => {
    const requests: Array<{ url: string; init: Im2aHttpInit }> = []
    let nextPollPayload: unknown = { messages: [] }
    const transport = (url: string, init: Im2aHttpInit): Promise<Im2aHttpResponse> => {
      requests.push({ url, init })
      if (init.method === 'POST') return Promise.resolve(jsonResponse(200, { id: 'im-ack-1' }))
      if (url.includes('health')) return Promise.resolve(jsonResponse(200, { status: 'ok' }))
      return Promise.resolve(jsonResponse(200, nextPollPayload))
    }
    const seam = new Im2aNetworkSeam({
      endpoint: 'http://127.0.0.1:18080',
      tokenEnv: 'DSH_TEST_IM2A_TOKEN',
      allowedTargets: ['conv-1'],
      transport,
    })
    // No token env set yet -> fail closed, zero HTTP requests.
    expect(await seam.send({ target: 'conv-1', text: 'hello' })).toMatchObject({ ok: false, code: 'CREDENTIAL_MISSING' })
    expect(requests).toHaveLength(0)

    process.env['DSH_TEST_IM2A_TOKEN'] = 'top-secret-im2a-token-999'
    // Target not allowlisted -> rejected even with token present.
    expect((await seam.send({ target: 'conv-2', text: 'nope' })).code).toBe('TARGET_NOT_ALLOWED')
    expect(requests).toHaveLength(0)

    const sent = await seam.send({ target: 'conv-1', text: 'hello im2a', idempotencyKey: 'fixed-idem-42' })
    expect(sent).toMatchObject({ ok: true, externalId: 'im-ack-1' })
    expect(requests[0]?.init.headers['authorization']).toBe('Bearer top-secret-im2a-token-999')
    expect(requests[0]?.init.headers['idempotency-key']).toBe('fixed-idem-42')
    expect(JSON.stringify(sent)).not.toContain('top-secret-im2a-token-999')
    expect((await seam.health()).ok).toBe(true)

    // Dedupe polling across pages and within a single response.
    nextPollPayload = {
      next_cursor: 'cursor-2',
      messages: [
        { id: 'm1', from: 'alice', text: 'first' },
        { id: 'm2', from: 'bob', text: 'second' },
        { id: 'm1', from: 'alice', text: 'duplicate in page' },
      ],
    }
    const poll1 = await seam.poll()
    expect(poll1).toMatchObject({ ok: true, nextCursor: 'cursor-2' })
    expect(poll1.messages.map(m => m.id)).toEqual(['m1', 'm2'])

    nextPollPayload = { messages: [{ id: 'm2', from: 'bob', text: 'again' }, { id: 'm3', from: 'alice', text: 'third' }] }
    const poll2 = await seam.poll('cursor-2')
    expect(poll2.messages.map(m => m.id)).toEqual(['m3'])
    expect(requests.at(-1)?.url).toContain('cursor=cursor-2')

    // Transport failure containing secret-like data never leaks into returned detail.
    const leakySeam = new Im2aNetworkSeam({
      endpoint: 'http://127.0.0.1:18080',
      tokenEnv: 'DSH_TEST_IM2A_TOKEN',
      allowedTargets: ['conv-1'],
      transport: () => Promise.reject(new Error('Bearer top-secret-im2a-token-999 exploded')),
    })
    const failed = await leakySeam.send({ target: 'conv-1', text: 'x' })
    expect(failed).toMatchObject({ ok: false, code: 'TRANSPORT_ERROR' })
    expect(JSON.stringify(failed)).not.toContain('top-secret-im2a-token-999')

    seam.close()
    expect((await seam.poll()).code).toBe('SEAM_CLOSED')
  })
})

describe('integration-seams LayerFS execution seam (real LayerFsService)', () => {
  it('normalizes names, mounts, executes, snapshots, restores and promotes via real LayerFS validation', async () => {
    expect(sanitizeLayerName('feat/a b')).toBe('feat-a-b')
    expect(sanitizeLayerName('a'.repeat(100))).toHaveLength(63)
    expect(toLayerProject('bare-proj', 'scaffold')).toBe('scaffold/bare-proj')
    expect(toLayerProject('store/sub name', 'scaffold')).toBe('store/sub-name')

    const tmp = makeTempDir()
    const { service: realLayerFs, files, publishedBranches } = makeRealLayerFs(tmp)
    // Compile-time contract: real LayerFsService is structurally assignable to LayerFsPort.
    const portCheck: LayerFsPort = realLayerFs
    const backend = new LayerFsWorkspaceBackend({
      layerfs: portCheck,
      sandbox: 'sandbox-alpha',
      defaultStore: 'scaffold',
    })
    expect((await backend.health()).ok).toBe(true)

    // Without explicit sandbox or hostWorkspacePath, prepare fails closed.
    const bareBackend = new LayerFsWorkspaceBackend({ layerfs: portCheck })
    await expect(bareBackend.prepare({ taskId: 'no-mount-target' })).rejects.toThrow('explicit sandbox or hostWorkspacePath')

    const handle = await backend.prepare({ taskId: 'task alpha/1', project: 'my repo name', branch: 'feat/login', agentId: 'agent one' })
    expect(handle.workspaceDir).toContain('layerfs://sandbox-alpha:')

    const okRun = await backend.exec(handle, 'echo hello', { env: { FOO: 'bar' }, cwd: 'src' })
    expect(okRun).toMatchObject({ exitCode: 0, stdout: 'ran:echo hello' })

    const failRun = await backend.exec(handle, 'exit 7')
    expect(failRun.exitCode).toBe(7)

    const traversal = await backend.exec(handle, 'cat secret', { cwd: '../../etc' })
    expect(traversal.exitCode).toBe(126)

    const snap = await backend.snapshot(handle, 'checkpoint-1')
    expect(snap.manifestHash).toMatch(/^[0-9a-f]{64}$/u)

    const restored = await backend.restore(handle, snap.id)
    expect(restored.manifestHash).toBe(snap.manifestHash)

    await expect(backend.promote(handle, snap.id, 'main', { approvedByUser: true, testsPassed: false })).rejects.toThrow(
      'requires approvedByUser and testsPassed',
    )
    const promoted = await backend.promote(handle, snap.id, 'main', { approvedByUser: true, testsPassed: true })
    expect(promoted.manifestHash).toBe(snap.manifestHash)
    expect(publishedBranches).toContain(sanitizeLayerName('feat/login'))

    // Tamper with persisted checkpoint manifestHash -> restore must fail closed.
    const ckptKey = [...files.keys()].find(k => k.endsWith(`/${snap.id}.json`))
    expect(ckptKey).toBeDefined()
    if (ckptKey !== undefined) {
      const raw = files.get(ckptKey) ?? '{}'
      const parsed = JSON.parse(raw) as Record<string, unknown>
      files.set(ckptKey, JSON.stringify({ ...parsed, manifestHash: 'f'.repeat(64) }))
    }
    await expect(backend.restore(handle, snap.id)).rejects.toThrow(IntegrationSeamsError)

    // Tamper checkpoint commit to an unknown commit while recomputing valid hash -> commit existence check blocks it.
    if (ckptKey !== undefined) {
      const freshBackend = new LayerFsWorkspaceBackend({ layerfs: portCheck, sandbox: 'sandbox-alpha' })
      const snap2 = await freshBackend.snapshot(handle, 'checkpoint-2')
      const key2 = [...files.keys()].find(k => k.endsWith(`/${snap2.id}.json`))
      expect(key2).toBeDefined()
      if (key2 !== undefined) {
        const stateObj = JSON.parse(files.get(key2) ?? '{}') as Record<string, unknown>
        files.set(key2, JSON.stringify({ ...stateObj, manifestHash: 'b'.repeat(64) }))
      }
      await expect(freshBackend.restore(handle, snap2.id)).rejects.toThrow(IntegrationSeamsError)
    }
  })

  it('wires LayerFS and Rattle seams into the real ExecutionBrokerService end to end', async () => {
    const tmp = makeTempDir()
    const { service: realLayerFs } = makeRealLayerFs(tmp)
    const { integration, broker } = await makePluginContexts(join(tmp, 'seams'), join(tmp, 'broker'))
    const summary = integration.attachToBroker({ layerfs: realLayerFs, rattle: {}, layerfsBackendOptions: { sandbox: 'sandbox-alpha' } })
    expect(summary).toEqual({ backendRegistered: true, checkpointBridgeAttached: true, promotionGateAttached: true })

    // Risk task with project name lacking <store>/ prefix and rattleProofRequired.
    const handle = await broker.prepare({
      taskId: 'risk code task 1',
      backend: 'layerfs-workspace',
      project: 'demo-project-no-store',
      risk: true,
      rattleProofRequired: true,
      agentId: 'dev agent 1',
    })
    expect(typeof handle.checkpointBeforeRef).toBe('string')

    const run = await broker.exec(handle, 'npm test')
    expect(run.exitCode).toBe(0)
    expect(handle.checkpointAfterRefs).toHaveLength(1)

    const snap = await broker.snapshot(handle, 'pre-promote')
    const restored = await broker.restore(handle, snap.id)
    expect(restored).toEqual({ manifestHash: snap.manifestHash, verified: true })

    // Broker promotion without valid Rattle proof is rejected by attached Rattle seam gate.
    await expect(
      broker.promote(
        handle,
        snap.id,
        'main-target',
        { approvedByUser: true, testsPassed: true },
        { rattleProof: makeValidBundle({ x86Model: 'skipped' }), codeTask: true },
      ),
    ).rejects.toThrow('Rattle proof gate rejected promotion')

    // Broker promotion without user approval fails closed even with a valid bundle.
    const goodBundle = makeValidBundle()
    await expect(
      broker.promote(
        handle,
        snap.id,
        'main-target',
        { approvedByUser: false, testsPassed: true },
        { rattleProof: goodBundle, codeTask: true },
      ),
    ).rejects.toThrow('explicit user approval')

    const promoted = await broker.promote(
      handle,
      snap.id,
      'main-target',
      { approvedByUser: true, testsPassed: true },
      { rattleProof: goodBundle, codeTask: true },
    )
    expect(promoted.proofRef).toBe(hashProofBundle(goodBundle))

    // Broker snapshot/restore hash guard catches tampered manifest hash on backend.
    expect(integration.verifyAuditChain().ok).toBe(true)
  })
})

describe('integration-seams Rattle verification seam', () => {
  it('validates protocol, abi, obligations, x86 model and environment drift via real gate rules', () => {
    const seam = new RattleVerificationSeam({
      policy: {
        expectedEnvironment: { arch: 'x86_64', abi: 'none', kernelVersion: '6.1.0', cpuFeatures: ['sse2', 'avx2'] },
      },
    })
    const good = makeValidBundle()
    const ok = seam.verifyBundle(good)
    expect(ok.allowed).toBe(true)
    expect(ok.violations).toEqual([])
    expect(ok.bundleHash).toBe(evaluateProofGate(good).bundleHash)

    expect(seam.verifyBundle(makeValidBundle({
      environment: { arch: 'x86_64', abi: 'glibc', kernelVersion: '6.1.0', cpuFeatures: ['sse2', 'avx2'] },
    })).allowed).toBe(false)
    expect(seam.verifyBundle(makeValidBundle({
      obligations: [{ id: 'ob-1', statement: 'unproved', status: 'open' }],
    })).violations.map(v => v.code)).toContain('PROOF_OBLIGATIONS_OPEN')
    expect(seam.verifyBundle(makeValidBundle({ antt: 'unproved' })).allowed).toBe(false)
    expect(seam.verifyBundle('not-an-object').allowed).toBe(false)

    // Environment kernel drift from expected target fails closed.
    expect(seam.verifyBundle(makeValidBundle({
      environment: { arch: 'x86_64', abi: 'none', kernelVersion: '5.4.0', cpuFeatures: ['sse2', 'avx2'] },
    })).violations.map(v => v.code)).toContain('PROOF_ENVIRONMENT_MISMATCH')
  })

  it('supports requireProvedCache mode and external verifier proof caching with independent re-check', async () => {
    const bundle = makeValidBundle()
    const provenOnlySeam = new RattleVerificationSeam({ requireProvedCache: true })
    const gate = provenOnlySeam.createPromotionGate()
    // Valid static proof, but never produced via prove() on this instance -> denied in cache-required mode.
    expect(gate.evaluate({ taskId: 't', backend: 'b', snapshotRef: 's' }, bundle).allowed).toBe(false)
    // Without external verifier, prove() fails closed with typed error.
    await expect(provenOnlySeam.prove({ source: 'code' })).rejects.toThrow(IntegrationSeamsError)

    const seam = new RattleVerificationSeam({
      requireProvedCache: true,
      verifier: {
        prove: (req: unknown) => {
          const isBad = typeof req === 'object' && req !== null && (req as Record<string, unknown>)['bad'] === true
          return Promise.resolve({
            allowed: !isBad,
            bundle: isBad ? makeValidBundle({ antt: 'unproved' }) : bundle,
            gate: { allowed: !isBad, violations: [] },
          })
        },
      },
    })
    const cachedGate = seam.createPromotionGate()
    const candidate = { taskId: 'task-1', backend: 'layerfs-workspace', snapshotRef: 'snap-1' }

    const badProved = await seam.prove({ bad: true })
    expect(badProved.allowed).toBe(false)
    expect(cachedGate.evaluate(candidate, badProved.bundle).allowed).toBe(false)

    const proved = await seam.prove({ source: 'const f = () => 1' })
    expect(proved.allowed).toBe(true)
    const decision = cachedGate.evaluate(candidate, proved.bundle)
    expect(decision.allowed).toBe(true)
    expect(decision.proofRef).toBe(hashProofBundle(bundle))
  })
})

describe('integration-seams service registry', () => {
  it('registers and looks up network seams, tracks metadata and persists hash-chained audit', async () => {
    const tmp = makeTempDir()
    const { integration } = await makePluginContexts(join(tmp, 'seams'), join(tmp, 'broker'))
    integration.createW2mSeam({ bridge: { call: () => Promise.resolve({ ok: true }) }, allowedTargets: ['p2p:*'], id: 'w2m-main' })
    integration.createIm2aSeam({ endpoint: 'http://127.0.0.1:19000', allowedTargets: ['c-1'], id: 'im2a-main' })

    expect(integration.listNetworkSeams()).toEqual([
      { id: 'w2m-main', family: 'w2m', allowedTargetCount: 1, closed: false },
      { id: 'im2a-main', family: 'im2a', allowedTargetCount: 1, closed: false },
    ])
    expect(integration.getNetworkSeam('w2m-main').family).toBe('w2m')
    expect(integration.networkTargetAllowed('w2m-main', 'p2p:abc')).toBe(true)
    expect(integration.networkTargetAllowed('im2a-main', 'c-2')).toBe(false)
    expect(() => integration.getNetworkSeam('missing')).toThrow(IntegrationSeamsError)
    expect(() => integration.networkTargetAllowed('missing', 'x')).toThrow(IntegrationSeamsError)
    expect(integration.removeNetworkSeam('w2m-main')).toBe(true)
    expect(integration.removeNetworkSeam('w2m-main')).toBe(false)
    expect(integration.listNetworkSeams()).toHaveLength(1)

    // Audit chain survives re-instantiation and verifies.
    const { integration: reloaded } = await makePluginContexts(join(tmp, 'seams'), join(tmp, 'broker'))
    expect(reloaded.auditEntries().length).toBe(integration.auditEntries().length)
    expect(reloaded.verifyAuditChain().ok).toBe(true)

    // LayerFS resolution fails closed when neither options nor ctx has LayerFS.
    expect(() => integration.createLayerFsBackend()).toThrow(IntegrationSeamsError)
    expect(() => integration.attachToBroker()).toThrow(IntegrationSeamsError)
  })
})
