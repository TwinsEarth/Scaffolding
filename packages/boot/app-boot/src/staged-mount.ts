/**
 * Staged profile plugin mounting: hold non-main Loader rows behind temporary
 * in-memory `disabled: true` patches on the root Include and release them in
 * five tiers measured from staged start (main 0s, built-in 5s, experimental 15s,
 * third-party 30s, auxiliary modules & plugins 100s). Removing a tier's gate
 * restores that row's original `disabled` expression from the prepared profile
 * patches; `cordis.yml` and `cordis.patch.yml` are never written by the gates.
 * @module @deepseek-ai/dsh-app-boot/staged-mount
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type Include from '@deepseek-ai/cordis-plugin-include'
import { applyEntryPatches, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'

/** Value mirror for Cordis's const enum (`FIBER_FAILED`), aligned with `index.ts`. */
const FIBER_FAILED = 3 as FiberState.FAILED

/** Staged mounting tiers in release order. */
export type StagedMountTier = 'main' | 'builtin' | 'experimental' | 'third-party' | 'auxiliary'

/** Default staged mounting delays from staged start, in milliseconds. */
export interface StagedMountDelays {
  /** Delay before built-in rows are released (default 5000). */
  readonly builtinDelayMs: number
  /** Delay before experimental rows are released (default 15000). */
  readonly experimentalDelayMs: number
  /** Delay before third-party rows are released (default 30000). */
  readonly thirdPartyDelayMs: number
  /** Delay before auxiliary modules & plugins are released (default 100000). */
  readonly auxiliaryDelayMs: number
}

/** Default delay values: main 0s, built-in 5s, experimental 15s, third-party 30s, auxiliary 100s. */
export const DEFAULT_STAGED_MOUNT_DELAYS: StagedMountDelays = Object.freeze({
  builtinDelayMs: 5_000,
  experimentalDelayMs: 15_000,
  thirdPartyDelayMs: 30_000,
  auxiliaryDelayMs: 100_000,
})

/** Options for staged plugin mounting on a profile boot. */
export interface StagedMountOptions {
  /** Delay before built-in rows are released, in milliseconds (default 5000). */
  readonly builtinDelayMs?: number
  /** Delay before experimental rows are released, in milliseconds (default 15000). */
  readonly experimentalDelayMs?: number
  /** Delay before third-party rows are released, in milliseconds (default 30000). */
  readonly thirdPartyDelayMs?: number
  /** Delay before auxiliary modules & plugins are released, in milliseconds (default 100000). */
  readonly auxiliaryDelayMs?: number
  /** Extra row ids released immediately in the main tier (merged with {@link DEFAULT_MAIN_ENTRY_IDS}). */
  readonly mainIds?: readonly string[]
  /** Extra row ids placed in the 100s auxiliary tier (merged with {@link DEFAULT_AUXILIARY_ENTRY_IDS}). */
  readonly auxiliaryIds?: readonly string[]
  /** Explicit row id overrides per tier; override ids win over inferred tier membership. */
  readonly tierIds?: Readonly<Partial<Record<StagedMountTier, readonly string[]>>>
  /** Row ids owned by official bundle layers (used to classify local file specifiers). */
  readonly officialRowIds?: ReadonlySet<string>
  /** Internal override for required startup entry ids (forced into the main tier). */
  readonly requiredIds?: ReadonlySet<string>
}

/** Resolved staged mounting configuration after defaults are applied. */
export interface ResolvedStagedMountOptions extends StagedMountDelays {
  /** Complete main-tier row id set (includes required startup ids). */
  readonly mainIds: ReadonlySet<string>
  /** Complete default auxiliary row id set before explicit overrides. */
  readonly auxiliaryIds: ReadonlySet<string>
  /** Explicit tier overrides with omitted tiers resolved to empty lists. */
  readonly tierIds: Readonly<Record<StagedMountTier, readonly string[]>>
  /** Official bundle row ids, when supplied by the launcher. */
  readonly officialRowIds?: ReadonlySet<string>
}

/** Read-only status snapshot of a staged mount run. */
export interface StagedMountStatus {
  /** Current lifecycle state of the staged mount controller. */
  readonly state: 'running' | 'completed' | 'disposed'
  /** Tiers already released, in release order (`main` is always first). */
  readonly releasedTiers: readonly StagedMountTier[]
  /** Local row ids still held behind a temporary `disabled: true` gate. */
  readonly pendingIds: readonly string[]
  /** Per-tier activation failures observed after release (never thrown by the controller). */
  readonly failures: readonly { readonly tier: StagedMountTier; readonly id: string }[]
}

