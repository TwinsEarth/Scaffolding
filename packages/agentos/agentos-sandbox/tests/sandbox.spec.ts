import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLedger, AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  ISOLATION_LABELS,
  LocalSandboxProvider,
  SandboxManager,
  type SandboxHandle,
  type SandboxProvider,
} from '../src/index.ts'

function makeTemp(): string {
  return mkdtempSync(join(tmpdir(), 'agentos-sandbox-'))
}

function makeProvisionInput(overrides: Partial<Parameters<SandboxManager['provision']>[0]> = {}): Parameters<SandboxManager['provision']>[0] {
  return {
    taskId: 'task-sb-1',
    baseTemplate: 'default',
    isolation: 'process',
    networkPolicy: 'none',
    budgetId: 'budget-sb-1',
    ttlMs: 60_000,
    ...overrides,
  }
}

function makeMockProvider(providerId: string, isolation: 'process' | 'container' | 'directory', healthy = true): SandboxProvider & { handles: SandboxHandle[] } {
  const handles: SandboxHandle[] = []
  let counter = 0
  return {
    providerId,
    handles,
    health: async () => (healthy ? { ok: true } : { ok: false, detail: `${providerId} unavailable` }),
    provision: async (input) => {
      counter += 1
      const handle: SandboxHandle = {
        sandboxId: `${providerId}-${String(counter)}`,
        taskId: input.taskId,
        providerId,
        isolation,
        label: ISOLATION_LABELS[isolation],
        state: 'ready',
        createdAtMs: Date.now(),
        ttlMs: input.ttlMs,
        lastActiveMs: Date.now(),
        workspaceDir: join(tmpdir(), `mock-${providerId}-${String(counter)}`),
        baseWorkspaceDir: undefined,
        budgetId: input.budgetId,
        networkPolicy: input.networkPolicy,
        snapshots: [],
        archivedRef: undefined,
        rollbackFromRef: undefined,
      }
      handles.push(handle)
      return handle
    },
    exec: async () => { throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', 'mock provider exec unsupported') },
    snapshot: async (handle, label) => ({
      snapshotRef: `snap-${handle.sandboxId}`,
      label,
      createdAt: new Date().toISOString(),
      isolationLabel: handle.label,
      fileCount: 0,
      manifestDigest: '0'.repeat(64),
      redactedPaths: [],
    }),
    open: async () => ({ url: 'file:///mock' }),
    promote: async () => { throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', 'mock promote unsupported') },
    archive: async (handle) => {
      handle.state = 'archived'
      return { archivedRef: 'arch', summary: 'archived', isolationLabel: handle.label }
    },
    status: async handle => handle,
  }
}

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

describe('Sandbox subsystem & Isolation labels (Decisions 2, 5)', () => {
  it('exposes exact isolation labels without overstating process/directory security', () => {
    expect(ISOLATION_LABELS).toEqual({
      container: '容器沙箱（container）',
      process: '进程沙箱（process）',
      directory: '仅目录快照（directory）',
    })
  })

  it('Decision 5: external untrusted tasks never fall back to process/wengcheng when container missing or unhealthy', async () => {
    const proc = makeMockProvider('process', 'process')
    const weng = makeMockProvider('wengcheng', 'process')
    const containerDown = makeMockProvider('container', 'container', false)

    await rejectsCode(
      new SandboxManager({ process: proc, wengcheng: weng }).provision(makeProvisionInput({ externalUntrusted: true })),
      'AGENTOS_CONTAINER_REQUIRED',
    )
    await rejectsCode(
      new SandboxManager({ process: proc, wengcheng: weng, container: containerDown }).provision(makeProvisionInput({ externalUntrusted: true }), 'wengcheng'),
      'AGENTOS_CONTAINER_REQUIRED',
    )
    expect(proc.handles).toHaveLength(0)
    expect(weng.handles).toHaveLength(0)

    const containerUp = makeMockProvider('container', 'container', true)
    const handle = await new SandboxManager({ process: proc, container: containerUp }).provision(
      makeProvisionInput({ externalUntrusted: true }),
    )
    expect(handle.isolation).toBe('container')
    expect(handle.label).toBe(ISOLATION_LABELS.container)
    expect(proc.handles).toHaveLength(0)
  })

  it('Decision 2: aggressive routing prefers healthy Wengcheng and falls back with audit when unavailable', async () => {
    const dir = makeTemp()
    const audit = new AuditLedger({ directory: join(dir, 'audit') })
    const proc = makeMockProvider('process', 'process')
    const wengUp = makeMockProvider('wengcheng', 'process', true)
    const mgrUp = new SandboxManager({ process: proc, wengcheng: wengUp, audit })
    const h1 = await mgrUp.provision(makeProvisionInput(), 'wengcheng')
    expect(h1.providerId).toBe('wengcheng')
    expect(proc.handles).toHaveLength(0)

    const wengDown = makeMockProvider('wengcheng', 'process', false)
    const mgrDown = new SandboxManager({ process: proc, wengcheng: wengDown, audit })
    const h2 = await mgrDown.provision(makeProvisionInput(), 'wengcheng')
    expect(h2.providerId).toBe('process')
    expect(h2.label).toBe(ISOLATION_LABELS.process)
    expect(audit.list({ kindPrefix: 'sandbox.wengcheng-unavailable-fallback' })).toHaveLength(1)
  })

  it('enforces global concurrency ceiling with AGENTOS_LOOP_LIMIT_EXCEEDED', async () => {
    const proc = makeMockProvider('process', 'process')
    const mgr = new SandboxManager({ process: proc, maxConcurrent: 1 })
    await mgr.provision(makeProvisionInput())
    await rejectsCode(mgr.provision(makeProvisionInput({ taskId: 'task-sb-2' })), 'AGENTOS_LOOP_LIMIT_EXCEEDED')
  })

  it('LocalSandboxProvider snapshots exclude .env/.npmrc recursively, enforce G2 token on overwrite, and apply once', async () => {
    const base = makeTemp()
    const root = makeTemp()
    mkdirSync(join(base, 'sub'), { recursive: true })
    writeFileSync(join(base, 'existing.txt'), 'original', 'utf8')
    writeFileSync(join(base, 'sub', 'keep.txt'), 'keep-me', 'utf8')

    const audit = new AuditLedger({ directory: join(root, 'audit') })
    const usedTokens = new Set<string>()
    const validToken = 'g2-token-valid-1'
    const provider = new LocalSandboxProvider('process', {
      rootDir: join(root, 'sandboxes'),
      baseWorkspaceDir: base,
      audit,
      verifyG2Token: (token) => {
        if (token !== validToken || usedTokens.has(token)) return false
        usedTokens.add(token)
        return true
      },
    })

    const handle = await provider.provision({
      taskId: 'task-local-1',
      baseTemplate: 'default',
      isolation: 'process',
      networkPolicy: 'none',
      budgetId: 'b-local-1',
      ttlMs: 60_000,
    })
    expect(handle.label).toBe(ISOLATION_LABELS.process)
    expect(handle.isolation).toBe('process')
    expect(readFileSync(join(handle.workspaceDir, 'existing.txt'), 'utf8')).toBe('original')

    writeFileSync(join(handle.workspaceDir, 'existing.txt'), 'changed in sandbox', 'utf8')
    writeFileSync(join(handle.workspaceDir, 'newfile.txt'), 'new file', 'utf8')
    mkdirSync(join(handle.workspaceDir, 'sub'), { recursive: true })
    writeFileSync(join(handle.workspaceDir, 'sub', '.env'), 'API_KEY=super-secret', 'utf8')
    writeFileSync(join(handle.workspaceDir, 'sub', '.npmrc'), '_authToken=npm-secret', 'utf8')

    const snap = await provider.snapshot(handle, 'verify checkpoint')
    expect(snap.isolationLabel).toBe(ISOLATION_LABELS.process)
    const normalizedRedacted = snap.redactedPaths.map(p => p.replace(/\\/gu, '/'))
    expect(normalizedRedacted).toContain('sub/.env')
    expect(normalizedRedacted).toContain('sub/.npmrc')

    const snapRoot = join(root, 'sandboxes', 'snapshots')
    const snapDirs = readdirSync(snapRoot)
    expect(snapDirs.length).toBeGreaterThanOrEqual(1)
    const filesDir = join(snapRoot, snapDirs[0]!, 'files')
    expect(existsSync(join(filesDir, 'sub', '.env'))).toBe(false)
    expect(existsSync(join(filesDir, 'sub', '.npmrc'))).toBe(false)
    expect(existsSync(join(filesDir, 'sub', 'keep.txt'))).toBe(true)
    expect(JSON.stringify(snap)).not.toContain('super-secret')

    // Missing G2 token on overwrite -> rejected, base untouched.
    await rejectsCode(Promise.resolve().then(() => provider.promote(handle, snap.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: true, summary: 'tests passed' },
      touchesExistingFiles: true,
    })), 'AGENTOS_POLICY_CONFIRMATION_REQUIRED')
    expect(readFileSync(join(base, 'existing.txt'), 'utf8')).toBe('original')

    // Forged token -> rejected, base untouched.
    await rejectsCode(Promise.resolve().then(() => provider.promote(handle, snap.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: true, summary: 'tests passed' },
      touchesExistingFiles: true,
      g2ApprovalToken: 'forged-token',
    })), 'AGENTOS_POLICY_CONFIRMATION_REQUIRED')
    expect(readFileSync(join(base, 'existing.txt'), 'utf8')).toBe('original')

    // Missing test evidence -> rejected.
    await rejectsCode(Promise.resolve().then(() => provider.promote(handle, snap.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: false, summary: 'tests failed' },
      touchesExistingFiles: true,
      g2ApprovalToken: validToken,
    })), 'AGENTOS_SANDBOX_PROMOTE_UNVERIFIED')

    // Valid token + evidence + user approval -> promoted, secrets excluded from workspace merge.
    await provider.promote(handle, snap.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: true, summary: 'vitest: 3 passed' },
      touchesExistingFiles: true,
      g2ApprovalToken: validToken,
    })
    expect(readFileSync(join(base, 'existing.txt'), 'utf8')).toBe('changed in sandbox')
    expect(readFileSync(join(base, 'newfile.txt'), 'utf8')).toBe('new file')
    expect(existsSync(join(base, 'sub', '.env'))).toBe(false)
    expect(handle.state).toBe('promoted')

    // A fresh handle cannot replay the already-consumed G2 token.
    const handle2 = await provider.provision({
      taskId: 'task-local-2',
      baseTemplate: 'default',
      isolation: 'process',
      networkPolicy: 'none',
      budgetId: 'b-local-2',
      ttlMs: 60_000,
    })
    writeFileSync(join(handle2.workspaceDir, 'existing.txt'), 'second overwrite attempt', 'utf8')
    const snap2 = await provider.snapshot(handle2, 'second')
    await rejectsCode(Promise.resolve().then(() => provider.promote(handle2, snap2.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: true, summary: 'tests passed' },
      touchesExistingFiles: true,
      g2ApprovalToken: validToken,
    })), 'AGENTOS_POLICY_CONFIRMATION_REQUIRED')
    expect(readFileSync(join(base, 'existing.txt'), 'utf8')).toBe('changed in sandbox')
  })

  it('LocalSandboxProvider directory cannot exec and cwd traversal outside sandbox is denied', async () => {
    const base = makeTemp()
    writeFileSync(join(base, 'a.txt'), 'a', 'utf8')
    const root = makeTemp()
    const dirProvider = new LocalSandboxProvider('directory', {
      rootDir: join(root, 'dir-sb'),
      baseWorkspaceDir: base,
    })
    const dirHandle = await dirProvider.provision({
      taskId: 'dir-task',
      baseTemplate: 'default',
      isolation: 'process',
      networkPolicy: 'none',
      budgetId: 'b-dir',
      ttlMs: 60_000,
    })
    expect(dirHandle.label).toBe(ISOLATION_LABELS.directory)
    await rejectsCode(dirProvider.exec(dirHandle, 'echo should-not-run'), 'AGENTOS_SANDBOX_UNAVAILABLE')

    const procProvider = new LocalSandboxProvider('process', {
      rootDir: join(root, 'proc-sb'),
      baseWorkspaceDir: base,
    })
    const procHandle = await procProvider.provision({
      taskId: 'proc-task',
      baseTemplate: 'default',
      isolation: 'process',
      networkPolicy: 'none',
      budgetId: 'b-proc',
      ttlMs: 60_000,
    })
    await rejectsCode(procProvider.exec(procHandle, 'echo hi', { cwd: '..' }), 'AGENTOS_POLICY_DENIED')
    onTestFinished(() => { /* temp dirs remain under configured TMP root */ })
  })
})
