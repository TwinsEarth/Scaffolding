import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  buildLayerFsEnvironment,
  createLayerFsToolSpecs,
  LayerFsService,
  normalizeLayerFsCaller,
  resolveLayerFsBinary,
  runLayerFsCommand,
  type LayerFsResult,
  type LayerFsRunner,
  type LayerFsRunnerInput,
} from '../src/layerfs/index.ts'
import { LAYERFS_TOOL_NAMES } from '../src/layerfs/types.ts'
import { AgentOsRuntime } from '../src/runtime.ts'

function okResult(data: Record<string, unknown> = {}): LayerFsResult {
  return { ok: true, exitCode: 0, durationMs: 1, data }
}

function failResult(exitCode: number, message: string): LayerFsResult {
  return { ok: false, exitCode, durationMs: 1, error: { code: 'LAYERFS_TEST_FAILURE', message } }
}

function scripted(handler: (input: LayerFsRunnerInput) => LayerFsResult | undefined): {
  calls: LayerFsRunnerInput[]
  runner: LayerFsRunner
} {
  const calls: LayerFsRunnerInput[] = []
  const runner: LayerFsRunner = async (input) => {
    calls.push(input)
    return handler(input) ?? failResult(2, `unexpected call: ${input.args.join(' ')}`)
  }
  return { calls, runner }
}