/** Handle to a boot's staged mount run, obtained via {@link getStagedPluginMount}. */
export interface StagedPluginMount {
  /** Return a point-in-time status snapshot. */
  readonly status: () => StagedMountStatus
  /** Resolve once every deferred stage has released (or after releaseAll() or disposal). */
  readonly whenDone: () => Promise<StagedMountStatus>
  /** Immediately release every remaining gated row and resolve once the Loader settles. */
  readonly releaseAll: () => Promise<StagedMountStatus>
}

/**
 * Row ids that mount immediately at 0s so transport, core agent loop, credentials,
 * tools, hot-reload and required startup surfaces are available before any batch.
 */
export const DEFAULT_MAIN_ENTRY_IDS: readonly string[] = Object.freeze([
  'timer', 'hmr', 'llm', 'deepseek-llm-api-extensions', 'session', 'session-log-deepseek',
  'typert', 'typert-loader', 'typert-gateway', 'remote-access', 'ptc-runtime',
  'agent', 'agent-default-model', 'agent-loop', 'agent-preset-registry',
  'settings', 'config-editor', 'authorization', 'deepseek-account', 'deepseek-auth', 'credentials',
  'tools', 'tool-registry-native', 'tool-registry-ptc', 'system-prompt',
  'storage', 'storage-json', 'storage-domain', 'jobs', 'subprocess', 'sandbox', 'sandbox-policy',
  'shell-env', 'bash-sandbox', 'pwsh-sandbox', 'fs-sandbox',
  'working-directory', 'working-directory-context', 'session-environment',
  'session-persistence-jsonl', 'session-data-persisted',
  'session-projection', 'session-projection-cache', 'permission', 'approval', 'user-questions',
  'web-startup', 'webserver', 'web-runtime', 'connection', 'authentication-token', 'modules',
  'client-hmr', 'headless-runner', 'acp', 'sdk-jsonrpc-server',
])

/**
 * Default auxiliary-tier row ids (副模块&插件, released at 100s):
 * `model-router`, `skill-learning`, `execution-broker`, plus the `agentos` host
 * row that mounts the `memoryRuntime` bridge (`featureMemoryRuntime`).
 */
export const DEFAULT_AUXILIARY_ENTRY_IDS: readonly string[] = Object.freeze([
  'model-router', 'skill-learning', 'execution-broker', 'agentos',
])

/** Package names that belong to the 100s auxiliary tier regardless of custom row id. */
export const DEFAULT_AUXILIARY_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-model-router',
  '@deepseek-ai/dsh-skill-learning',
  '@deepseek-ai/dsh-execution-broker',
  '@deepseek-ai/dsh-agentos',
])

