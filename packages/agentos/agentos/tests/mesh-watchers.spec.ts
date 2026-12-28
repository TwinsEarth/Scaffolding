import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ProactiveIntent, ProactiveRule } from '@deepseek-ai/dsh-agentos-mesh'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AgentOsRuntime, type AgentOsRuntimeOptions } from '../src/runtime.ts'
import type { MeshShellPort } from '../src/mesh-capability-broker.ts'

class FakeAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
  }
}

async function mountHost(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('watcher tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('watcher tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('watcher tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  ctx.llm.registerAdapter(['deepseek-official'], new FakeAdapter())
  return ctx
}

interface WatcherHarness {
  readonly rt: AgentOsRuntime
  readonly root: string
  readonly intents: ProactiveIntent[]
  readonly shellCalls: () => number
}

async function mountWatcher(options: {
  readonly watchPaths?: (root: string) => string[]
  readonly debounceMs?: number
  readonly maxQueue?: number
  readonly rules?: readonly ProactiveRule[]
  readonly dataDir?: string
} = {}): Promise<WatcherHarness> {
  const base = mkdtempSync(join(tmpdir(), 'agentos-watchers-'))
  const root = join(base, 'workspace')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'build.log'), '', 'utf8')
  const ctx = await mountHost()
  const intents: ProactiveIntent[] = []
  let shellCalls = 0
  const shell: MeshShellPort = {
    exec: async () => {
      shellCalls += 1
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const rt = new AgentOsRuntime(ctx, {
    dataDir: options.dataDir ?? join(base, 'data'),
    meshAutoLeader: true,
    meshNodeId: 'watch-mothership',
    meshWatchPaths: options.watchPaths === undefined ? [root] : options.watchPaths(root),
    meshWatchDebounceMs: options.debounceMs ?? 60,
    ...(options.maxQueue !== undefined ? { meshWatchMaxQueue: options.maxQueue } : {}),
    ...(options.rules !== undefined ? { meshProactive: { rules: options.rules } } : {}),
    meshShell: shell,
    onProactiveIntent: (intent) => {
      intents.push(intent)
    },
  } satisfies AgentOsRuntimeOptions)
  await rt.mount()
  onTestFinished(() => {
    rt.dispose()
    rmSync(base, { recursive: true, force: true })
  })
  return { rt, root, intents, shellCalls: () => shellCalls }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms))
}

describe('MeshWatchers proactive environment observation (v3.2.1 Step 05)', () => {
  it('emits one ProactiveIntent for a burst of writes and records it without executing tools', async () => {
    const harness = await mountWatcher()
    const target = join(harness.root, 'note.txt')
    writeFileSync(target, 'initial', 'utf8')
    for (let i = 0; i < 1000; i += 1) writeFileSync(target, `burst-${String(i)}`, 'utf8')
    await vi.waitFor(() => {
      expect(harness.intents.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 3000 })
    await sleep(250)
    expect(harness.intents.length).toBeLessThanOrEqual(1)
    expect(harness.intents[0]?.ruleId).toBe('watch-fs-change')
    expect(harness.intents[0]?.action).toBe('notify')
    expect(harness.shellCalls()).toBe(0)
    const verify = harness.rt.mesh.log.verify()
    expect(verify.ok).toBe(true)
    const replay = harness.rt.mesh.log.replay('proactive:local')
    expect(replay.some(event => event.type === 'mesh/proactive.intent')).toBe(true)
    expect(harness.rt.meshWatchers.snapshot()).toMatchObject({ started: true, intents: 1, dropped: 0 })
  })

  it('emits build.log.error only for error lines and reads new bytes by offset', async () => {
    const harness = await mountWatcher()
    const logPath = join(harness.root, 'build.log')
    appendFileSync(logPath, 'all good\n', 'utf8')
    await sleep(300)
    expect(harness.intents).toHaveLength(0)
    appendFileSync(logPath, 'ERROR: compile failed\n', 'utf8')
    await vi.waitFor(() => {
      expect(harness.intents.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 3000 })
    expect(harness.intents[0]?.ruleId).toBe('watch-build-error')
    expect(harness.shellCalls()).toBe(0)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
  })

  it('ignores .git, node_modules and personal-mesh paths', async () => {
    const harness = await mountWatcher()
    mkdirSync(join(harness.root, '.git'), { recursive: true })
    mkdirSync(join(harness.root, 'node_modules'), { recursive: true })
    mkdirSync(join(harness.root, 'personal-mesh'), { recursive: true })
    writeFileSync(join(harness.root, '.git', 'config'), 'ignored', 'utf8')
    writeFileSync(join(harness.root, 'node_modules', 'pkg.js'), 'ignored', 'utf8')
    writeFileSync(join(harness.root, 'personal-mesh', 'state.json'), 'ignored', 'utf8')
    await sleep(300)
    expect(harness.intents).toHaveLength(0)
  })

  it('stops watching after dispose and stays idle without configured paths', async () => {
    const harness = await mountWatcher()
    harness.rt.dispose()
    expect(harness.rt.meshWatchers.snapshot().started).toBe(false)
    writeFileSync(join(harness.root, 'after-dispose.txt'), 'no event', 'utf8')
    await sleep(300)
    expect(harness.intents).toHaveLength(0)

    const idle = await mountWatcher({ watchPaths: () => [] })
    expect(idle.rt.meshWatchers.snapshot()).toMatchObject({ started: false, watchedRoots: 0, queued: 0 })
  })

  it('bounds distinct-path bursts by meshWatchMaxQueue and audits drops', async () => {
    const harness = await mountWatcher({ maxQueue: 3 })
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(harness.root, `distinct-${String(i)}.txt`), `content-${String(i)}`, 'utf8')
    }
    await vi.waitFor(() => {
      expect(harness.rt.meshWatchers.snapshot().intents).toBeGreaterThanOrEqual(1)
    }, { timeout: 3000 })
    await sleep(300)
    const snapshot = harness.rt.meshWatchers.snapshot()
    // FSEvents delivery may span multiple debounce/flush windows under load; each window is bounded and drops are audited.
    expect(harness.intents.length).toBeGreaterThanOrEqual(1)
    expect(harness.intents.length).toBeLessThan(20)
    expect(snapshot.queued).toBe(0)
    expect(snapshot.intents).toBe(harness.intents.length)
    expect(snapshot.dropped).toBeGreaterThan(0)
  })

  it('honors rule maxTriggersPerDay suppression after the first intent', async () => {
    const harness = await mountWatcher({
      rules: [{
        ruleId: 'capped-fs-change',
        eventTypes: ['fs.changed'],
        sources: ['filesystem'],
        action: 'notify',
        maxTriggersPerDay: 1,
      }],
    })
    const target = join(harness.root, 'capped.txt')
    writeFileSync(target, 'first', 'utf8')
    await vi.waitFor(() => {
      expect(harness.intents.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 3000 })
    await sleep(200)
    writeFileSync(target, 'second', 'utf8')
    await sleep(300)
    expect(harness.intents).toHaveLength(1)
  })
})