function makeFakeBinary(): { path: string; source: string } {
  return { path: '/fake/layerfs', source: 'test' }
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function writeFakeExecutable(directory: string, relativePath: string): string {
  const file = join(directory, ...relativePath.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '#!/bin/sh\nexit 0\n', 'utf8')
  chmodSync(file, 0o755)
  return file
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

async function expectAgentOsCode(action: () => Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await action()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  expect(codeOf(caught)).toBe(code)
}


function commandOf(input: LayerFsRunnerInput): string {
  const args = input.args.length > 1 && input.args.at(-1) === '--json' ? input.args.slice(0, -1) : input.args
  return args.join(' ')
}

describe('LayerFS CLI helpers', () => {
  it('resolves binaries in option > env > resources > dev-tools priority order', () => {
    const dir = tempDir('layerfs-resolve-')
    const optionDir = join(dir, 'option')
    const envDir = join(dir, 'env')
    const resourcesDir = join(dir, 'resources')
    const optionBin = writeFakeExecutable(optionDir, 'layerfs')
    const envBin = writeFakeExecutable(envDir, 'layerfs')
    const resourcesBin = writeFakeExecutable(resourcesDir, 'layerfs/layerfs')
    const isolatedCwd = join(dir, 'empty-cwd')
    mkdirSync(isolatedCwd)
    const missingModuleUrl = `file://${join(dir, 'module/index.js')}`

    expect(resolveLayerFsBinary({
      binDir: optionDir,
      resourcesDir,
      env: { SCAFFOLD_LAYERFS_BIN_DIR: envDir },
      cwd: isolatedCwd,
      moduleUrl: missingModuleUrl,
    })).toEqual({ path: optionBin, source: 'option' })

    expect(resolveLayerFsBinary({
      resourcesDir,
      env: { SCAFFOLD_LAYERFS_BIN_DIR: envDir },
      cwd: isolatedCwd,
      moduleUrl: missingModuleUrl,
    })).toEqual({ path: envBin, source: 'env' })

    expect(resolveLayerFsBinary({
      resourcesDir,
      env: {},
      cwd: isolatedCwd,
      moduleUrl: missingModuleUrl,
    })).toEqual({ path: resourcesBin, source: 'resources' })

    expect(resolveLayerFsBinary({
      env: {},
      cwd: isolatedCwd,
      moduleUrl: missingModuleUrl,
    })).toBeUndefined()

    const devBase = join(dir, 'dev-root')
    const devBin = writeFakeExecutable(devBase, '.tools/layerfs/target/release/layerfs')
    const nestedCwd = join(devBase, 'v3.2.0/apps/desktop')
    mkdirSync(nestedCwd, { recursive: true })
    expect(resolveLayerFsBinary({
      env: {},
      cwd: nestedCwd,
      moduleUrl: missingModuleUrl,
    })).toEqual({ path: devBin, source: 'dev-tools' })
  })

  it('normalizes callers and forwards only whitelisted environment variables', () => {
    expect(normalizeLayerFsCaller('')).toBe('agent:scaffold')
    expect(normalizeLayerFsCaller('sess/one two')).toBe('agent:sess_one_two')
    expect(normalizeLayerFsCaller('x'.repeat(200))).toBe(`agent:${'x'.repeat(120)}`)

    const env = buildLayerFsEnvironment({
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      AWS_SECRET_ACCESS_KEY: 'drop-me',
      LAYERFS_CALLER: 'user:stale',
    }, { rootDir: '/tmp/root', caller: 'agent:s1' })
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      LAYERFS_ROOT: '/tmp/root',
      LAYERFS_CALLER: 'agent:s1',
    })
    expect(buildLayerFsEnvironment({
      PATH: '/usr/bin',
      LAYERFS_SANDBOX: 'namespaces',
      LAYERFS_SANDBOX_HELPER: '/opt/layerfs/layerfs-sandbox-helper',
      LAYERFS_ROOT: '/tmp/ignored',
    }, { rootDir: '/tmp/root', caller: 'agent:s2' })).toEqual({
      PATH: '/usr/bin',
      LAYERFS_SANDBOX: 'namespaces',
      LAYERFS_SANDBOX_HELPER: '/opt/layerfs/layerfs-sandbox-helper',
      LAYERFS_ROOT: '/tmp/root',
      LAYERFS_CALLER: 'agent:s2',
    })
  })

  it('runs a real executable through runLayerFsCommand with stdin, JSON parsing and failure classification', async () => {
    if (process.platform === 'win32') return
    const dir = tempDir('layerfs-run-')
    const okScript = join(dir, 'ok.sh')
    writeFileSync(okScript, '#!/bin/sh\nread -r line\nprintf \'{"echo":"%s"}\\n\' "$line"\n', 'utf8')
    chmodSync(okScript, 0o755)
    const ok = await runLayerFsCommand({
      binPath: okScript,
      args: [],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdin: 'hello-stdin',
      timeoutMs: 5_000,
    })
    expect(ok.ok).toBe(true)
    expect(ok.data).toEqual({ echo: 'hello-stdin' })

    const refusedScript = join(dir, 'refused.sh')
    writeFileSync(refusedScript, '#!/bin/sh\nprintf \'{"error":"NotFound","message":"no Store named shop"}\\n\'\nexit 125\n', 'utf8')
    chmodSync(refusedScript, 0o755)
    const refused = await runLayerFsCommand({
      binPath: refusedScript,
      args: [],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 5_000,
    })
    expect(refused.ok).toBe(false)
    expect(refused.exitCode).toBe(125)
    expect(refused.error?.code).toBe('LAYERFS_REFUSED')
    expect(refused.error?.message).toBe('no Store named shop')
    expect(refused.data).toMatchObject({ cliError: 'NotFound' })

    const slowScript = join(dir, 'slow.sh')
    writeFileSync(slowScript, '#!/bin/sh\nsleep 5\n', 'utf8')
    chmodSync(slowScript, 0o755)
    const timedOut = await runLayerFsCommand({
      binPath: slowScript,
      args: [],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 150,
    })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.error?.code).toBe('LAYERFS_TIMEOUT')

    const missing = await runLayerFsCommand({
      binPath: join(dir, 'absent-binary'),
      args: [],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 1_000,
    })
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe('LAYERFS_BIN_MISSING')
  })
})