/** Package names defined under `packages/experimental/*`, treated as experimental rows (15s). */
export const STAGED_EXPERIMENTAL_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-experimental-api-speech-to-text',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-runtime',
  '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  '@deepseek-ai/dsh-experimental-claude-code-mods',
  '@deepseek-ai/dsh-experimental-client-ui-claude-code-mods',
  '@deepseek-ai/dsh-client-ui-connectors',
  '@deepseek-ai/dsh-experimental-client-ui-cot-translation',
  '@deepseek-ai/dsh-client-ui-exec-host',
  '@deepseek-ai/dsh-experimental-client-ui-forge',
  '@deepseek-ai/dsh-client-ui-im-connector',
  '@deepseek-ai/dsh-client-ui-office-frame-forwarding',
  '@deepseek-ai/dsh-client-ui-read-aloud',
  '@deepseek-ai/dsh-client-ui-sidechat',
  '@deepseek-ai/dsh-client-ui-slot-inspector',
  '@deepseek-ai/dsh-experimental-client-ui-stats',
  '@deepseek-ai/dsh-experimental-client-ui-voice-input',
  '@deepseek-ai/dsh-client-ui-worktree',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
  '@deepseek-ai/dsh-experimental-cot-translation-bundle',
  '@deepseek-ai/dsh-exec-host',
  '@deepseek-ai/dsh-exec-host-local',
  '@deepseek-ai/dsh-exec-host-policy',
  '@deepseek-ai/dsh-exec-host-ssh',
  '@deepseek-ai/dsh-exec-host-ssh-config',
  '@deepseek-ai/dsh-experimental-forge',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-experimental-forge-github',
  '@deepseek-ai/dsh-forge-gitlab',
  '@deepseek-ai/dsh-experimental-forge-session',
  '@deepseek-ai/dsh-hook-protocol',
  '@deepseek-ai/dsh-hooks-claude-code',
  '@deepseek-ai/dsh-hooks-codex',
  '@deepseek-ai/dsh-im',
  '@deepseek-ai/dsh-im-bundle',
  '@deepseek-ai/dsh-im-connector',
  '@deepseek-ai/dsh-im-connector-lark',
  '@deepseek-ai/dsh-im-connector-qq',
  '@deepseek-ai/dsh-im-session-commands',
  '@deepseek-ai/dsh-im-telegram-store',
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-experimental-liveshare-protocol',
  '@deepseek-ai/dsh-llm-mock',
  '@deepseek-ai/dsh-office-frame-forwarding-bundle',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-read-aloud',
  '@deepseek-ai/dsh-read-aloud-bundle',
  '@deepseek-ai/dsh-sandbox-policy-git',
  '@deepseek-ai/dsh-session-auto-resume',
  '@deepseek-ai/dsh-experimental-session-inspector',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-session-title-all-prompts-llm',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-skill-badge',
  '@deepseek-ai/dsh-experimental-speech-to-text',
  '@deepseek-ai/dsh-speech-to-text-deepseek',
  '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
  '@deepseek-ai/dsh-experimental-subagent-oar',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-terminal-panel',
  '@deepseek-ai/dsh-text-to-speech',
  '@deepseek-ai/dsh-text-to-speech-deepseek',
  '@deepseek-ai/dsh-timeline',
  '@deepseek-ai/dsh-experimental-tool-subagent-oar',
  '@deepseek-ai/dsh-tool-terminal',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-experimental-translator',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-webhook',
  '@deepseek-ai/dsh-webhook-github',
  '@deepseek-ai/dsh-experimental-webworker-packer',
  '@deepseek-ai/dsh-experimental-webworker-runtime',
  '@deepseek-ai/dsh-experimental-worktree',
])

const TIER_ORDER: readonly StagedMountTier[] = ['main', 'builtin', 'experimental', 'third-party', 'auxiliary']
const DEFERRED_TIERS = ['builtin', 'experimental', 'third-party', 'auxiliary'] as const
type DeferredTier = (typeof DEFERRED_TIERS)[number]

const stagedMounts = new WeakMap<Context, StagedPluginMount>()
const stagedControllers = new WeakMap<Context, StagedMountController>()
const stagedStarters = new WeakMap<Context, () => void>()

/**
 * Look up the staged mount handle for a root context returned by `boot()`.
 * @param ctx - root context returned by `boot()`.
 * @returns the staged mount handle, or `undefined` when staged mounting was not active.
 */
export function getStagedPluginMount(ctx: Context): StagedPluginMount | undefined {
  return stagedMounts.get(ctx)
}

/**
 * Start scheduling deferred tiers for a root context whose staged controller was
 * bound during `mountRootInclude`. Called by `boot()` after main-tier startup audit.
 * @param ctx - root context passed to `mountRootInclude`.
 * @internal
 */
export function startStagedPluginMount(ctx: Context): void {
  const start = stagedStarters.get(ctx)
  stagedStarters.delete(ctx)
  start?.()
}

function nonNegativeDelay(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) throw new Error(`staged mount ${label} must be a non-negative finite number`)
  return value
}

/**
 * Resolve staged mount options against defaults and validate non-negative delays.
 * @param options - partial staged mount options.
 * @returns fully resolved options.
 */
