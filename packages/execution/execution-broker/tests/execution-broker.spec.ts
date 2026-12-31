import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import ExecutionBrokerService, {
  AgentOsSandboxBackend, SshExecutionBackend, hashDirectory,
  type AgentOsSandboxProviderLike, type LayerFsCheckpointBridge, type RattlePromotionGate, type SshTransport,
} from '@deepseek-ai/dsh-execution-broker'

function tempDir(prefix = 'exec-broker-'): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

async function mount(): Promise<{ ctx: Context; broker: ExecutionBrokerService; root: string }> {
  const root = tempDir()
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(ExecutionBrokerService, { dataDir: join(root, 'data') })
  return { ctx, broker: ctx.executionBroker, root }
}

/** Fake AgentOS sandbox provider that uses real local directories to emulate container isolation. */
function fakeProvider(): AgentOsSandboxProviderLike {
  const snapshots = new Map<string, { dir: string; manifestHash: string; fileCount: number }>()
  const handles = new WeakMap<object, { workspaceDir: string }>()
  const run = (command: string, cwd: string, timeoutMs = 30000) => {
    const result = spawnSync('/bin/sh', ['-c', command], { cwd, timeout: timeoutMs, encoding: 'utf8' })
    return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT', durationMs: 1 }
  }
  return {
    providerId: 'fake-container',
    async health() { return { ok: true } },
    async provision(input) {
      const dir = input.workspaceDir ?? mkdtempSync(join(tmpdir(), 'fake-container-'))
      mkdirSync(dir, { recursive: true })
      const handle = { workspaceDir: dir, isolation: input.isolation }
      handles.set(handle, { workspaceDir: dir })
      return handle
    },
    async exec(handle, command) { return run(command, handles.get(handle as object)!.workspaceDir) },
    async snapshot(handle, label) {
      const workspaceDir = handles.get(handle as object)!.workspaceDir
      const dir = `${workspaceDir}-snap-${snapshots.size + 1}`
      cpSync(workspaceDir, dir, { recursive: true })
      const manifest = hashDirectory(dir)
      const ref = `snap-${label}-${snapshots.size + 1}`
      snapshots.set(ref, { dir, manifestHash: manifest.manifestHash, fileCount: manifest.fileCount })
      return { snapshotRef: ref, fileCount: manifest.fileCount, manifestDigest: manifest.manifestHash }
    },
    async rollback(handle, snapshotRef) {
      const record = snapshots.get(snapshotRef ?? '')
      if (record === undefined) throw new Error('missing snapshot')
      const workspaceDir = handles.get(handle as object)!.workspaceDir
      rmSync(workspaceDir, { recursive: true, force: true })
      cpSync(record.dir, workspaceDir, { recursive: true })
      return handle
    },
    async promote(_handle, snapshotRef, approval) {
      const record = snapshots.get(snapshotRef)
      if (record === undefined) throw new Error('missing snapshot')
      if (approval.touchesExistingFiles && (approval.g2ApprovalToken ?? '') === '') throw new Error('G2 token required')
      return { promotedFiles: record.fileCount }
    },
  }
}

