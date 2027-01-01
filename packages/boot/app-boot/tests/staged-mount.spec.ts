import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import {
  boot,
  classifyStagedMountTier,
  createStagedMountPlan,
  DEFAULT_AUXILIARY_ENTRY_IDS,
  DEFAULT_MAIN_ENTRY_IDS,
  DEFAULT_STAGED_MOUNT_DELAYS,
  getStagedPluginMount,
  mountRootInclude,
  resolveStagedMountOptions,
  type StagedMountOptions,
} from '../src/index.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  Reflect.deleteProperty(globalThis, '__stagedTestEvents')
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-staged-mount-'))
  tempDirs.push(dir)
  return dir
}

function writePlugin(dir: string, file: string, tag: string, extra = ''): string {
  writeFileSync(join(dir, file), `export function apply(ctx) { (globalThis.__stagedTestEvents ??= []).push('${tag}'); ${extra} }\n`)
  return `./${file}`
}

function row(id: string, name: string, extra = ''): string {
  return `- id: ${id}\n  name: '${name}'\n${extra}`
}

describe('staged mount options and delays', () => {
  it('pins the five default delays from staged start', () => {
    expect(DEFAULT_STAGED_MOUNT_DELAYS).toEqual({
      builtinDelayMs: 5000,
      experimentalDelayMs: 15000,
      thirdPartyDelayMs: 30000,
      auxiliaryDelayMs: 100000,
    })
  })

  it('resolves defaults and merges main, auxiliary, required and tier override ids', () => {
    const resolved = resolveStagedMountOptions({
      builtinDelayMs: 10,
      auxiliaryIds: ['extra-aux'],
      mainIds: ['extra-main'],
      tierIds: { main: ['tier-main'] },
      officialRowIds: new Set(['official-row']),
      requiredIds: new Set(['required-row']),
    })
    expect(resolved.builtinDelayMs).toBe(10)
    expect(resolved.experimentalDelayMs).toBe(15000)
    expect(resolved.thirdPartyDelayMs).toBe(30000)
    expect(resolved.auxiliaryDelayMs).toBe(100000)
    expect(resolved.mainIds.has('agent-loop')).toBe(true)
    expect(resolved.mainIds.has('extra-main')).toBe(true)
    expect(resolved.mainIds.has('required-row')).toBe(true)
    expect(resolved.mainIds.has('tier-main')).toBe(true)
    expect(resolved.auxiliaryIds.has('model-router')).toBe(true)
    expect(resolved.auxiliaryIds.has('extra-aux')).toBe(true)
    expect(resolved.tierIds['third-party']).toEqual([])
    expect(resolved.officialRowIds?.has('official-row')).toBe(true)
  })

  it('rejects negative or non-finite delay values', () => {
    expect(() => resolveStagedMountOptions({ auxiliaryDelayMs: -1 })).toThrow(/auxiliaryDelayMs/)
    expect(() => resolveStagedMountOptions({ builtinDelayMs: Number.NaN })).toThrow(/builtinDelayMs/)
  })
})