export function resolveStagedMountOptions(options: StagedMountOptions): ResolvedStagedMountOptions {
  const tierIds: Record<StagedMountTier, readonly string[]> = {
    main: options.tierIds?.main ?? [],
    builtin: options.tierIds?.builtin ?? [],
    experimental: options.tierIds?.experimental ?? [],
    'third-party': options.tierIds?.['third-party'] ?? [],
    auxiliary: options.tierIds?.auxiliary ?? [],
  }
  const resolved: ResolvedStagedMountOptions = {
    builtinDelayMs: nonNegativeDelay(options.builtinDelayMs, DEFAULT_STAGED_MOUNT_DELAYS.builtinDelayMs, 'builtinDelayMs'),
    experimentalDelayMs: nonNegativeDelay(options.experimentalDelayMs, DEFAULT_STAGED_MOUNT_DELAYS.experimentalDelayMs, 'experimentalDelayMs'),
    thirdPartyDelayMs: nonNegativeDelay(options.thirdPartyDelayMs, DEFAULT_STAGED_MOUNT_DELAYS.thirdPartyDelayMs, 'thirdPartyDelayMs'),
    auxiliaryDelayMs: nonNegativeDelay(options.auxiliaryDelayMs, DEFAULT_STAGED_MOUNT_DELAYS.auxiliaryDelayMs, 'auxiliaryDelayMs'),
    mainIds: new Set([...DEFAULT_MAIN_ENTRY_IDS, ...(options.mainIds ?? []), ...(options.requiredIds ?? []), ...tierIds.main]),
    auxiliaryIds: new Set([...DEFAULT_AUXILIARY_ENTRY_IDS, ...(options.auxiliaryIds ?? [])]),
    tierIds,
  }
  return options.officialRowIds === undefined ? resolved : { ...resolved, officialRowIds: options.officialRowIds }
}

function packageNameOf(specifier: string): string {
  if (!specifier.startsWith('@')) return specifier.split('/')[0] ?? specifier
  const parts = specifier.split('/')
  return `${parts[0]}/${parts[1] ?? ''}`
}

function isGroupRow(row: Pick<EntryOptions, 'group' | 'name' | 'config'>): boolean {
  if (row.group) return true
  return (row.name === 'cordis:group' || row.name === '@deepseek-ai/cordis-plugin-group') && Array.isArray(row.config)
}

function isLocalSpecifier(name: string): boolean {
  return name.startsWith('.') || name.startsWith('/') || name.startsWith('file:')
}

function explicitTierOf(options: ResolvedStagedMountOptions, id: string): StagedMountTier | undefined {
  for (const tier of TIER_ORDER) {
    if (options.tierIds[tier].includes(id)) return tier
  }
  return undefined
}

/**
 * Classify a leaf Loader row into its staged mounting tier.
 * Precedence: explicit `tierIds` override → `main` → `auxiliary` (the four
 * default-bundled capability modules) → `experimental` → `third-party` → `builtin`.
 * @param row - row identity and package specifier (`id` and `name`).
 * @param options - resolved staged mounting options.
 * @returns the tier that releases this row.
 */
export function classifyStagedMountTier(
  row: Pick<EntryOptions, 'id' | 'name'>,
  options: ResolvedStagedMountOptions,
): StagedMountTier {
  const override = explicitTierOf(options, row.id)
  if (override !== undefined) return override
  if (options.mainIds.has(row.id)) return 'main'
  if (options.auxiliaryIds.has(row.id)) return 'auxiliary'
  const name = row.name
  const pkg = packageNameOf(name)
  if (DEFAULT_AUXILIARY_PACKAGE_NAMES.has(pkg)) return 'auxiliary'
  const isOfficialName = name.startsWith('@deepseek-ai/') || name.startsWith('cordis:')
  if (STAGED_EXPERIMENTAL_PACKAGE_NAMES.has(pkg) || pkg.startsWith('@deepseek-ai/dsh-experimental-')) return 'experimental'
  if (isLocalSpecifier(name)) {
    if (options.officialRowIds !== undefined && options.officialRowIds.has(row.id)) return 'builtin'
    return 'third-party'
  }
  if (!isOfficialName) return 'third-party'
  if (options.officialRowIds !== undefined && !options.officialRowIds.has(row.id)) return 'third-party'
  return 'builtin'
}

/** Plan of which leaf row ids belong to each deferred stage. */
export interface StagedMountPlan {
  /** Leaf row ids released after `builtinDelayMs`. */
  readonly builtinIds: readonly string[]
  /** Leaf row ids released after `experimentalDelayMs`. */
  readonly experimentalIds: readonly string[]
  /** Leaf row ids released after `thirdPartyDelayMs`. */
  readonly thirdPartyIds: readonly string[]
  /** Leaf row ids released after `auxiliaryDelayMs`. */
  readonly auxiliaryIds: readonly string[]
}

