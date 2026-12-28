import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  COMM_ERROR_CODES,
  CommError,
  RattleVerifier,
  type CommPeerRef,
  type RattleProofBundle,
  type RattleConfig,
} from '../src/library.ts'
import { CommService } from '../src/index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCAFFOLD_ROOT = resolve(HERE, '../../../../..')
const now = new Date()
const pad = (value: number): string => String(value).padStart(2, '0')
const STAMP = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
const CLOCK = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const TEST_ROOT = join(SCAFFOLD_ROOT, 'tmp', STAMP, CLOCK, `comm-rattle-${process.pid}`)
const SCRIPT = join(HERE, 'fixtures', 'fake-rattle-tool.cjs')

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true })
})

const ENV = {
  arch: 'x86_64',
  abi: 'none',
  kernelVersion: '6.7.0-anolisa-test',
  cpuFeatures: ['avx2', 'sse4_2'],
} as const

function caseDir(name: string): string {
  const dir = join(TEST_ROOT, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function fakeConfig(dir: string, overrides: Partial<RattleConfig> = {}): RattleConfig {
  return {
    rattle: { bin: process.execPath, prefixArgs: [SCRIPT, 'rattle'], version: 'rattle-fake@1' },
    antt: { bin: process.execPath, prefixArgs: [SCRIPT, 'antt'], version: 'antt-fake@1' },
    x86Model: { bin: process.execPath, prefixArgs: [SCRIPT, 'x86'], version: 'x86-fake@1' },
    environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
    cacheDir: join(dir, 'cache'),
    env: { FAKE_RATTLE_LOG: join(dir, 'invocations.log') },
    ...overrides,
  }
}

function readLog(dir: string): Array<{ tool: string; args: string[] }> {
  const file = join(dir, 'invocations.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { tool: string; args: string[] })
}

async function expectRejectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CommError)
    expect((error as CommError).code).toBe(code)
    return
  }
  throw new Error(`expected rejection ${code}`)
}

async function disposePlugin(plugin: unknown): Promise<void> {
  const fiber = await (plugin as Promise<{ dispose(): Promise<void> | void }>)
  await fiber.dispose()
}