describe('execution broker capability and lifecycle', () => {
  it('reports a capability matrix and fails untrusted tasks closed on host isolation', async () => {
    const { broker } = await mount()
    const matrix = await broker.environments()
    expect(matrix.map(item => item.id)).toContain('local-process')
    expect(matrix[0]).toMatchObject({ backend: 'local', isolation: 'process', snapshot: true, healthy: true })
    await expect(broker.prepare({ taskId: 't-untrusted', untrusted: true })).rejects.toMatchObject({ code: 'UNTRUSTED_REQUIRES_CONTAINER' })
    await expect(broker.prepare({ taskId: 't-open', untrusted: true, backend: 'local', networkPolicy: 'open' })).rejects.toMatchObject({ code: 'UNTRUSTED_REQUIRES_CONTAINER' })
    broker.registerBackend(new AgentOsSandboxBackend({ id: 'container', provider: fakeProvider(), isolation: 'container' }))
    const untrusted = await broker.prepare({ taskId: 't-container-untrusted', untrusted: true, isolation: 'container', workspaceDir: join(tempDir(), 'ws') })
    expect(untrusted.backend).toBe('container')
    expect(untrusted.untrusted).toBe(true)
    await expect(broker.prepare({ taskId: 't-bad-net', untrusted: true, isolation: 'container', networkPolicy: 'open' })).rejects.toMatchObject({ code: 'UNTRUSTED_NETWORK_FORBIDDEN' })
    await expect(broker.prepare({ taskId: 't-missing', backend: 'nope' })).rejects.toMatchObject({ code: 'BACKEND_NOT_FOUND' })
  })

  it('executes the same task consistently on local, container, and SSH backends', async () => {
    const { broker, root } = await mount()
    broker.registerBackend(new AgentOsSandboxBackend({ id: 'container', provider: fakeProvider(), isolation: 'container' }))
    const transport: SshTransport = {
      async exec(command, opts) {
        const result = spawnSync('/bin/sh', ['-c', command], { cwd: opts.cwd, timeout: opts.timeoutMs, encoding: 'utf8' })
        return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', durationMs: 1 }
      },
    }
    broker.registerBackend(new SshExecutionBackend({ transport, snapshotDir: join(root, 'data', 'snapshots', 'ssh'), workspaceRoot: join(root, 'data', 'workspaces', 'ssh') }))
    const results = []
    for (const backend of ['local', 'container', 'ssh']) {
      const workspaceDir = join(root, `ws-${backend}`)
      const handle = await broker.prepare({ taskId: `same-${backend}`, backend, workspaceDir })
      const result = await broker.exec(handle, 'printf "hello-from-task\\n" > out.txt && cat out.txt')
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe('hello-from-task\n')
      results.push(result.stdout)
      const permissions = join(workspaceDir, 'out.txt')
      expect(readFileSync(permissions, 'utf8')).toBe('hello-from-task\n')
    }
    expect(new Set(results).size).toBe(1)
    const matrix = await broker.environments()
    expect(matrix.find(item => item.id === 'container')?.isolation).toBe('container')
    expect(matrix.find(item => item.id === 'ssh')?.isolation).toBe('process')
  })

  it('snapshots, restores with a verified file hash, and promotes only with approval and tests', async () => {
    const { broker, root } = await mount()
    const workspaceDir = join(root, 'work')
    const handle = await broker.prepare({ taskId: 'snap-task', workspaceDir })
    await broker.exec(handle, 'printf "v1" > file.txt && mkdir -p sub && printf "nested" > sub/n.txt')
    const beforeHash = hashDirectory(workspaceDir)
    const snapshot = await broker.snapshot(handle, 'v1')
    expect(snapshot.fileCount).toBe(2)
    await broker.exec(handle, 'printf "changed" > file.txt && rm sub/n.txt')
    expect(hashDirectory(workspaceDir).manifestHash).not.toBe(beforeHash.manifestHash)
    const restored = await broker.restore(handle, snapshot.id)
    expect(restored.verified).toBe(true)
    expect(restored.manifestHash).toBe(snapshot.manifestHash)
    expect(hashDirectory(workspaceDir)).toEqual(beforeHash)
    expect(readFileSync(join(workspaceDir, 'file.txt'), 'utf8')).toBe('v1')
    const target = join(root, 'promoted')
    await expect(broker.promote(handle, snapshot.id, target, { approvedByUser: false, testsPassed: true })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
    await expect(broker.promote(handle, snapshot.id, target, { approvedByUser: true, testsPassed: false })).rejects.toMatchObject({ code: 'TESTS_REQUIRED' })
    await expect(broker.promote(handle, snapshot.id, target, { approvedByUser: true, testsPassed: true, overwriteExisting: true })).rejects.toMatchObject({ code: 'G2_TOKEN_REQUIRED' })
    const promoted = await broker.promote(handle, snapshot.id, target, { approvedByUser: true, testsPassed: true })
    expect(promoted.promotedFiles).toBe(2)
    expect(promoted.manifestHash).toBe(beforeHash.manifestHash)
    expect(readFileSync(join(target, 'file.txt'), 'utf8')).toBe('v1')
    await expect(broker.restore(handle, 'unknown-snapshot')).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
  })

  it('takes automatic LayerFS checkpoints before and after risk tasks and fails closed without LayerFS', async () => {
    const { broker, root } = await mount()
    await expect(broker.prepare({ taskId: 'risk-no-layerfs', risk: true, workspaceDir: join(root, 'risk1') })).rejects.toMatchObject({ code: 'LAYERFS_UNAVAILABLE' })
    const calls: Array<{ action: string; label?: string; state?: unknown }> = []
    const bridge: LayerFsCheckpointBridge = {
      async checkpoint(input) {
        calls.push({
          action: input.action,
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(input.state === undefined ? {} : { state: input.state }),
        })
        return { ok: true }
      },
    }
    broker.attachLayerFs(bridge)
    const handle = await broker.prepare({ taskId: 'risk-ok', risk: true, workspaceDir: join(root, 'risk2'), project: 'p', branch: 'main', agentId: 'a1' })
    expect(handle.checkpointBeforeRef).toContain('execution-before-risk-ok')
    await broker.exec(handle, 'printf "done" > done.txt')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.action).toBe('save')
    expect(calls[1]!.label).toContain('execution-after-risk-ok')
    expect((calls[1]!.state as { phase: string }).phase).toBe('after')
    expect(handle.checkpointAfterRefs).toHaveLength(1)
    const failing: LayerFsCheckpointBridge = { async checkpoint() { return { ok: false, error: { code: 'DISK_FULL', message: 'no space' } } } }
    broker.attachLayerFs(failing)
    await expect(broker.prepare({ taskId: 'risk-fail', risk: true, workspaceDir: join(root, 'risk3') })).rejects.toMatchObject({ code: 'CHECKPOINT_FAILED' })
  })

  it('requires a passing Rattle proof gate when configured for code promotion', async () => {
    const { broker, root } = await mount()
    const workspaceDir = join(root, 'code')
    const handle = await broker.prepare({ taskId: 'code-task', workspaceDir, rattleProofRequired: true })
    await broker.exec(handle, 'printf "code" > a.ts')
    const snapshot = await broker.snapshot(handle, 'code')
    await expect(broker.promote(handle, snapshot.id, join(root, 'out'), { approvedByUser: true, testsPassed: true })).rejects.toMatchObject({ code: 'RATTLE_GATE_UNAVAILABLE' })
    const gate: RattlePromotionGate = {
      evaluate(candidate, bundle) {
        const proof = bundle as { passed?: boolean } | undefined
        return proof?.passed === true ? { allowed: true, proofRef: `rattle:${candidate.taskId}` } : { allowed: false, violations: ['proof missing'] }
      },
    }
    broker.attachPromotionGate(gate)
    await expect(broker.promote(handle, snapshot.id, join(root, 'out'), { approvedByUser: true, testsPassed: true })).rejects.toMatchObject({ code: 'RATTLE_PROOF_REQUIRED' })
    const promoted = await broker.promote(handle, snapshot.id, join(root, 'out'), { approvedByUser: true, testsPassed: true }, { rattleProof: { passed: true } })
    expect(promoted.proofRef).toBe('rattle:code-task')
    expect(existsSync(join(root, 'out', 'a.ts'))).toBe(true)
  })
})