function collectDeferredIds(
  rows: readonly EntryOptions[],
  options: ResolvedStagedMountOptions,
  visit: (id: string, tier: DeferredTier) => void,
): void {
  for (const row of rows) {
    if (isGroupRow(row)) {
      if (Array.isArray(row.config)) collectDeferredIds(row.config, options, visit)
      continue
    }
    if (typeof row.id !== 'string' || row.id === '' || row.disabled === true) continue
    const tier = classifyStagedMountTier(row, options)
    if (tier !== 'main') visit(row.id, tier)
  }
}

/**
 * Compute deferred stage membership for a composed row list. Group containers
 * and statically disabled rows are never gated; only enabled leaf rows receive gates.
 * @param rows - composed leaf/group entry list.
 * @param options - resolved staged mounting options.
 * @returns plan of ids per deferred stage.
 */
export function createStagedMountPlan(rows: readonly EntryOptions[], options: ResolvedStagedMountOptions): StagedMountPlan {
  const ids: Record<DeferredTier, string[]> = {
    builtin: [],
    experimental: [],
    'third-party': [],
    auxiliary: [],
  }
  collectDeferredIds(rows, options, (id, tier) => { ids[tier].push(id) })
  return {
    builtinIds: ids.builtin,
    experimentalIds: ids.experimental,
    thirdPartyIds: ids['third-party'],
    auxiliaryIds: ids.auxiliary,
  }
}

interface IncludeEntryLike {
  readonly options: EntryOptions
  update: (options: Partial<EntryOptions>) => Promise<void>
}