describe('RattleVerifier real subprocess provider', () => {
  it('fails closed when the toolchain binary is missing', async () => {
    const dir = caseDir('missing-bin')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const verifier = new RattleVerifier({
      rattle: { bin: 'definitely-missing-rattle-binary-xyz' },
      environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
    })
    await expectRejectCode(verifier.compile({ contractId: 'c-missing', sourcePath: source }), COMM_ERROR_CODES.RATTLE_TOOLCHAIN_UNAVAILABLE)
  })

  it('requires an explicit x86-64 Linux environment for proof bundles', async () => {
    const dir = caseDir('no-env')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const noEnvConfig = fakeConfig(dir)
    delete noEnvConfig.environment
    const verifier = new RattleVerifier(noEnvConfig)
    await expectRejectCode(verifier.prove({ contractId: 'c-env', sourcePath: source }), COMM_ERROR_CODES.RATTLE_ENVIRONMENT_UNCONFIGURED)
  })

  it('rejects glibc environments at configuration time and out-of-root paths at runtime', async () => {
    const dir = caseDir('roots')
    const root = join(dir, 'allowed')
    mkdirSync(root, { recursive: true })
    const source = join(root, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    expect(() => new RattleVerifier({
      rattle: { bin: process.execPath, prefixArgs: [SCRIPT, 'rattle'], version: 'rattle-fake@1' },
      environment: { arch: 'x86_64', abi: 'glibc', kernelVersion: '6.7.0', cpuFeatures: ['avx2'] },
    })).toThrow(CommError)
    const verifier = new RattleVerifier(fakeConfig(dir, { allowedRoots: [root] }))
    await expectRejectCode(
      verifier.compile({ contractId: 'c-out', sourcePath: join(root, '..', 'outside.rt') }),
      COMM_ERROR_CODES.RATTLE_PATH_DENIED,
    )
    const result = await verifier.compile({ contractId: 'c-in', sourcePath: source })
    expect(result.status).toBe('proved')
  })

  it('runs real compile, AnTT and x86-model subprocesses and produces an allowed bundle', async () => {
    const dir = caseDir('proved')
    const source = join(dir, 'main.rt')
    const antt = join(dir, 'main.antt')
    const binary = join(dir, 'main.bin')
    writeFileSync(source, 'pub fn ok() {}\n')
    writeFileSync(antt, 'theorem ok: true\n')
    writeFileSync(binary, 'fake-binary\n')
    const verifier = new RattleVerifier(fakeConfig(dir))
    const result = await verifier.prove({
      contractId: 'c-proved',
      sourcePath: source,
      anttTargetPath: antt,
      binaryPath: binary,
      obligations: [{ id: 'ob-1', statement: 'ok returns normally' }],
    })
    expect(result.allowed).toBe(true)
    expect(result.gate.violations).toEqual([])
    expect(result.bundle.antt).toBe('proved')
    expect(result.bundle.x86Model).toBe('verified')
    expect(result.bundle.obligations).toEqual([{ id: 'ob-1', statement: 'ok returns normally', status: 'proved' }])
    expect(result.bundle.toolchain).toEqual({ rattle: 'rattle-fake@1', antt: 'antt-fake@1', x86Model: 'x86-fake@1' })
    expect(result.stages?.compile.status).toBe('proved')
    expect(result.stages?.antt?.status).toBe('proved')
    expect(result.stages?.x86Model?.status).toBe('verified')
    expect(result.bundle.environment).toEqual({ arch: 'x86_64', abi: 'none', kernelVersion: ENV.kernelVersion, cpuFeatures: ['avx2', 'sse4_2'] })
    expect(result.outputs.compile).toContain('fake-rattle: proved')
    expect(result.outputs.antt).toContain('fake-antt: proved')
    expect(result.outputs.x86Model).toContain('fake-x86: verified')
    const log = readLog(dir)
    expect(log.map(item => item.tool)).toEqual(['rattle', 'antt', 'x86'])
    expect(log[1]?.args).toEqual(['check', antt])
    expect(log[2]?.args).toEqual([binary])
  })

  it('records unproved builds as open obligations that cannot pass the gate', async () => {
    const dir = caseDir('unproved')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn dev() {}\n')
    const verifier = new RattleVerifier(fakeConfig(dir))
    const result = await verifier.compile({ contractId: 'c-dev', sourcePath: source, mode: 'unproved' })
    expect(result.ok).toBe(true)
    expect(result.status).toBe('unproved')
    expect(result.obligations.every(item => item.status === 'open')).toBe(true)
    expect(result.output).toContain('unproved build ok')
    await expectRejectCode(
      verifier.prove({ contractId: 'c-dev', sourcePath: source, mode: 'unproved' }),
      COMM_ERROR_CODES.RATTLE_PROOF_FAILED,
    )
  })

  it('reports compile, AnTT and x86-model failures honestly', async () => {
    const dir = caseDir('failures')
    const badCompile = join(dir, 'bad-compile.rt')
    writeFileSync(badCompile, 'FAIL_COMPILE\n')
    const goodSource = join(dir, 'good.rt')
    writeFileSync(goodSource, 'pub fn ok() {}\n')
    const goodAntt = join(dir, 'good.antt')
    writeFileSync(goodAntt, 'theorem ok: true\n')
    const badAntt = join(dir, 'bad.antt')
    writeFileSync(badAntt, 'FAIL_ANTT\n')
    const badBinary = join(dir, 'bad.bin')
    writeFileSync(badBinary, 'FAIL_X86\n')
    const verifier = new RattleVerifier(fakeConfig(dir))

    const compile = await verifier.compile({ contractId: 'c-bad', sourcePath: badCompile })
    expect(compile.ok).toBe(false)
    expect(compile.status).toBe('failed')
    expect(compile.obligations.every(item => item.status === 'failed')).toBe(true)

    const antt = await verifier.checkAntt({ targetPath: badAntt })
    expect(antt.ok).toBe(false)
    expect(antt.status).toBe('failed')

    const x86 = await verifier.checkX86Model({ binaryPath: badBinary })
    expect(x86.ok).toBe(false)
    expect(x86.status).toBe('failed')

    const failedAnttProof = await verifier.prove({
      contractId: 'c-antt-fail', sourcePath: goodSource, anttTargetPath: badAntt, binaryPath: badBinary,
    })
    expect(failedAnttProof.allowed).toBe(false)
    expect(failedAnttProof.bundle.antt).toBe('failed')
    expect(failedAnttProof.bundle.x86Model).toBe('failed')
    expect(failedAnttProof.gate.violations.map(item => item.code)).toContain('PROOF_ANTT_NOT_PROVED')
    expect(failedAnttProof.gate.violations.map(item => item.code)).toContain('PROOF_X86_MODEL_NOT_VERIFIED')

    const failedX86Proof = await verifier.prove({
      contractId: 'c-x86-fail', sourcePath: goodSource, anttTargetPath: goodAntt, binaryPath: badBinary,
    })
    expect(failedX86Proof.allowed).toBe(false)
    expect(failedX86Proof.gate.violations.map(item => item.code)).toEqual(['PROOF_X86_MODEL_NOT_VERIFIED'])

    const missingStages = await verifier.prove({ contractId: 'c-missing-stages', sourcePath: goodSource })
    expect(missingStages.allowed).toBe(false)
    expect(missingStages.gate.violations.map(item => item.code)).toEqual(
      expect.arrayContaining(['PROOF_OBLIGATIONS_OPEN', 'PROOF_ANTT_NOT_PROVED', 'PROOF_X86_MODEL_NOT_VERIFIED']),
    )
  })

  it('reuses the compile cache for identical source and misses after source changes', async () => {
    const dir = caseDir('cache')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn cached() {}\n')
    const verifier = new RattleVerifier(fakeConfig(dir))
    const first = await verifier.compile({ contractId: 'c-cache', sourcePath: source })
    expect(first.status).toBe('proved')
    expect(first.cacheHit).toBe(false)
    const second = await verifier.compile({ contractId: 'c-cache', sourcePath: source })
    expect(second.status).toBe('proved')
    expect(second.cacheHit).toBe(true)
    expect(readLog(dir).filter(item => item.tool === 'rattle')).toHaveLength(1)

    writeFileSync(source, 'pub fn changed() {}\n')
    const third = await verifier.compile({ contractId: 'c-cache', sourcePath: source })
    expect(third.cacheHit).toBe(false)
    expect(third.sourceHash).not.toBe(first.sourceHash)
    expect(readLog(dir).filter(item => item.tool === 'rattle')).toHaveLength(2)
  })

  it('aborts a running compiler and reports RATTLE_ABORTED', async () => {
    const dir = caseDir('abort')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const slow = join(dir, 'slow-tool.cjs')
    writeFileSync(slow, 'setTimeout(() => { console.log("done") }, 5000)\n')
    const verifier = new RattleVerifier({
      rattle: { bin: process.execPath, prefixArgs: [slow], version: 'slow@1' },
      environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
      timeoutMs: 10000,
    })
    const controller = new AbortController()
    const pending = verifier.compile({ contractId: 'c-abort', sourcePath: source, signal: controller.signal })
    setTimeout(() =>{  controller.abort() }, 100)
    await expectRejectCode(pending, COMM_ERROR_CODES.RATTLE_ABORTED)
  }, 15000)

  it('times out a hanging compiler and reports RATTLE_TIMEOUT', async () => {
    const dir = caseDir('timeout')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const slow = join(dir, 'slow-tool.cjs')
    writeFileSync(slow, 'setTimeout(() => { console.log("done") }, 5000)\n')
    const verifier = new RattleVerifier({
      rattle: { bin: process.execPath, prefixArgs: [slow], version: 'slow@1' },
      environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
      timeoutMs: 200,
    })
    await expectRejectCode(verifier.compile({ contractId: 'c-timeout', sourcePath: source }), COMM_ERROR_CODES.RATTLE_TIMEOUT)
  }, 15000)
})

type LooseCtx = {
  waterfall: (name: string, ...args: unknown[]) => Promise<unknown>
  serial: (name: string, ...args: unknown[]) => Promise<unknown>
  emit: (name: string, ...args: unknown[]) => void
}

function loose(ctx: Context): LooseCtx {
  const rawCtx: unknown = ctx
  return rawCtx as LooseCtx
}

interface FakeAgent {
  id: string
  steer: ReturnType<typeof vi.fn>
  followup?: ReturnType<typeof vi.fn>
}

function setupPlugin(dir: string, extra: Record<string, unknown> = {}) {
  const ctx = new Context()
  const rootAgent: FakeAgent = { id: 'root-session', steer: vi.fn() }
  const childAgent: FakeAgent = { id: 'child-session', steer: vi.fn() }
  const agents = new Map<string, FakeAgent>([[rootAgent.id, rootAgent], [childAgent.id, childAgent]])
  const subagentMessages: Array<{ targetId: string; content: unknown; options: unknown }> = []
  const rootByAgent = new Map<FakeAgent, FakeAgent>([[rootAgent, rootAgent], [childAgent, rootAgent]])
  const agentsService = { get: (id: string) => agents.get(id) }
  const subagentsService = {
    rootOf: (agent: FakeAgent) => rootByAgent.get(agent) ?? agent,
    sendMessage: vi.fn((_root: unknown, targetId: string, content: unknown, options: unknown) => {
      subagentMessages.push({ targetId, content, options })
      return Promise.resolve()
    }),
  }
  const tools = new Map<string, Record<string, unknown>>()
  const toolsService = {
    register: (definition: Record<string, unknown>) => {
      tools.set(String(definition.name), definition)
      return () => { tools.delete(String(definition.name)) }
    },
  }
  ctx.provide('tools', toolsService as never)
  ctx.provide('agents', agentsService as never)
  ctx.provide('subagents', subagentsService as never)
  const plugin = ctx.plugin(CommService, {
    rattle: fakeConfig(dir),
    ...extra,
  })
  return { ctx, plugin, rootAgent, childAgent, agents, subagentsService, subagentMessages, tools, toolsService }
}

describe('CommService Rattle hooks and tools', () => {
  it('registers tools and enforces allowed roots in tools/pre-execute', async () => {
    const dir = caseDir('hooks-roots')
    const allowed = join(dir, 'allowed')
    mkdirSync(allowed, { recursive: true })
    const source = join(allowed, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const { ctx, plugin, tools } = setupPlugin(dir, {
      rattle: fakeConfig(dir, { allowedRoots: [allowed] }),
    })
    await plugin
    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
    expect([...tools.keys()].sort()).toEqual([
      'antt_check', 'comm_peers', 'comm_send', 'rattle_compile', 'rattle_contract', 'rattle_prove', 'rattle_status', 'x86_model_check',
    ])
    await plugin
    const entries: typeof import('../../../core/tools/src/entries.ts') = await import('../../../core/tools/src/entries.ts')
    const jsonSchema: typeof import('../../../core/tools/src/json-schema.ts') = await import('../../../core/tools/src/json-schema.ts')
    for (const definition of tools.values()) {
      expect(() => { entries.assertToolDefinition(definition as never) }).not.toThrow()
      const parameters = (definition as { parameters?: unknown }).parameters
      expect(() => { jsonSchema.assertSupportedJsonSchema(parameters) }).not.toThrow()
      expect(() => { jsonSchema.assertObjectJsonSchema(parameters) }).not.toThrow()
    }

    const denied = await loose(ctx).waterfall(
      'tools/pre-execute',
      { name: 'rattle_compile', arguments: { contractId: 'c', sourcePath: join(allowed, '..', 'outside.rt') } },
      () => Promise.resolve({ kind: 'allow' }),
    ) as { kind: string; reason?: string }
    expect(denied.kind).toBe('deny')
    expect(denied.reason).toContain('RATTLE_PATH_DENIED')
    expect(ctx.comm.auditLog().some(entry => entry.record.type === 'comm.policy.deny')).toBe(true)

    const allowedDecision = await loose(ctx).waterfall(
      'tools/pre-execute',
      { name: 'rattle_compile', arguments: { contractId: 'c', sourcePath: source } },
      () => Promise.resolve({ kind: 'allow' }),
    ) as { kind: string }
    expect(allowedDecision.kind).toBe('allow')
    await disposePlugin(plugin)
  })

  it('post-execute blocks red proof gates, records failures, and clears them on green', async () => {
    const dir = caseDir('hooks-post')
    const source = join(dir, 'main.rt')
    writeFileSync(source, 'pub fn ok() {}\n')
    const { ctx, plugin } = setupPlugin(dir)
    await plugin
    const redExec = { name: 'rattle_prove', arguments: { contractId: 'c-red', sourcePath: source }, agent: { id: 'agent-1' } }
    const red = await loose(ctx).waterfall(
      'tools/post-execute',
      redExec,
      { isError: false, value: { allowed: false, gate: { violations: [{ code: 'PROOF_ANTT_NOT_PROVED', message: 'no' }] } } },
      () => Promise.resolve({ kind: 'accept' }),
    ) as { kind: string; feedback?: Array<{ text?: string }> }
    expect(red.kind).toBe('block')
    expect(red.feedback?.[0]?.text).toContain('Rattle proof gate RED')
    expect(ctx.comm.getProofFailures('agent-1')).toHaveLength(1)
    expect(ctx.comm.getProofFailures('agent-1')[0]?.violations).toEqual(['PROOF_ANTT_NOT_PROVED'])

    const green = await loose(ctx).waterfall(
      'tools/post-execute',
      redExec,
      { isError: false, value: { allowed: true, gate: { allowed: true, violations: [] } } },
      () => Promise.resolve({ kind: 'accept' }),
    ) as { kind: string }
    expect(green.kind).toBe('accept')
    expect(ctx.comm.getProofFailures('agent-1')).toHaveLength(0)

    const compileFail = await loose(ctx).waterfall(
      'tools/post-execute',
      { name: 'rattle_compile', arguments: { contractId: 'c-red' }, agent: { id: 'agent-1' } },
      { isError: false, value: { ok: false, status: 'failed' } },
      () => Promise.resolve({ kind: 'accept' }),
    ) as { kind: string }
    expect(compileFail.kind).toBe('block')
    expect(ctx.comm.getProofFailures('agent-1')[0]?.code).toBe('RATTLE_COMPILE_FAILED')

    const thrown = await loose(ctx).waterfall(
      'tools/post-execute',
      { name: 'rattle_prove', arguments: { contractId: 'c-red' }, agent: { id: 'agent-1' } },
      { isError: true, error: { message: 'RATTLE_TOOLCHAIN_UNAVAILABLE: missing rattle' } },
      () => Promise.resolve({ kind: 'accept' }),
    ) as { kind: string }
    expect(thrown.kind).toBe('accept')
    expect(ctx.comm.getProofFailures('agent-1').some(item => item.summary.includes('RATTLE_TOOLCHAIN_UNAVAILABLE'))).toBe(true)
    await disposePlugin(plugin)
  })

  it('injects registered contracts in agent/pre-step once per agent and inherits root contracts', async () => {
    const dir = caseDir('hooks-prestep')
    const { ctx, plugin } = setupPlugin(dir)
    await plugin
    ctx.comm.registerContract('root-session', {
      contractId: 'vec-at',
      statement: 'at(i) requires i < len and returns the element at i',
      obligations: [{ id: 'ob-bounds', statement: 'index < length' }],
    })
    const first = await loose(ctx).waterfall(
      'agent/pre-step',
      { agent: { id: 'child-session' }, messages: [] },
      () => Promise.resolve({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: Array<{ content: Array<{ text?: string }> }> }
    expect(first.kind).toBe('enter')
    expect(first.messages).toHaveLength(1)
    expect(first.messages[0]?.content[0]?.text).toContain('vec-at')
    expect(first.messages[0]?.content[0]?.text).toContain('ob-bounds')
    expect(first.messages[0]?.content[0]?.text).toContain('rattle_prove')

    const second = await loose(ctx).waterfall(
      'agent/pre-step',
      { agent: { id: 'child-session' }, messages: [] },
      () => Promise.resolve({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: unknown[] }
    expect(second.messages).toHaveLength(0)
    await disposePlugin(plugin)
  })

  it('steers at agent/turn-stopping for unsteered failures without infinite repeats', async () => {
    const dir = caseDir('hooks-stop')
    const { ctx, plugin, rootAgent } = setupPlugin(dir, { maxVerificationRetries: 2 })
    await plugin
    const exec = { name: 'rattle_prove', arguments: { contractId: 'c-stop' }, agent: { id: 'root-session' } }
    await loose(ctx).waterfall(
      'tools/post-execute', exec, { isError: false, value: { allowed: false, gate: { violations: [{ code: 'PROOF_ANTT_NOT_PROVED' }] } } },
      () => Promise.resolve({ kind: 'accept' }),
    )
    await loose(ctx).serial('agent/turn-stopping', { agent: rootAgent, turn: 1, signal: new AbortController().signal })
    expect(rootAgent.steer).toHaveBeenCalledTimes(1)
    const steeredMessage = rootAgent.steer.mock.calls[0]?.[0] as { content: Array<{ text?: string }> }
    expect(steeredMessage.content[0]?.text).toContain('proof gate')
    expect(steeredMessage.content[0]?.text).toContain('PROOF_ANTT_NOT_PROVED')

    // Same failure, no new failure recorded: do not steer again.
    await loose(ctx).serial('agent/turn-stopping', { agent: rootAgent, turn: 2, signal: new AbortController().signal })
    expect(rootAgent.steer).toHaveBeenCalledTimes(1)

    // A second failure steers again, then the retry cap (2) stops further steers.
    await loose(ctx).waterfall(
      'tools/post-execute', exec, { isError: false, value: { allowed: false, gate: { violations: [{ code: 'PROOF_ANTT_NOT_PROVED' }] } } },
      () => Promise.resolve({ kind: 'accept' }),
    )
    await loose(ctx).serial('agent/turn-stopping', { agent: rootAgent, turn: 3, signal: new AbortController().signal })
    expect(rootAgent.steer).toHaveBeenCalledTimes(2)
    await loose(ctx).waterfall(
      'tools/post-execute', exec, { isError: false, value: { allowed: false, gate: { violations: [{ code: 'PROOF_ANTT_NOT_PROVED' }] } } },
      () => Promise.resolve({ kind: 'accept' }),
    )
    await loose(ctx).serial('agent/turn-stopping', { agent: rootAgent, turn: 4, signal: new AbortController().signal })
    expect(rootAgent.steer).toHaveBeenCalledTimes(2)
    await disposePlugin(plugin)
  })

  it('exposes rattle_status without mutating proof state', async () => {
    const dir = caseDir('tool-status')
    const { ctx, plugin, tools } = setupPlugin(dir)
    await plugin
    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
    const statusTool = tools.get('rattle_status') as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
    }
    const status = await statusTool.execute({}, { agent: { id: 'agent-status' } })
    expect(status.configured).toBe(true)
    expect(status.environment).toMatchObject({ arch: 'x86_64', abi: 'none' })
    const toolchain = status.toolchain as Array<{ kind: string; available: boolean; version?: string }>
    expect(toolchain.map(item => item.kind)).toEqual(['rattle', 'antt', 'x86Model'])
    expect(toolchain.every(item => item.available)).toBe(true)
    expect(toolchain.map(item => item.version)).toEqual(['rattle-fake@1', 'antt-fake@1', 'x86-fake@1'])
    expect(status.contracts).toEqual([])
    expect(status.proofFailures).toEqual([])
    expect(status.lastProofGate).toBeNull()
    expect(ctx.comm.getProofFailures('agent-status')).toEqual([])
    await disposePlugin(plugin)
  })

  it('reports rattle_status unavailable when the toolchain binary is missing', async () => {
    const dir = caseDir('tool-status-missing')
    const { plugin, tools } = setupPlugin(dir, {
      rattle: {
        rattle: { bin: 'definitely-missing-rattle-binary-xyz' },
        antt: { bin: 'definitely-missing-antt-binary-xyz' },
        x86Model: { bin: 'definitely-missing-x86-binary-xyz' },
        environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
      },
    })
    await plugin
    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
    const statusTool = tools.get('rattle_status') as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
    }
    const status = await statusTool.execute({}, { agent: { id: 'agent-status-missing' } })
    const toolchain = status.toolchain as Array<{ available: boolean; error?: string }>
    expect(toolchain.every(item => !item.available)).toBe(true)
    expect(toolchain.every(item => typeof item.error === 'string')).toBe(true)
    await disposePlugin(plugin)
  })

  it('executes rattle_prove tool via fake toolchain and promotes only matching bundles', async () => {
    const dir = caseDir('tool-prove')
    const source = join(dir, 'main.rt')
    const antt = join(dir, 'main.antt')
    const binary = join(dir, 'main.bin')
    writeFileSync(source, 'pub fn ok() {}\n')
    writeFileSync(antt, 'theorem ok: true\n')
    writeFileSync(binary, 'fake-binary\n')
    const { ctx, plugin, tools } = setupPlugin(dir)
    await plugin
    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
    const proveTool = tools.get('rattle_prove') as {
      execute: (args: unknown, exec: unknown) => Promise<{ allowed: boolean; bundle: RattleProofBundle; gate: { allowed: boolean } }>
    }
    const result = await proveTool.execute(
      { contractId: 'c-tool', sourcePath: source, anttTargetPath: antt, binaryPath: binary },
      { agent: { id: 'root-session' }, signal: new AbortController().signal },
    )
    expect(result.allowed).toBe(true)
    expect(result.gate.allowed).toBe(true)
    expect(result.bundle.antt).toBe('proved')
    expect(result.bundle.x86Model).toBe('verified')

    const promoted = ctx.comm.promoteCandidate({ contractId: 'c-tool', bundle: result.bundle, sourcePath: source, candidateId: 'cand-1' })
    expect(promoted.allowed).toBe(true)
    expect(promoted.violations).toEqual([])
    expect(promoted.auditSeq).toBeGreaterThan(0)

    const drifted = ctx.comm.promoteCandidate({ contractId: 'c-tool', bundle: result.bundle, sourcePath: antt })
    expect(drifted.allowed).toBe(false)
    expect(drifted.violations.map(item => item.code)).toContain('PROOF_SOURCE_HASH_INVALID')

    const wrongContract = ctx.comm.promoteCandidate({ contractId: 'c-other', bundle: result.bundle })
    expect(wrongContract.allowed).toBe(false)
    expect(wrongContract.violations.map(item => item.code)).toContain('PROOF_INVALID_BUNDLE')

    const unprovedBundle: RattleProofBundle = { ...result.bundle, antt: 'unproved' }
    const rejected = ctx.comm.promoteCandidate({ contractId: 'c-tool', bundle: unprovedBundle })
    expect(rejected.allowed).toBe(false)
    expect(rejected.violations.map(item => item.code)).toContain('PROOF_ANTT_NOT_PROVED')

    // Drift the real source after proving: promotion must reject on source hash.
    writeFileSync(source, 'pub fn ok() { /* changed */ }\n')
    const stale = ctx.comm.promoteCandidate({ contractId: 'c-tool', bundle: result.bundle, sourcePath: source })
    expect(stale.allowed).toBe(false)
    expect(stale.violations.map(item => item.code)).toContain('PROOF_SOURCE_HASH_INVALID')
    await disposePlugin(plugin)
  })
})

describe('CommService runtime bridge', () => {
  it('registers subagent peers, routes messages to DSH runtime surfaces, and cleans up on end', async () => {
    const dir = caseDir('bridge')
    const { ctx, plugin, rootAgent, childAgent, agents, subagentsService, subagentMessages } = setupPlugin(dir)
    await plugin

    loose(ctx).emit('subagent/start', { runId: 'run-1', provider: 'test', parentSessionId: 'root-session', id: 'child-session', local: true })
    const peers = ctx.comm.listPeers()
    expect(peers.find(peer => peer.peerId === 'root-session')).toMatchObject({ role: 'lead', treeId: 'root-session' })
    expect(peers.find(peer => peer.peerId === 'child-session')).toMatchObject({
      role: 'subagent', treeId: 'root-session', parentId: 'root-session', depth: 1,
    })

    // lead -> subagent: hub envelope is bridged via ctx.subagents.sendMessage.
    const leadFrom: CommPeerRef = { peerId: 'root-session', treeId: 'root-session', role: 'lead', depth: 0 }
    ctx.comm.send({
      id: 'bridge-event-1',
      kind: 'event',
      from: leadFrom,
      to: { kind: 'agent', peerId: 'child-session' },
      body: { type: 'task.update', payload: { progress: 50 } },
    })
    expect(subagentsService.sendMessage).toHaveBeenCalledTimes(1)
    expect(subagentsService.sendMessage.mock.calls[0]?.[0]).toBe(rootAgent)
    expect(subagentsService.sendMessage.mock.calls[0]?.[1]).toBe('child-session')
    const content = subagentMessages[0]?.content as Array<{ text?: string }>
    expect(content[0]?.text).toContain('[comm:event]')
    expect(content[0]?.text).toContain('task.update')
    expect(content[0]?.text).toContain('"progress":50')
    expect(subagentMessages[0]?.options).toHaveProperty('signal')

    // subagent -> lead via comm_send: envelope is steered into the lead agent.
    const sent = await ctx.comm.sendCommFromAgent({
      to: 'root-session',
      type: 'status.report',
      kind: 'event',
      payload: { done: true },
      agentId: 'child-session',
    })
    expect(sent.deliveredTo).toEqual(['root-session'])
    expect(rootAgent.steer).toHaveBeenCalledTimes(1)
    const steered = rootAgent.steer.mock.calls[0]?.[0] as { content: Array<{ text?: string }> }
    expect(steered.content[0]?.text).toContain('[comm:event]')
    expect(steered.content[0]?.text).toContain('status.report')
    expect(steered.content[0]?.text).toContain('"done":true')

    // Request/response: the bridge auto-acks delivery to the lead.
    const ack = await ctx.comm.sendCommFromAgent({
      to: 'root-session',
      type: 'status.ping',
      kind: 'request',
      agentId: 'child-session',
      timeoutMs: 2000,
    })
    expect(rootAgent.steer).toHaveBeenCalledTimes(2)
    expect((ack.response as { body?: { type?: string } }).body?.type).toBe('comm.delivery.ack')

    // Lead -> subagent message is delivered with agent id intact; then end unregisters the peer.
    loose(ctx).emit('subagent/end', { runId: 'run-1', provider: 'test', parentSessionId: 'root-session', id: 'child-session', local: true, stopReason: 'completed' })
    expect(ctx.comm.listPeers().find(peer => peer.peerId === 'child-session')).toBeUndefined()
    agents.delete('child-session')
    await expectRejectCode(ctx.comm.sendCommFromAgent({
      to: 'root-session', type: 'after.end', agentId: 'child-session',
    }), COMM_ERROR_CODES.UNKNOWN_PEER)

    loose(ctx).emit('agent/disposed', { agent: rootAgent })
    expect(ctx.comm.listPeers()).toHaveLength(0)
    expect(childAgent.steer).not.toHaveBeenCalled()
    await disposePlugin(plugin)
  })

  it('rejects a request from an agent with no registered peer', async () => {
    const dir = caseDir('bridge-unknown')
    const { ctx, plugin } = setupPlugin(dir, { enableSubagentBridge: false })
    await plugin
    await expectRejectCode(
      ctx.comm.sendCommFromAgent({ to: 'nobody', type: 'ping', agentId: 'ghost' }),
      COMM_ERROR_CODES.UNKNOWN_PEER,
    )
    await disposePlugin(plugin)
  })
})