describe('LayerFsService gates and argument validation', () => {
  it('fails closed on Windows and when the feature flag is off without invoking the runner', async () => {
    const { calls, runner } = scripted(() => okResult())
    const windows = new LayerFsService({
      platform: 'win32',
      enabled: true,
      rootDir: '/tmp/root',
      runner,
      binary: makeFakeBinary(),
    })
    const winResult = await windows.status({}, 'sess-win')
    expect(winResult.ok).toBe(false)
    expect(winResult.error?.code).toBe('LAYERFS_MACOS_ONLY')
    expect(calls).toHaveLength(0)
    expect(windows.binary()).toEqual(makeFakeBinary())

    const linux = new LayerFsService({
      platform: 'linux',
      enabled: true,
      rootDir: '/tmp/root',
      runner,
      binary: makeFakeBinary(),
    })
    const linuxResult = await linux.status({}, 'sess-linux')
    expect(linuxResult.ok).toBe(true)
    expect(linuxResult.data?.platform).toBe('linux')
    const callsAfterLinux = calls.length
    expect(callsAfterLinux).toBeGreaterThan(0)

    const disabled = new LayerFsService({
      platform: 'darwin',
      enabled: false,
      rootDir: '/tmp/root',
      runner,
      binary: makeFakeBinary(),
    })
    const disabledResult = await disabled.file({
      action: 'write', project: 'shop/site', branch: 'agent', path: '/a.txt', content: 'x',
    }, 'sess-mac')
    expect(disabledResult.ok).toBe(false)
    expect(disabledResult.error?.code).toBe('LAYERFS_DISABLED')
    expect(calls).toHaveLength(callsAfterLinux)
  })

  it('validates paths, workspaces, env entries, content size and unknown actions', async () => {
    const { calls, runner } = scripted(() => okResult())
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })
    const base = { project: 'shop/site', branch: 'agent' }
    await expectAgentOsCode(() => service.file({ action: 'write', ...base, path: 'notes.md', content: 'x' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.file({ action: 'write', ...base, path: '/a/../b', content: 'x' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.file({ action: 'write', ...base, path: '/', content: 'x' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.file({ action: 'write', ...base, path: '/a\\b', content: 'x' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.file({ action: 'read', ...base, path: '/a.txt', offset: 10 }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.file({ action: 'write', ...base, path: '/big.bin', content: 'x'.repeat(1024 * 1024 + 1) }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.branch({ action: 'list', project: 'shop' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.branch({ action: 'promote' as 'list', project: 'shop/site' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'exec', workspace: 'tests', command: 'echo hi' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'exec', workspace: 'tests:agent', command: 'echo hi', cwd: '../up' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'exec', workspace: 'tests:agent', command: 'echo hi', env: ['1BAD=x'] }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'exec', workspace: 'tests:agent', command: 'echo hi', env: ['A=1\0B'] }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'mount', project: 'shop/site', branch: 'agent' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'mount', project: 'shop/site', branch: 'agent', path: '/tmp/out' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => service.workspace({ action: 'mount', project: 'shop/site', branch: 'agent', host: true, path: 'relative' }, 's'), 'LAYERFS_INVALID_ARGUMENT')
    expect(calls).toHaveLength(0)
  })

  it('maps file, history, branch and workspace actions to exact CLI arguments, environment and stdin', async () => {
    const { calls, runner } = scripted((input) => {
      const command = commandOf(input)
      if (command === 'file write shop/site agent /notes.md -m add notes') return okResult({ commit: 'c1' })
      if (command === 'workspace exec tests:agent npm test --cwd app --env A=1 --env B=2') return okResult({ exit_code: 0, stdout: 'ok', stderr: '' })
      if (command === 'workspace changes tests:agent --path /src --limit 5 --cursor c1') return okResult({ items: [] })
      if (command === 'commit diff shop/site agent --from c0 --path /src --limit 10 --with patch') return okResult({ items: [] })
      if (command === 'file read shop/site agent /a.txt --at c1 --line 2 --limit 3 --offset 4') return okResult({ text: 'x' })
      if (command === 'branch fork shop/site agent main --at c1') return okResult({ branch: 'agent' })
      if (command === 'branch publish shop/site agent --at c1 --expected c0 --force') return okResult({})
      return undefined
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
      env: { PATH: '/usr/bin', SECRET_TOKEN: 'drop-me' },
    })

    const written = await service.file({
      action: 'write', project: 'shop/site', branch: 'agent', path: '/notes.md', content: '# notes\n', message: 'add notes',
    }, 'sess-1')
    expect(written).toEqual(okResult({ commit: 'c1' }))
    expect(calls[0]).toMatchObject({
      binPath: '/fake/layerfs',
      args: ['file', 'write', 'shop/site', 'agent', '/notes.md', '-m', 'add notes', '--json'],
      stdin: '# notes\n',
      timeoutMs: 60_000,
      env: { LAYERFS_ROOT: '/tmp/root', LAYERFS_CALLER: 'agent:sess-1', PATH: '/usr/bin' },
    })
    expect(calls[0]?.env.SECRET_TOKEN).toBeUndefined()

    expect((await service.workspace({
      action: 'exec', workspace: 'tests:agent', command: 'npm test', cwd: 'app', env: ['A=1', 'B=2'],
    }, 'sess-1')).ok).toBe(true)
    expect(calls[1]?.timeoutMs).toBe(10 * 60_000)

    expect((await service.workspace({
      action: 'changes', workspace: 'tests:agent', path: '/src', limit: 5, cursor: 'c1',
    }, 'sess-1')).ok).toBe(true)
    expect((await service.history({
      action: 'diff', project: 'shop/site', ref: 'agent', from: 'c0', path: '/src', limit: 10, patch: true,
    }, 'sess-1')).ok).toBe(true)
    expect((await service.file({
      action: 'read', project: 'shop/site', branch: 'agent', path: '/a.txt', at: 'c1', line: 2, limit: 3, offset: 4,
    }, 'sess-1')).ok).toBe(true)
    expect((await service.branch({
      action: 'fork', project: 'shop/site', branch: 'agent', from: 'main', at: 'c1',
    }, 'sess-1')).ok).toBe(true)
    expect((await service.branch({
      action: 'publish', project: 'shop/site', branch: 'agent', at: 'c1', expected: 'c0', force: true,
    }, 'sess-1')).ok).toBe(true)
  })
})

describe('LayerFsService orchestration', () => {
  it('status reports home state and optional doctor', async () => {
    const { calls, runner } = scripted((input) => {
      const command = commandOf(input)
      if (command === '--version') return okResult({ version: '2.0.0', commit: 'abc', features: ['machine'] })
      if (command === 'home get') return okResult({ home: '/tmp/root/home', state: 'broken', reason: 'missing', fix: 'layerfs home init' })
      if (command === 'home doctor --full') return okResult({ id: 'home', machines: [] })
      return undefined
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })
    const status = await service.status({ doctor: true, full: true }, 'sess-s')
    expect(status.ok).toBe(true)
    expect(status.data).toMatchObject({
      supported: true,
      enabled: true,
      platform: 'darwin',
      rootDir: '/tmp/root',
      version: 'layerfs 2.0.0',
      initialized: false,
      doctor: { id: 'home', machines: [] },
    })
    expect(calls.map(call => call.args)).toEqual([
      ['--version', '--json'],
      ['home', 'get', '--json'],
      ['home', 'doctor', '--full', '--json'],
    ])
  })

  it('init creates missing home, store, project and branch in order and skips existing pieces on retry', async () => {
    const folder = tempDir('layerfs-init-project-')
    writeFileSync(join(folder, 'README.md'), '# demo\n', 'utf8')
    const state = { homeReady: false, storeReady: false, projectReady: false, branchReady: false }
    const { calls, runner } = scripted((input) => {
      const command = commandOf(input)
      if (command === 'home get') return okResult({ state: state.homeReady ? 'ready' : 'broken' })
      if (command === 'home init') { state.homeReady = true; return okResult({ state: 'ready' }) }
      if (command === 'store get shop') return state.storeReady ? okResult({ state: 'ready' }) : failResult(125, 'no Store named shop')
      if (command === 'store create shop') { state.storeReady = true; return okResult({ state: 'ready' }) }
      if (command === 'project get shop/site') return state.projectReady ? okResult({ state: 'ready' }) : failResult(125, 'no project')
      if (input.args.slice(0, 3).join(' ') === 'project init shop/site') {
        state.projectReady = true
        return okResult({ store: 'shop', commit: 'c-init' })
      }
      if (command === 'branch get shop/site agent') return state.branchReady ? okResult({ commit: 'c-branch' }) : failResult(125, 'no branch')
      if (command === 'branch fork shop/site agent main --at c-init') {
        state.branchReady = true
        return okResult({ branch: 'agent', commit: 'c-init' })
      }
      if (command === '--version') return okResult({ version: '2.0.0' })
      return undefined
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })

    const first = await service.init({
      store: 'shop', project: 'site', folder, branch: 'agent', from: 'main', at: 'c-init',
    }, 'sess-init')
    expect(first.ok).toBe(true)
    const firstSteps = (first.data?.steps ?? []) as Array<Record<string, unknown>>
    expect(firstSteps.map(step => `${String(step.step)}:${String(step.ok)}`)).toEqual([
      'home.init:true', 'store.create:true', 'project.init:true', 'branch.fork:true',
    ])
    const projectInitCall = calls.find(call => call.args[0] === 'project' && call.args[1] === 'init')
    expect(projectInitCall?.args).toEqual(['project', 'init', 'shop/site', resolve(folder), '--json'])
    expect(projectInitCall?.timeoutMs).toBe(30 * 60_000)
    expect((await service.status({}, 'sess-init')).data?.initialized).toBe(true)

    calls.length = 0
    const second = await service.init({
      store: 'shop', project: 'site', folder, branch: 'agent',
    }, 'sess-init')
    expect(second.ok).toBe(true)
    const secondSteps = (second.data?.steps ?? []) as Array<Record<string, unknown>>
    expect(secondSteps.every(step => step.skipped === true)).toBe(true)
    expect(calls.some(call => call.args[1] === 'init' && call.args[0] === 'home')).toBe(false)
    expect(calls.some(call => call.args[1] === 'create')).toBe(false)
    expect(calls.some(call => call.args[1] === 'fork')).toBe(false)
  })

  it('init stops at the failing step and carries the partial step trace', async () => {
    const folder = tempDir('layerfs-init-fail-')
    const { runner } = scripted((input) => {
      const command = commandOf(input)
      if (command === 'home get') return okResult({ state: 'ready' })
      if (command === 'store get shop') return failResult(125, 'no Store named shop')
      if (command === 'store create shop') return failResult(125, 'store create refused')
      return undefined
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })
    const result = await service.init({ store: 'shop', project: 'site', folder }, 'sess-fail')
    expect(result.ok).toBe(false)
    expect(result.error?.message).toBe('store create refused')
    const steps = (result.data?.steps ?? []) as Array<Record<string, unknown>>
    expect(steps.map(step => step.step)).toEqual(['home.init', 'store.create'])
    expect(steps[0]?.skipped).toBe(true)
    expect(steps[1]?.ok).toBe(false)
  })

  it('checkpoints save state and optional labels as commits, restore strict JSON, and detect corruption', async () => {
    const writes: Array<{ path: string; message: string; content: string }> = []
    const { calls, runner } = scripted((input) => {
      const command = commandOf(input)
      if (input.args[0] === 'file' && input.args[1] === 'write') {
        const path = String(input.args[4])
        writes.push({ path, message: String(input.args[6]), content: input.stdin ?? '' })
        return okResult({ commit: `commit-${writes.length}` })
      }
      if (command === 'file read shop/site agent /.agentos/agents/worker-1/state.json') {
        return okResult({ text: JSON.stringify({ step: 2, done: true }), size: 25, start_line: 1, commit: 'commit-state' })
      }
      if (command === 'file read shop/site agent /.agentos/agents/worker-1/checkpoints/v1.json') {
        return okResult({ text: '{not json', size: 9, start_line: 1 })
      }
      if (command === 'file read shop/site agent /.agentos/agents/worker-1/checkpoints/missing.json') {
        return failResult(125, 'NotFound')
      }
      if (command === 'file history shop/site agent /.agentos/agents/worker-1/state.json --limit 50') {
        return okResult({ items: [{ commit: 'commit-2', change: 'modified', message: 'checkpoint' }] })
      }
      if (command === 'file list shop/site agent /.agentos/agents/worker-1/checkpoints') {
        return okResult({ items: [{ path: '/.agentos/agents/worker-1/checkpoints/v1.json', type: 'file' }] })
      }
      return undefined
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })

    const saved = await service.checkpoint({
      action: 'save', project: 'shop/site', branch: 'agent', agentId: 'worker-1', label: 'v1',
      state: { step: 1, nested: { ok: true } }, message: 'save step 1',
    }, 'sess-ckpt')
    expect(saved.ok).toBe(true)
    expect(saved.data).toMatchObject({
      action: 'save',
      path: '/.agentos/agents/worker-1/state.json',
      commit: 'commit-2',
      checkpointPath: '/.agentos/agents/worker-1/checkpoints/v1.json',
      checkpointCommit: 'commit-1',
    })
    expect(writes.map(write => write.path)).toEqual([
      '/.agentos/agents/worker-1/checkpoints/v1.json',
      '/.agentos/agents/worker-1/state.json',
    ])
    expect(writes[1]?.message).toBe('save step 1')
    expect(JSON.parse(writes[0]?.content ?? '')).toEqual({ step: 1, nested: { ok: true } })

    const restored = await service.checkpoint({
      action: 'restore', project: 'shop/site', branch: 'agent', agentId: 'worker-1',
    }, 'sess-ckpt')
    expect(restored.ok).toBe(true)
    expect(restored.data).toMatchObject({ state: { step: 2, done: true }, commit: 'commit-state' })

    const corrupt = await service.checkpoint({
      action: 'restore', project: 'shop/site', branch: 'agent', agentId: 'worker-1', label: 'v1',
    }, 'sess-ckpt')
    expect(corrupt.ok).toBe(false)
    expect(corrupt.error?.code).toBe('LAYERFS_STATE_CORRUPT')

    const missing = await service.checkpoint({
      action: 'restore', project: 'shop/site', branch: 'agent', agentId: 'worker-1', label: 'missing',
    }, 'sess-ckpt')
    expect(missing.ok).toBe(false)
    expect(missing.error?.message).toBe('NotFound')

    const listed = await service.checkpoint({
      action: 'list', project: 'shop/site', branch: 'agent', agentId: 'worker-1',
    }, 'sess-ckpt')
    expect(listed.ok).toBe(true)
    expect(listed.data).toMatchObject({
      stateHistory: [{ commit: 'commit-2' }],
      checkpoints: [{ path: '/.agentos/agents/worker-1/checkpoints/v1.json' }],
    })
    expect(calls.some(call => commandOf(call) === 'file write shop/site agent /.agentos/agents/worker-1/state.json -m save step 1')).toBe(true)

    await expectAgentOsCode(() => service.checkpoint({
      action: 'save', project: 'shop/site', branch: 'agent', agentId: 'worker-1',
    }, 'sess-ckpt'), 'LAYERFS_INVALID_ARGUMENT')
  })
})

describe('LayerFS tool specifications', () => {
  it('exposes seven tools with strict argument parsing and caller session attribution', async () => {
    const { calls, runner } = scripted((input) => {
      if (input.args[0] === 'file' && input.args[1] === 'write') return okResult({ commit: 'c-tool' })
      return okResult({})
    })
    const service = new LayerFsService({
      platform: 'darwin', enabled: true, rootDir: '/tmp/root', runner, binary: makeFakeBinary(),
    })
    const specs = createLayerFsToolSpecs(service)
    expect(specs.map(spec => spec.name)).toEqual([...LAYERFS_TOOL_NAMES])
    const fileTool = specs.find(spec => spec.name === 'layerfs_file')
    expect(fileTool).toBeDefined()
    const result = await fileTool!.execute({
      action: 'write', project: 'shop/site', branch: 'agent', path: '/notes.md', content: 'hello', message: 'tool call commit',
    }, { callerSessionId: 'session-abc', invocationId: 'inv-1', toolCallId: 'call-1' })
    expect(result).toEqual(okResult({ commit: 'c-tool' }))
    expect(calls[0]?.env.LAYERFS_CALLER).toBe('agent:session-abc')
    expect(calls[0]?.stdin).toBe('hello')

    await expectAgentOsCode(() => fileTool!.execute({ action: 'write', project: 'shop/site', branch: 'agent', path: '/notes.md' }, {
      callerSessionId: 's', invocationId: 'i', toolCallId: 'c',
    }), 'LAYERFS_INVALID_ARGUMENT')
    await expectAgentOsCode(() => fileTool!.execute({ action: 'delete', project: 'shop/site', branch: 'agent', path: '/notes.md' }, {
      callerSessionId: 's', invocationId: 'i', toolCallId: 'c',
    }), 'LAYERFS_INVALID_ARGUMENT')

    const checkpointTool = specs.find(spec => spec.name === 'layerfs_checkpoint')!
    await expectAgentOsCode(() => checkpointTool.execute({ action: 'save', project: 'shop/site', branch: 'agent', agentId: 'w1' }, {
      callerSessionId: 's', invocationId: 'i', toolCallId: 'c',
    }), 'LAYERFS_INVALID_ARGUMENT')

    const statusTool = specs.find(spec => spec.name === 'layerfs_status')!
    const statusResult = await statusTool.execute({}, { callerSessionId: 's', invocationId: 'i', toolCallId: 'c' })
    expect(statusResult.ok).toBe(true)
  })

  it('registers LayerFS tools on macOS and Linux runtimes and fails closed on Windows', async () => {
    const baseDir = tempDir('layerfs-runtime-')
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
    })
    const { runner } = scripted(() => okResult())
    const flags = { master: true, G0: true, G1: true, G2: true, G3: true }
    const mac = new AgentOsRuntime(ctx, {
      dataDir: join(baseDir, 'mac'),
      flags,
      layerFsPlatform: 'darwin',
      layerFsRunner: runner,
      layerFsRoot: join(baseDir, 'mac-root'),
    })
    expect(mac.toolSpecs.map(spec => spec.name)).toHaveLength(27)
    expect(mac.layerFsToolSpecs.map(spec => spec.name)).toEqual([...LAYERFS_TOOL_NAMES])
    mac.dispose()

    const linuxBinDir = join(baseDir, 'linux-bin')
    writeFakeExecutable(linuxBinDir, 'layerfs')
    const linux = new AgentOsRuntime(ctx, {
      dataDir: join(baseDir, 'linux'),
      flags,
      layerFsPlatform: 'linux',
      layerFsBinDir: linuxBinDir,
      layerFsRunner: runner,
      layerFsRoot: join(baseDir, 'linux-root'),
    })
    expect(linux.layerFsToolSpecs.map(spec => spec.name)).toEqual([...LAYERFS_TOOL_NAMES])
    const linuxStatusTool = linux.layerFsToolSpecs.find(spec => spec.name === 'layerfs_status')!
    const linuxStatusResult = await linuxStatusTool.execute({}, { callerSessionId: 's', invocationId: 'i', toolCallId: 'c' })
    expect(linuxStatusResult.ok).toBe(true)
    linux.dispose()

    const disabled = new AgentOsRuntime(ctx, {
      dataDir: join(baseDir, 'disabled'),
      flags,
      featureLayerFs: false,
      layerFsPlatform: 'darwin',
      layerFsRunner: runner,
    })
    expect(disabled.layerFsToolSpecs).toEqual([])
    const disabledStatus = await disabled.layerFs.status({}, 'sess')
    expect(disabledStatus.error?.code).toBe('LAYERFS_DISABLED')
    disabled.dispose()

    const win = new AgentOsRuntime(ctx, {
      dataDir: join(baseDir, 'win'),
      flags,
      layerFsPlatform: 'win32',
      layerFsRunner: runner,
    })
    expect(win.layerFsToolSpecs).toEqual([])
    const winStatus = await win.layerFs.status({}, 'sess')
    expect(winStatus.error?.code).toBe('LAYERFS_MACOS_ONLY')
    win.dispose()
  }, 30_000)
})

describe('LayerFS 2.0 real CLI end-to-end', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '../../../..')
  const candidateBinaries = [
    process.env.SCAFFOLD_LAYERFS_BIN_DIR === undefined ? undefined : join(process.env.SCAFFOLD_LAYERFS_BIN_DIR, 'layerfs'),
    resolve(repoRoot, '..', '.tools', 'layerfs', 'target', 'release', 'layerfs'),
  ]
  const realBinary = candidateBinaries.find(path => path !== undefined && existsSync(path))
  const canRun = (process.platform === 'darwin' || process.platform === 'linux') && realBinary !== undefined

  it.skipIf(!canRun)('initializes a workspace and exercises file commits, history, diff and checkpoints', async () => {
    const temp = tempDir('layerfs-e2e-')
    const rootDir = join(temp, 'root')
    const projectDir = join(temp, 'site')
    mkdirSync(join(projectDir, 'src'), { recursive: true })
    writeFileSync(join(projectDir, 'README.md'), '# site\n', 'utf8')
    writeFileSync(join(projectDir, 'src', 'app.js'), 'export const value = 1\n', 'utf8')
    const service = new LayerFsService({
      platform: 'darwin',
      enabled: true,
      rootDir,
      binary: { path: realBinary ?? '', source: 'test' },
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME },
    })

    const init = await service.init({
      store: 'shop', project: 'site', folder: projectDir, branch: 'agent',
    }, 'e2e-session')
    expect(init.error).toBeUndefined()
    expect(init.ok).toBe(true)
    const steps = (init.data?.steps ?? []) as Array<Record<string, unknown>>
    expect(steps.every(step => step.ok === true)).toBe(true)

    const status = await service.status({}, 'e2e-session')
    expect(status.ok).toBe(true)
    expect(status.data?.initialized).toBe(true)
    expect(String(status.data?.version)).toContain('layerfs 2.0.0')
    expect(status.data?.binaryPath).toBe(realBinary)

    const branches = await service.branch({ action: 'list', project: 'shop/site' }, 'e2e-session')
    expect(branches.ok).toBe(true)
    expect(Array.isArray(branches.data?.items)).toBe(true)

    const write1 = await service.file({
      action: 'write', project: 'shop/site', branch: 'agent', path: '/notes.md', content: '# notes\n', message: 'add notes',
    }, 'e2e-session')
    expect(write1.ok).toBe(true)
    const commit1 = asString(write1.data?.commit)
    expect(commit1).toMatch(/^[0-9a-f]{8,66}$/u)

    const write2 = await service.file({
      action: 'write', project: 'shop/site', branch: 'agent', path: '/notes.md', content: '# notes\nv2\n', message: 'update notes', expected: commit1,
    }, 'e2e-session')
    expect(write2.ok).toBe(true)

    const read = await service.file({ action: 'read', project: 'shop/site', branch: 'agent', path: '/notes.md' }, 'e2e-session')
    expect(read.ok).toBe(true)
    expect(read.data?.text).toBe('# notes\nv2\n')

    const fileHistory = await service.file({ action: 'history', project: 'shop/site', branch: 'agent', path: '/notes.md' }, 'e2e-session')
    expect(fileHistory.ok).toBe(true)
    const fileHistoryItems = (fileHistory.data?.items ?? []) as Array<Record<string, unknown>>
    expect(fileHistoryItems.some(item => item.message === 'update notes')).toBe(true)
    expect(fileHistoryItems.some(item => item.message === 'add notes')).toBe(true)

    const commits = await service.history({ action: 'commits', project: 'shop/site', branch: 'agent', limit: 20 }, 'e2e-session')
    expect(commits.ok).toBe(true)
    const commitItems = (commits.data?.items ?? []) as Array<Record<string, unknown>>
    expect(commitItems.some(item => item.message === 'add notes' && item.caller === 'agent:e2e-session')).toBe(true)
    expect(commitItems.some(item => item.message === 'update notes' && item.caller === 'agent:e2e-session')).toBe(true)

    const diff = await service.history({ action: 'diff', project: 'shop/site', ref: 'agent', from: commit1, limit: 20 }, 'e2e-session')
    expect(diff.ok).toBe(true)
    const diffItems = (diff.data?.items ?? []) as Array<Record<string, unknown>>
    expect(diffItems.some(item => item.path === '/notes.md')).toBe(true)

    const checkpointState = { step: 3, plan: ['read', 'write', 'verify'], done: false }
    const saved = await service.checkpoint({
      action: 'save', project: 'shop/site', branch: 'agent', agentId: 'worker-1', label: 'v1', state: checkpointState, message: 'checkpoint v1',
    }, 'e2e-session')
    expect(saved.ok).toBe(true)
    expect(saved.data?.path).toBe('/.agentos/agents/worker-1/state.json')
    expect(saved.data?.checkpointPath).toBe('/.agentos/agents/worker-1/checkpoints/v1.json')
    expect(asString(saved.data?.commit)).toMatch(/^[0-9a-f]{8,66}$/u)

    const restored = await service.checkpoint({
      action: 'restore', project: 'shop/site', branch: 'agent', agentId: 'worker-1',
    }, 'e2e-session')
    expect(restored.ok).toBe(true)
    expect(restored.data?.state).toEqual(checkpointState)

    const restoredLabel = await service.checkpoint({
      action: 'restore', project: 'shop/site', branch: 'agent', agentId: 'worker-1', label: 'v1',
    }, 'e2e-session')
    expect(restoredLabel.ok).toBe(true)
    expect(restoredLabel.data?.state).toEqual(checkpointState)

    const checkpointList = await service.checkpoint({
      action: 'list', project: 'shop/site', branch: 'agent', agentId: 'worker-1',
    }, 'e2e-session')
    expect(checkpointList.ok).toBe(true)
    const checkpoints = (checkpointList.data?.checkpoints ?? []) as Array<Record<string, unknown>>
    expect(checkpoints.some(item => asString(item.path).endsWith('/checkpoints/v1.json'))).toBe(true)
    expect(Array.isArray(checkpointList.data?.stateHistory)).toBe(true)

    const stateCommit = await service.history({
      action: 'commits', project: 'shop/site', branch: 'agent', limit: 20,
    }, 'e2e-session')
    const stateCommitItems = (stateCommit.data?.items ?? []) as Array<Record<string, unknown>>
    expect(stateCommitItems.some(item => item.message === 'checkpoint v1')).toBe(true)
    expect(readFileSync(join(projectDir, 'README.md'), 'utf8')).toBe('# site\n')
  })
})