class StagedMountController implements StagedPluginMount {
  private readonly pendingGates: Set<string>
  private readonly stageReleased = new Set<StagedMountTier>(['main'])
  private readonly failures: Array<{ readonly tier: StagedMountTier; readonly id: string }> = []
  private readonly abortControllers = new Set<AbortController>()
  private readonly donePromise: Promise<StagedMountStatus>
  private resolveDone: (value: StagedMountStatus) => void = () => {}
  private updateChain: Promise<void> = Promise.resolve()
  private disposed = false
  private completed = false
  private releaseAllInFlight: Promise<StagedMountStatus> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly entry: IncludeEntryLike,
    private basePatches: readonly PatchOptions[],
    private plan: StagedMountPlan,
    private readonly options: ResolvedStagedMountOptions,
  ) {
    this.pendingGates = new Set(this.allPlannedIds())
    this.donePromise = new Promise<StagedMountStatus>((resolve) => { this.resolveDone = resolve })
    this.ctx.effect(() => () => {
      this.disposeInternal()
    }, 'staged-plugin-mount: lifecycle')
    stagedMounts.set(ctx, this)
    stagedControllers.set(ctx, this)
  }

  status(): StagedMountStatus {
    let state: StagedMountStatus['state'] = 'running'
    if (this.disposed) state = 'disposed'
    else if (this.completed) state = 'completed'
    return {
      state,
      releasedTiers: TIER_ORDER.filter(tier => this.stageReleased.has(tier)),
      pendingIds: [...this.pendingGates],
      failures: this.failures.map(failure => ({ ...failure })),
    }
  }

  whenDone(): Promise<StagedMountStatus> {
    return this.donePromise
  }

  releaseAll(): Promise<StagedMountStatus> {
    if (this.releaseAllInFlight !== undefined) return this.releaseAllInFlight
    this.releaseAllInFlight = this.runReleaseAll().catch((error: unknown) => {
      this.ctx.logger.warn('staged plugin mount releaseAll failed: %s', error instanceof Error ? error.message : String(error))
      return this.status()
    })
    return this.releaseAllInFlight
  }

  start(): void {
    if (this.disposed || this.completed) return
    for (const tier of DEFERRED_TIERS) this.scheduleTier(tier)
    this.checkComplete()
  }

  private delayOf(tier: DeferredTier): number {
    if (tier === 'builtin') return this.options.builtinDelayMs
    if (tier === 'experimental') return this.options.experimentalDelayMs
    if (tier === 'third-party') return this.options.thirdPartyDelayMs
    return this.options.auxiliaryDelayMs
  }

  private idsOf(tier: DeferredTier): readonly string[] {
    if (tier === 'builtin') return this.plan.builtinIds
    if (tier === 'experimental') return this.plan.experimentalIds
    if (tier === 'third-party') return this.plan.thirdPartyIds
    return this.plan.auxiliaryIds
  }

  private allPlannedIds(): string[] {
    return DEFERRED_TIERS.flatMap(tier => [...this.idsOf(tier)])
  }

  private scheduleTier(tier: DeferredTier): void {
    if (this.idsOf(tier).length === 0) {
      this.markStageReleased(tier)
      return
    }
    void this.runGuarded(async (signal) => {
      const delayMs = this.delayOf(tier)
      if (delayMs > 0) await sleep(delayMs, undefined, { signal, ref: false })
      if (signal.aborted || this.disposed) return
      await this.releaseStageIds(tier)
      this.checkComplete()
    })
  }

  private async runGuarded(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController()
    this.abortControllers.add(controller)
    try {
      await work(controller.signal)
    } catch (error: unknown) {
      const aborted = controller.signal.aborted || this.disposed
      const code = (error as { code?: string } | null)?.code
      if (!aborted && code !== 'ABORT_ERR') {
        this.ctx.logger.warn('staged plugin mount task failed: %s', error instanceof Error ? error.message : String(error))
      }
    } finally {
      this.abortControllers.delete(controller)
    }
  }

  private async releaseStageIds(tier: DeferredTier): Promise<void> {
    const targets = this.idsOf(tier).filter(id => this.pendingGates.has(id))
    if (targets.length > 0) {
      await this.enqueuePatchUpdate(() => {
        for (const id of targets) this.pendingGates.delete(id)
      })
      await this.ctx.get('loader')?.await()
      if (!this.disposed) this.inspectReleased(tier, targets)
    }
    this.markStageReleased(tier)
  }

  private inspectReleased(tier: StagedMountTier, ids: readonly string[]): void {
    const loader = this.ctx.get('loader')
    if (loader === undefined) return
    const idSet = new Set(ids)
    for (const entry of loader.entries()) {
      const localId = entry.options.id
      if (!idSet.has(localId) || entry.disabled) continue
      const fiber = entry.fiber
      if (fiber === undefined || fiber.state === FIBER_FAILED) {
        this.failures.push({ tier, id: localId })
        this.ctx.logger.warn('staged plugin mount: entry %s in %s tier failed to activate', localId, tier)
      }
    }
  }

  private markStageReleased(tier: StagedMountTier): void {
    this.stageReleased.add(tier)
  }

  private checkComplete(): void {
    if (this.disposed || this.completed) return
    if (this.pendingGates.size > 0) return
    for (const tier of DEFERRED_TIERS) {
      if (!this.stageReleased.has(tier)) return
    }
    this.finish()
  }

  private finish(): void {
    if (this.completed) return
    this.completed = true
    this.resolveDone(this.status())
  }

  private applyGatesNow(): Promise<void> {
    const config = this.entry.options.config as Include.Config
    if (this.disposed) return Promise.resolve()
    const gates: PatchOptions[] = [...this.pendingGates].map(id => ({ id, disabled: true }))
    const nextConfig: Include.Config = {
      ...config,
      patches: [...this.basePatches, ...gates],
    }
    return Promise.resolve(this.entry.update({ config: nextConfig }))
  }

  private enqueuePatchUpdate(before?: () => void): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.disposed) return
      before?.()
      await this.applyGatesNow()
    }
    const next = this.updateChain.then(run, run)
    this.updateChain = next.catch(() => {})
    return next
  }

  /**
   * Adopt a recomposed base patch list while keeping unreleased tiers gated.
   * Rows belonging to tiers that already released stay released; rows assigned
   * to still-pending tiers (including newly added ones) stay or become gated
   * until their own timer fires; removed rows leave `pendingGates`.
   * @param fileRows - rows parsed from the root Include file (`cordis.yml`).
   * @param prepared - new base patches prepared for the root Include.
   * @returns the patch list with remaining temporary gates appended.
   */
  recomposePatches(fileRows: readonly EntryOptions[], prepared: PatchOptions[]): PatchOptions[] {
    if (this.disposed || this.completed) return [...prepared]
    const composed = applyEntryPatches(structuredClone([...fileRows]), structuredClone(prepared)).data
    const nextPlan = createStagedMountPlan(composed, this.options)
    this.basePatches = [...prepared]
    this.plan = nextPlan
    const nextPending = new Set<string>()
    for (const tier of DEFERRED_TIERS) {
      if (this.stageReleased.has(tier)) continue
      for (const id of idsOfPlan(nextPlan, tier)) nextPending.add(id)
    }
    this.pendingGates.clear()
    for (const id of nextPending) this.pendingGates.add(id)
    const gates: PatchOptions[] = [...this.pendingGates].map(id => ({ id, disabled: true }))
    return [...this.basePatches, ...gates]
  }

  private async runReleaseAll(): Promise<StagedMountStatus> {
    if (this.disposed) return this.status()
    await this.enqueuePatchUpdate(() => {
      this.pendingGates.clear()
      this.abortPendingSleeps()
    })
    await this.ctx.get('loader')?.await()
    for (const tier of TIER_ORDER) this.markStageReleased(tier)
    this.finish()
    return this.status()
  }

  private abortPendingSleeps(): void {
    for (const controller of this.abortControllers) controller.abort()
    this.abortControllers.clear()
  }

  private disposeInternal(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortPendingSleeps()
    stagedMounts.delete(this.ctx)
    stagedControllers.delete(this.ctx)
    this.finish()
  }
}