describe('staged mount tier classification and planning', () => {
  const options = resolveStagedMountOptions({})

  it('places main plugins in main, auxiliary modules in auxiliary, and official remainder in builtin', () => {
    expect(DEFAULT_MAIN_ENTRY_IDS).toContain('agent-loop')
    expect(DEFAULT_AUXILIARY_ENTRY_IDS).toEqual(['model-router', 'skill-learning', 'execution-broker', 'agentos'])
    expect(classifyStagedMountTier({ id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop' }, options)).toBe('main')
    for (const id of ['model-router', 'skill-learning', 'execution-broker', 'agentos']) {
      expect(classifyStagedMountTier({ id, name: '@deepseek-ai/dsh-base' }, options)).toBe('auxiliary')
    }
    expect(classifyStagedMountTier({ id: 'custom-router', name: '@deepseek-ai/dsh-model-router' }, options)).toBe('auxiliary')
    expect(classifyStagedMountTier({ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }, options)).toBe('builtin')
  })

  it('classifies experimental, third-party and local rows with explicit overrides winning', () => {
    expect(classifyStagedMountTier({ id: 'search-exp', name: '@deepseek-ai/dsh-experimental-session-search' }, options)).toBe('experimental')
    expect(classifyStagedMountTier({ id: 'future-exp', name: '@deepseek-ai/dsh-experimental-future' }, options)).toBe('experimental')
    expect(classifyStagedMountTier({ id: 'fang', name: '@twinsearth/fang-dsh-plugin' }, options)).toBe('third-party')
    expect(classifyStagedMountTier({ id: 'local', name: './local.mjs' }, options)).toBe('third-party')
    const withOfficial = resolveStagedMountOptions({ officialRowIds: new Set(['official-local']) })
    expect(classifyStagedMountTier({ id: 'official-local', name: './official.mjs' }, withOfficial)).toBe('builtin')
    expect(classifyStagedMountTier({ id: 'other-official', name: '@deepseek-ai/dsh-compaction-basic' }, withOfficial)).toBe('third-party')
    const override = resolveStagedMountOptions({
      tierIds: { 'third-party': ['agent-loop'], builtin: ['model-router'] },
    })
    expect(classifyStagedMountTier({ id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop' }, override)).toBe('third-party')
    expect(classifyStagedMountTier({ id: 'model-router', name: '@deepseek-ai/dsh-model-router' }, override)).toBe('builtin')
  })

  it('plans deferred ids while skipping group containers and statically disabled rows', () => {
    const plan = createStagedMountPlan([
      { id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop' },
      { id: 'model-router', name: '@deepseek-ai/dsh-model-router' },
      { id: 'off-builtin', name: '@deepseek-ai/dsh-compaction-basic', disabled: true },
      {
        id: 'grp', name: 'cordis:group', group: true, config: [
          { id: 'nested-builtin', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'nested-exp', name: '@deepseek-ai/dsh-experimental-session-search' },
          { id: 'nested-third', name: '@twinsearth/fang-dsh-plugin' },
        ],
      },
    ], options)
    expect(plan).toEqual({
      builtinIds: ['nested-builtin'],
      experimentalIds: ['nested-exp'],
      thirdPartyIds: ['nested-third'],
      auxiliaryIds: ['model-router'],
    })
  })
})

describe('staged mount runtime lifecycle', () => {
  it('mounts main rows at 0s and releases deferred tiers on schedule without writing disk', async () => {
    const dir = tempDir()
    const mainName = writePlugin(dir, 'main.mjs', 'main')
    const builtinName = writePlugin(dir, 'builtin.mjs', 'builtin')
    const expName = writePlugin(dir, 'exp.mjs', 'experimental')
    const thirdName = writePlugin(dir, 'third.mjs', 'third-party')
    const auxName = writePlugin(dir, 'aux.mjs', 'auxiliary')
    const yml = [
      row('m-row', mainName), row('b-row', builtinName), row('e-row', expName),
      row('tp-row', thirdName), row('aux-row', auxName),
    ].join('')
    const configPath = join(dir, 'cordis.yml')
    writeFileSync(configPath, yml)

    const options: StagedMountOptions = {
      builtinDelayMs: 40, experimentalDelayMs: 90, thirdPartyDelayMs: 140, auxiliaryDelayMs: 200,
      mainIds: ['m-row'],
      tierIds: { builtin: ['b-row'], experimental: ['e-row'], 'third-party': ['tp-row'] },
      auxiliaryIds: ['aux-row'],
    }
    const ctx = await boot('dsh-staged-test', configPath, [], undefined, undefined, options)
    try {
      const mount = getStagedPluginMount(ctx)
      expect(mount).toBeDefined()
      const statusAtBoot = mount?.status()
      expect(statusAtBoot?.state).toBe('running')
      expect(statusAtBoot?.releasedTiers).toEqual(['main'])
      expect([...(statusAtBoot?.pendingIds ?? [])].sort()).toEqual(['aux-row', 'b-row', 'e-row', 'tp-row'])
      const orderAtBoot = [...(globalThis as { __stagedTestEvents?: string[] }).__stagedTestEvents ?? []]
      expect(orderAtBoot).toEqual(['main'])
      // The temporary gates live only in memory: cordis.yml never gained disabled fields.
      expect(readFileSync(configPath, 'utf8')).toBe(yml)

      const finalStatus = await mount?.whenDone()
      expect(finalStatus?.state).toBe('completed')
      expect(finalStatus?.releasedTiers).toEqual(['main', 'builtin', 'experimental', 'third-party', 'auxiliary'])
      expect(finalStatus?.pendingIds).toEqual([])
      expect(finalStatus?.failures).toEqual([])
      const orderAfter = (globalThis as { __stagedTestEvents?: string[] }).__stagedTestEvents ?? []
      expect(orderAfter).toEqual(['main', 'builtin', 'experimental', 'third-party', 'auxiliary'])
      expect(readFileSync(configPath, 'utf8')).toBe(yml)
    } finally {
      await ctx.fiber.dispose()
    }
    expect(getStagedPluginMount(ctx)).toBeUndefined()
  }, 10_000)

  it('releaseAll aborts pending sleeps immediately and preserves original !!js disabled expressions', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'off.mjs'), 'export function apply() {}\n')
    writeFileSync(join(dir, 'next.mjs'), 'export function apply() {}\n')
    const yml = '- id: off-row\n  name: ./off.mjs\n  disabled: true\n- id: cond-row\n  name: ./next.mjs\n  disabled: !!js "false"\n'
    const configPath = join(dir, 'cordis.yml')
    writeFileSync(configPath, yml)
    const ctx = await boot('dsh-staged-release-all', configPath, [], undefined, undefined, {
      builtinDelayMs: 60_000, auxiliaryDelayMs: 60_000,
      tierIds: { builtin: ['cond-row'] },
    })
    try {
      const mount = getStagedPluginMount(ctx)
      expect(mount).toBeDefined()
      // Statically disabled `off-row` never received a gate.
      expect(mount?.status().pendingIds).toEqual(['cond-row'])
      const status = await mount?.releaseAll()
      expect(status?.state).toBe('completed')
      expect(status?.releasedTiers).toEqual(['main', 'builtin', 'experimental', 'third-party', 'auxiliary'])
      const condEntry = [...ctx.loader.entries()].find(entry => entry.options.id === 'cond-row')
      expect(condEntry?.disabled).toBe(false)
      expect(condEntry?.options.disabled).toMatchObject({ __jsExpr: 'false' })
      expect(readFileSync(configPath, 'utf8')).toBe(yml)
      // Repeated releaseAll calls share the settled result.
      await expect(mount?.releaseAll()).resolves.toMatchObject({ state: 'completed' })
    } finally {
      await ctx.fiber.dispose()
    }
  }, 10_000)

  it('records deferred plugin failures without failing boot or blocking completion', async () => {
    const dir = tempDir()
    const failName = writePlugin(dir, 'fails.mjs', 'fails', "throw new Error('deferred boom')")
    writeFileSync(join(dir, 'cordis.yml'), row('b-fail', failName))
    const ctx = await boot('dsh-staged-fail', join(dir, 'cordis.yml'), [], undefined, undefined, {
      builtinDelayMs: 30,
      tierIds: { builtin: ['b-fail'] },
    })
    try {
      const status = await getStagedPluginMount(ctx)?.whenDone()
      expect(status?.state).toBe('completed')
      expect(status?.failures.map(item => item.id)).toContain('b-fail')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 10_000)

  it('keeps pending gates on bare config-reload events and disposes cleanly', async () => {
    const dir = tempDir()
    const bName = writePlugin(dir, 'b.mjs', 'b')
    writeFileSync(join(dir, 'cordis.yml'), row('ext-b', bName))
    const ctx: Context = await boot('dsh-staged-reload', join(dir, 'cordis.yml'), [], undefined, undefined, {
      builtinDelayMs: 60_000,
      tierIds: { builtin: ['ext-b'] },
    })
    const mount = getStagedPluginMount(ctx)
    expect(mount?.status().pendingIds).toEqual(['ext-b'])
    // A bare event never applied new Include patches, so remaining tiers stay gated.
    ctx.emit('app-boot/config-reload')
    expect(mount?.status()).toMatchObject({ state: 'running', pendingIds: ['ext-b'] })

    // Disposing a still-pending controller marks it disposed and resolves whenDone.
    const ctx2 = await boot('dsh-staged-dispose', join(dir, 'cordis.yml'), [], undefined, undefined, {
      builtinDelayMs: 60_000,
      tierIds: { builtin: ['ext-b'] },
    })
    const mount2 = getStagedPluginMount(ctx2)
    await ctx2.fiber.dispose()
    await expect(mount2?.whenDone()).resolves.toMatchObject({ state: 'disposed' })
  }, 10_000)

  it('preserves pending tiers across recomposeProfile and later releases onto new base patches', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'keep.mjs'), 'export function apply(ctx) { ctx.provide("probeKeep", true); }\n')
    writeFileSync(join(dir, 'b.mjs'), 'export function apply(ctx, config) { ctx.provide("probeB", { v: config?.bValue }); }\n')
    writeFileSync(join(dir, 'aux.mjs'), 'export function apply(ctx) { ctx.provide("probeAux", true); }\n')
    writeFileSync(join(dir, 'b2.mjs'), 'export function apply(ctx) { ctx.provide("probeB2", true); }\n')
    const configPath = join(dir, 'cordis.yml')
    const initialYml = [
      row('ext-main', './keep.mjs'),
      row('ext-b', './b.mjs', '  config:\n    bValue: first\n'),
      row('ext-aux', './aux.mjs'),
    ].join('')
    writeFileSync(configPath, initialYml)

    const ctx: Context = await boot('dsh-staged-recompose', configPath, [], undefined, undefined, {
      builtinDelayMs: 60_000,
      auxiliaryDelayMs: 120_000,
      mainIds: ['ext-main'],
      tierIds: { builtin: ['ext-b', 'ext-b2'] },
      auxiliaryIds: ['ext-aux'],
    })
    try {
      const mount = getStagedPluginMount(ctx)
      expect([...(mount?.status().pendingIds ?? [])].sort()).toEqual(['ext-aux', 'ext-b'])
      const isDisabled = (id: string) => [...ctx.loader.entries()].find(e => e.options.id === id)?.disabled
      expect(isDisabled('ext-b')).toBe(true)
      expect(isDisabled('ext-aux')).toBe(true)
      expect(ctx.get('probeB')).toBeUndefined()

      // External reload edits ext-b config, disables ext-aux, and inserts ext-b2 into builtin.
      const patches: PatchOptions[] = [
        { id: 'ext-b', config: { bValue: 'recomposed' } },
        { id: 'ext-aux', disabled: true },
        { insert: [{ id: 'ext-b2', name: pathToFileURL(join(dir, 'b2.mjs')).href }] },
      ]
      const { recomposeProfile } = await import('../src/index.ts')
      await recomposeProfile(ctx, patches, 'dsh-staged-test')

      expect(mount?.status().state).toBe('running')
      expect([...(mount?.status().pendingIds ?? [])].sort()).toEqual(['ext-b', 'ext-b2'])
      expect(isDisabled('ext-b')).toBe(true)
      expect(isDisabled('ext-b2')).toBe(true)
      expect(isDisabled('ext-aux')).toBe(true)

      // Later tier release applies remaining gates removal onto the NEW base patches:
      // new ext-b config survives, new row mounts, and user's ext-aux disabled stays off.
      const status = await mount!.releaseAll()
      expect(status.state).toBe('completed')
      expect(isDisabled('ext-b')).toBe(false)
      expect(isDisabled('ext-b2')).toBe(false)
      expect(isDisabled('ext-aux')).toBe(true)
      expect(ctx.get('probeB')).toEqual({ v: 'recomposed' })
      expect(ctx.get('probeB2')).toBe(true)
      expect(ctx.get('probeAux')).toBeUndefined()
      expect(readFileSync(configPath, 'utf8')).toBe(initialYml)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 10_000)

  it('leaves mountRootInclude un-staged by default', async () => {
    const dir = tempDir()
    const bName = writePlugin(dir, 'plain.mjs', 'plain')
    writeFileSync(join(dir, 'cordis.yml'), row('plain-row', bName))
    const ctx = new Context()
    try {
      const { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader')
      await ctx.plugin(Loader)
      const entry = await mountRootInclude(ctx, join(dir, 'cordis.yml'))
      expect(entry).toBeDefined()
      expect(getStagedPluginMount(ctx)).toBeUndefined()
      await ctx.get('loader')?.await()
      const loaded = [...ctx.loader.entries()].find(e => e.options.id === 'plain-row')
      expect(loaded?.disabled).toBe(false)
      await ctx.fiber.dispose()
    } catch (error) {
      await ctx.fiber.dispose()
      throw error
    }
  })

  it('honors DSH_STAGED_MOUNT=0 opt-out when stagedMount argument is omitted', async () => {
    vi.stubEnv('DSH_STAGED_MOUNT', '0')
    try {
      const dir = tempDir()
      const bName = writePlugin(dir, 'env-off.mjs', 'env-off')
      writeFileSync(join(dir, 'cordis.yml'), row('env-row', bName))
      const ctx = await boot('dsh-staged-env', join(dir, 'cordis.yml'))
      try {
        expect(getStagedPluginMount(ctx)).toBeUndefined()
        const loaded = [...ctx.loader.entries()].find(e => e.options.id === 'env-row')
        expect(loaded?.disabled).toBe(false)
      } finally {
        await ctx.fiber.dispose()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