/** Internal bundle returned by {@link bindStagedMountToInclude}. */
export interface StagedMountBinding {
  /** Public read-only handle for callers. */
  readonly handle: StagedPluginMount
  /** Starts background tier timers; call after main-tier startup settles. */
  readonly start: () => void
}

/**
 * Compute initial gate patches for staged mounting and return a binder that
 * attaches the lifecycle controller once the root Include entry is created.
 * Pure with respect to disk files: only in-memory Include `patches` are changed.
 * @param ctx - root context whose Loader owns the root Include.
 * @param fileRows - parsed `cordis.yml` rows (`[]` for the empty profile root).
 * @param prepared - prepared profile patches (compatibility-checked base layers).
 * @param options - resolved staged mounting options.
 * @returns initial `patches` array for the root Include config and the post-create binder.
 */
export function prepareStagedMount(
  ctx: Context,
  fileRows: readonly EntryOptions[],
  prepared: PatchOptions[],
  options: ResolvedStagedMountOptions,
): {
  initialPatches: PatchOptions[]
  bind: (entry: Entry) => StagedMountBinding
} {
  const composed = applyEntryPatches([...fileRows], structuredClone(prepared)).data
  const plan = createStagedMountPlan(composed, options)
  const allIds = [...plan.builtinIds, ...plan.experimentalIds, ...plan.thirdPartyIds, ...plan.auxiliaryIds]
  const gates: PatchOptions[] = allIds.map(id => ({ id, disabled: true }))
  const initialPatches: PatchOptions[] = [...prepared, ...gates]
  return {
    initialPatches,
    bind: (entry: Entry) => {
      const controller = new StagedMountController(ctx, entry, prepared, plan, options)
      const handle: StagedPluginMount = {
        status: () => controller.status(),
        whenDone: () => controller.whenDone(),
        releaseAll: () => controller.releaseAll(),
      }
      return {
        handle,
        start: () => { controller.start() },
      }
    },
  }
}

/**
 * Register the controller starter for `boot()` to invoke after startup audit.
 * @param ctx - root context.
 * @param binding - binding returned by `prepareStagedMount(...).bind`.
 * @internal
 */
export function registerStagedMountStarter(ctx: Context, binding: StagedMountBinding): void {
  stagedStarters.set(ctx, binding.start)
}

function idsOfPlan(plan: StagedMountPlan, tier: DeferredTier): readonly string[] {
  if (tier === 'builtin') return plan.builtinIds
  if (tier === 'experimental') return plan.experimentalIds
  if (tier === 'third-party') return plan.thirdPartyIds
  return plan.auxiliaryIds
}

/**
 * Overlay still-pending staged gates onto a recomposed base patch list and adopt
 * that list for future tier releases. Called by `recompose` before it updates
 * the root Include so profile reloads never release deferred tiers early or get
 * rolled back to stale startup patches when a later tier releases.
 * @param ctx - root context passed to `recompose`.
 * @param fileRows - rows parsed from the root Include file (`cordis.yml`).
 * @param prepared - new base patches prepared for the root Include.
 * @returns patches with remaining gates appended, or `prepared` unchanged when no staged run is active.
 * @internal
 */
export function applyStagedGatesToRecomposition(
  ctx: Context,
  fileRows: readonly EntryOptions[],
  prepared: PatchOptions[],
): PatchOptions[] {
  return stagedControllers.get(ctx)?.recomposePatches(fileRows, prepared) ?? prepared
}
