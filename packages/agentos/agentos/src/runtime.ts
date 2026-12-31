/**
 * AgentOsRuntime wires the AgentOS domain packages into a single host
 * plugin lifecycle on Cordis: one shared AuditLedger hash chain, one shared
 * TokenPolicyStore for TokenIntelligence and admission, the 27 main-Agent tools,
 * `llm/stream` Token/model gate, `agent/pre-step` router, `tools/pre-execute`
 * hard red-line gate, the fifth `agent-universe` live permission preset, the
 * Personal Agent Mesh control plane, the Agent Memory system, the TeamAgent
 * fleet collaboration control plane and the `universe` session projection.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LivePresetContribution } from '@deepseek-ai/dsh-permission-presets'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  AGENT_UNIVERSE_PRESET,
  AgentOsError,
  AuditLedger,
  isRecord,
  type FeatureFlags,
} from '@deepseek-ai/dsh-agentos-core'
import { TokenIntelligence, TokenPolicyStore, type TokenPolicyRecord } from '@deepseek-ai/dsh-agentos-token'
import {
  ApprovalStore,
  CapabilityCatalog,
  G2AutoApprovalTracker,
  UniversePolicyGate,
  type PolicyActionRequest,
} from '@deepseek-ai/dsh-agentos-policy'
import {
  ContainerSandboxProvider,
  LocalSandboxProvider,
  SandboxManager,
  WengchengSandboxProvider,
  type WengchengBridge,
} from '@deepseek-ai/dsh-agentos-sandbox'
import { TaskMesh } from '@deepseek-ai/dsh-agentos-task-mesh'
import { AgentNet } from '@deepseek-ai/dsh-agentos-network'
import { PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'
import { AgentMemorySystem, type AgentMemoryOptions } from '@deepseek-ai/dsh-agentos-memory'
import { TeamAgentSystem, type TeamAgentSystemOptions } from '@deepseek-ai/dsh-agentos-teamagent'
import type {
  BindCapabilityInput,
  MeshNodePlatform,
  MeshQuietHours,
  ProactiveIntent,
  ProactiveRule,
} from '@deepseek-ai/dsh-agentos-mesh'
import type { UniverseState, W2mAdapterOptions } from '@deepseek-ai/dsh-agentos-universe'
import {
  LayerFsService,
  createLayerFsToolSpecs,
  defaultLayerFsRoot,
  isLayerFsSupportedPlatform,
  type LayerFsRunner,
  type LayerFsToolSpec,
} from './layerfs/index.ts'
import { MemoryRuntimeBridge, type MemoryRuntimeBridgeOptions } from './memory-runtime.ts'
import { MeshMothership } from './mesh-mothership.ts'
import { MeshSessionBridge } from './mesh-session-bridge.ts'
import { MeshFleetSync } from './mesh-fleet-sync.ts'
import { DEFAULT_MESH_WATCH_RULES, MeshWatchers } from './mesh-watchers.ts'
import {
  MeshCapabilityBroker,
  type MeshCapabilityProvider,
  type MeshCuaPort,
  type MeshShellPort,
} from './mesh-capability-broker.ts'
import {
  MeshPriorityModeCoordinator,
  type MeshPriorityModePort,
} from './mesh-priority-mode.ts'
import {
  MeshDagExecutor,
  type MeshDagRemotePort,
} from './mesh-dag-executor.ts'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import {
  UniverseController,
  createMainAgentToolSpecs,
  createUniverseProjectionDefinition,
  toUniverseView,
  type AgentOsToolSpec,
  type UniverseStatus,
  type UniverseView,
} from '@deepseek-ai/dsh-agentos-universe'
import { FANG_PLUGIN_PACKAGE_NAME, W2M_PLUGIN_PACKAGE_NAME, AGENTOS_BUNDLE_PACKAGE_NAME } from '@deepseek-ai/dsh-agentos-core'
import { AgentOsInstaller, type AgentOsInstallerOptions, type BundleHealthStatus } from './installer.ts'

/**
 * Hard red-line policy codes that deny tool execution in every session (never `ask`).
 */
export const CROSS_USER_NETWORK_TOOL = /^(?:network_publish|network_claim|network_offer|network_send|w2m_send)$/iu

const HARD_RED_LINE_CODES: readonly string[] = Object.freeze([
  'AGENTOS_FIAT_PAYMENT_FORBIDDEN',
  'AGENTOS_PLUGIN_UNKNOWN_SOURCE',
  'AGENTOS_PLUGIN_NOT_ALLOWED',
  'AGENTOS_CONTAINER_REQUIRED',
])

/**
 * Host pre-execute verdict mapped by `tools/pre-execute` onto Cordis `PreToolDecision`.
 */
export interface ToolGateOutcome {
  /** Verdict kind (`allow` passes downstream listeners; `deny` hard-blocks; `ask` asks user). */
  readonly kind: 'allow' | 'deny' | 'ask'
  /** Policy rule code (`OK` on allow). */
  readonly code: string
  /** Human-readable explanation recorded in denial reason or audit. */
  readonly reason: string
  /** G2 automatic-allow countdown metadata; absent for ordinary manual asks. */
  readonly autoApproval?: { readonly countdownMs: number }
}

/** Correlation record for a governed G2 ask awaiting its `approval/asked` / `approval/decided` pair. */
interface PendingApprovalCheckpoint {
  readonly sessionId: string
  readonly toolName: string
  readonly autoReservationId?: string
  readonly createdAt: number
}

/** How long an ask checkpoint that never reached `approval/asked` is kept before release. */
const PENDING_ASK_CHECKPOINT_TTL_MS = 60_000
/** How long an in-flight approval request checkpoint is retained before garbage collection. */
const PENDING_APPROVAL_CHECKPOINT_TTL_MS = 24 * 60 * 60_000

/**
 * Options for constructing an AgentOsRuntime.
 */
export interface AgentOsRuntimeOptions {
  /** Root data directory for audit, Token policy, sandbox, mesh, network and defaults files. */
  readonly dataDir: string
  /** Base workspace directory used for sandboxes and default session cwd. */
  readonly cwd?: string
  /** Explicit staged feature flags (defaults to all G0-G3 enabled under master). */
  readonly flags?: FeatureFlags
  /** Maximum concurrent sandboxes admitted by `SandboxManager`. */
  readonly maxConcurrentSandboxes?: number
  /** Session adoption timeout in milliseconds. */
  readonly adoptionTimeoutMs?: number
  /** Optional Wengcheng bridge adapter for sinking aggressive tasks to Wengcheng clones. */
  readonly wengcheng?: WengchengBridge
  /** Optional container runtime adapter; omitted means no container runtime (Decision 5 fail-closed). */
  readonly containerRuntime?: ConstructorParameters<typeof ContainerSandboxProvider>[0]
  /** Optional bundle health provider from the installer (combined with local health). */
  readonly bundleHealth?: () => BundleHealthStatus
  /** Scaffold host version for installer integrity manifest. */
  readonly hostVersion?: string
  /** DSH host engine version for external plugin `engines.dsh` checks. */
  readonly dshEngineVersion?: string
  /** Host callback receiving directives routed from the main Agent to adopted child sessions. */
  readonly onMainDirective?: (targetSessionId: string, text: string) => void
  /** Host callback receiving child outputs forwarded to the main Agent session. */
  readonly onChildForward?: (mainSessionId: string, fromSessionId: string, texts: readonly string[]) => void
  /** Optional staging metadata resolver used by `runtime.installer` for pinned bundles. */
  readonly stageProvider?: AgentOsInstallerOptions['stageProvider']
  /** Whether `mount()` starts the local mothership node and claims/renews leader lease (default false; plugin config defaults true). */
  readonly meshAutoLeader?: boolean
  /** Explicit local mesh node id; defaults to `mothership-<12 hex>` derived from hostname + dataDir. */
  readonly meshNodeId?: string
  /** Mothership heartbeat interval in milliseconds (>= 1000; default 10000). */
  readonly meshHeartbeatMs?: number
  /** Mothership leader lease duration in milliseconds (>= heartbeat * 2; default 30000). */
  readonly meshLeaseMs?: number
  /** Capabilities advertised by the local mothership node (default `['filesystem', 'shell']`). */
  readonly meshCapabilities?: readonly string[]
  /** Platform reported by the local mothership node; defaults from `process.platform`. */
  readonly meshPlatform?: MeshNodePlatform
  /** Optional W2M adapter options (bridge, owned device whitelist, allowed roots) forwarded to the universe controller. */
  readonly w2m?: W2mAdapterOptions
  /** Consecutive W2M misses before a mirrored owned device is marked offline (default 2). */
  readonly meshFleetOfflineAfterMisses?: number
  /** Explicit capability seam bindings bound at construction (never auto-broadened). */
  readonly meshCapabilityBindings?: readonly BindCapabilityInput[]
  /** Optional shell execution port for the mesh capability broker. */
  readonly meshShell?: MeshShellPort
  /** Optional CUA invocation port for the mesh capability broker. */
  readonly meshCua?: MeshCuaPort
  /** Optional custom capability providers registered with the mesh capability broker. */
  readonly meshCapabilityProviders?: readonly MeshCapabilityProvider[]
  /** Optional desktop priority-mode port approached only after a G2 approval is consumed. */
  readonly meshPriorityMode?: MeshPriorityModePort
  /** Optional remote DAG execution port; defaults to W2M split dispatch to the selected node. */
  readonly meshDagRemote?: MeshDagRemotePort
  /** Optional proactive engine rules/quiet-hours/budget overrides for the mesh. */
  readonly meshProactive?: {
    readonly rules?: readonly ProactiveRule[]
    readonly quietHours?: MeshQuietHours | null
    readonly utcOffsetMinutes?: number
    readonly dailyTokenBudget?: number
  }
  /** Explicit filesystem/watch roots for desktop environment watchers (empty means idle). */
  readonly meshWatchPaths?: readonly string[]
  /** Watcher debounce window in milliseconds (>= 50; default 250). */
  readonly meshWatchDebounceMs?: number
  /** Watcher pending queue cap (>= 1; default 256). */
  readonly meshWatchMaxQueue?: number
  /** Host callback receiving proactive intents produced by watchers (never executes tools). */
  readonly onProactiveIntent?: (intent: ProactiveIntent) => void
  /** Optional Agent Memory overrides (policy, architecture preset and embedder) under `<dataDir>/agent-memory/`. */
  readonly memory?: Pick<AgentMemoryOptions, 'policy' | 'architecture' | 'embedder'>
  /** Optional TeamAgent overrides (ports, sandbox driver, trackers, watermarks) under `<dataDir>/teamagent/`. */
  readonly teamAgent?: Omit<TeamAgentSystemOptions, 'stateDir' | 'audit'>
  /** Enable LayerFS 2.0 Agent tools on macOS and Linux (default true; Windows is not supported in Beta). */
  readonly featureLayerFs?: boolean
  /** Enable Memory Runtime bridge (v3.4.6 Beta P0-1; independent feature flag, default false). */
  readonly featureMemoryRuntime?: boolean
  /** Optional Memory Runtime overrides (user/project namespace identity, recall budget, topK). */
  readonly memoryRuntime?: MemoryRuntimeBridgeOptions
  /** Platform override for LayerFS gating (defaults to `process.platform`). */
  readonly layerFsPlatform?: NodeJS.Platform
  /** Explicit LayerFS root passed as `LAYERFS_ROOT` (defaults to env or `<dataDir>/layerfs`). */
  readonly layerFsRoot?: string
  /** Explicit directory containing the `layerfs` executable. */
  readonly layerFsBinDir?: string
  /** Low-level LayerFS runner override (tests). */
  readonly layerFsRunner?: LayerFsRunner
}

function requireStringField(data: Record<string, unknown>, key: string): string {
  const value = data[key]
  if (typeof value !== 'string') {
    throw new AgentOsError('AGENTOS_POLICY_DENIED', `事件字段 ${key} 必须为字符串`, { key })
  }
  return value
}

function optionalStringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === 'string' ? value : undefined
}

function requireNumberField(data: Record<string, unknown>, key: string): number {
  const value = data[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AgentOsError('AGENTOS_POLICY_DENIED', `事件字段 ${key} 必须为数值`, { key })
  }
  return value
}

function parseUniverseStatus(raw: unknown): UniverseStatus {
  switch (raw) {
    case 'unadopted':
    case 'pending_adopt':
    case 'active':
    case 'paused':
    case 'leaving':
    case 'resuming':
    case 'resume_failed':
      return raw
    default:
      throw new AgentOsError('AGENTOS_POLICY_DENIED', `非法宇宙状态：${String(raw)}`)
  }
}

/**
 * Assemble and mount all AgentOS domain services and host hooks on a Cordis context.
 */
export class AgentOsRuntime {
  /**
   * Shared append-only hash-chain audit ledger used by every domain subsystem.
   */
  readonly audit: AuditLedger
  /**
   * Canonical Token policy store (shared with `tokens.policyStore`).
   */
  readonly tokenPolicyStore: TokenPolicyStore
  /**
   * Token intelligence service (reservation, routing, budgets).
   */
  readonly tokens: TokenIntelligence
  /**
   * Capability catalog enforcing installed/pre-approved plugin rules (Decision 7).
   */
  readonly capabilities: CapabilityCatalog
  /**
   * Universe policy gate classifying tool actions into G0-G3 authority levels.
   */
  readonly policy: UniversePolicyGate
  /**
   * G2 automatic-approval trust tracker (3-minute reuse, 3/7-day tiers, permanent trust and
   * rolling per-session automatic-approval quota).
   */
  readonly g2AutoApproval: G2AutoApprovalTracker
  /**
   * Sandbox routing manager (process/directory/wengcheng/container providers).
   */
  readonly sandbox: SandboxManager
  /**
   * TaskMesh state machine and credits/quota escrow ledger (Decision 3).
   */
  readonly taskMesh: TaskMesh
  /**
   * AgentNet pseudonymous network and NetworkConsent store (Decision 4/5).
   */
  readonly network: AgentNet
  /**
   * Personal Agent Mesh control plane (v3.2.1): commander identity, leader
   * leases, hash-chained event log, placement, proactive intents, capability
   * seam and unified approvals under `<dataDir>/personal-mesh/`.
   */
  readonly mesh: PersonalAgentMesh
  /**
   * Local mothership node bootstrap and leader-lease coordinator for the mesh.
   */
  readonly meshMothership: MeshMothership
  /**
   * DSH Session Log → Personal Agent Mesh event bridge (`session:<id>` streams).
   */
  readonly meshSession: MeshSessionBridge
  /**
   * Owned W2M device mirror and mesh log cursor synchronizer.
   */
  readonly meshFleet: MeshFleetSync
  /**
   * Trust-gated capability broker over the mesh capability seam and approval inbox.
   */
  readonly meshCapabilities: MeshCapabilityBroker
  /**
   * Desktop filesystem/build-log watchers feeding the mesh ProactiveEngine.
   */
  readonly meshWatchers: MeshWatchers
  /**
   * G2-gated desktop priority-mode coordinator (v3.2.1 Step 08).
   */
  readonly meshPriorityMode: MeshPriorityModeCoordinator
  /**
   * Cross-device DAG executor over TaskMesh, capability broker and remote port (v3.2.1 Step 10).
   */
  readonly meshDag: MeshDagExecutor
  /**
   * Agent Memory system (v3.2.2): working memory, durable structured records,
   * raw-archive hash chain, rebuildable keyword/vector/graph indexes, security
   * isolation, write pipeline, lifecycle management, retrieval, context
   * assembly and evolution under `<dataDir>/agent-memory/`.
   */
  readonly memory: AgentMemorySystem
  /**
   * Memory Runtime bridge (v3.4.6 Beta P0-1): turn recall injection, async
   * extraction/evolution and memory_* tools when `featureMemoryRuntime` is on.
   */
  readonly memoryRuntime: MemoryRuntimeBridge | undefined
  /**
   * TeamAgent system (v3.2.3): team-level AI coding-agent fleet control plane
   * with executors, roles, visual SOPs, sandboxes, human gates, shared chat,
   * schedules/templates, delivery, insights/RSI evolution and local flow
   * installation under `<dataDir>/teamagent/`.
   */
  readonly teamAgent: TeamAgentSystem
  /**
   * Universe session adoption and main-Agent runtime controller.
   */
  readonly controller: UniverseController
  /**
   * Transactional Scaffold profile installer (Decision 8).
   */
  readonly installer: AgentOsInstaller
  /**
   * The 27 main-Agent-only tool specifications.
   */
  readonly toolSpecs: AgentOsToolSpec[]
  /**
   * LayerFS 2.0 Beta tool specifications (empty on Windows or when
   * `featureLayerFs` / master flag is off).
   */
  readonly layerFsToolSpecs: LayerFsToolSpec[]
  /**
   * LayerFS 2.0 service; calls fail closed with `LAYERFS_MACOS_ONLY` on Windows.
   */
  readonly layerFs: LayerFsService

  private readonly ctx: Context
  private readonly options: AgentOsRuntimeOptions
  private readonly cwd: string
  private readonly disposers: Array<() => void> = []
  private readonly ownedHandles: Array<{ dispose(): Promise<void> }> = []
  private readonly explicitLeaveInProgress = new Set<string>()
  private readonly pendingApprovalByCall = new Map<string, PendingApprovalCheckpoint>()
  private readonly pendingApprovalByRequest = new Map<string, PendingApprovalCheckpoint>()
  private projectionHandle: ProjectionHandle<UniverseState> | undefined
  private disposed = false

  /**
   * Construct runtime services sharing one `AuditLedger` and one `TokenPolicyStore`.
   * @param ctx - Cordis plugin context.
   * @param options - runtime paths, flags, providers and bridge callbacks.
   */
  constructor(ctx: Context, options: AgentOsRuntimeOptions) {
    this.ctx = ctx
    this.options = options
    this.cwd = options.cwd ?? process.cwd()
    const dataDir = options.dataDir

    this.audit = new AuditLedger({ directory: join(dataDir, 'audit') })
    this.tokenPolicyStore = new TokenPolicyStore({
      filePath: join(dataDir, 'token-policy.json'),
      onTransition: (kind, detail) => {
        this.audit.append(`token.policy.${kind}`, detail, 'user')
      },
    })
    this.tokens = new TokenIntelligence({
      policyStore: this.tokenPolicyStore,
      audit: this.audit,
      stateDirectory: join(dataDir, 'tokens'),
    })
    this.capabilities = new CapabilityCatalog()
    this.seedPreApprovedPlugins()
    this.policy = new UniversePolicyGate({
      audit: this.audit,
      approvals: new ApprovalStore({ filePath: join(dataDir, 'policy', 'approvals.json') }),
      capabilities: this.capabilities,
    })
    this.g2AutoApproval = new G2AutoApprovalTracker()
    const sandboxRoot = join(dataDir, 'sandboxes')
    const maxConcurrentSandboxes = options.maxConcurrentSandboxes ?? 8
    const processProvider = new LocalSandboxProvider('process', {
      rootDir: join(sandboxRoot, 'process'),
      baseWorkspaceDir: this.cwd,
      audit: this.audit,
      maxConcurrent: maxConcurrentSandboxes,
    })
    const directoryProvider = new LocalSandboxProvider('directory', {
      rootDir: join(sandboxRoot, 'directory'),
      baseWorkspaceDir: this.cwd,
      audit: this.audit,
      maxConcurrent: maxConcurrentSandboxes,
    })
    const containerProvider = new ContainerSandboxProvider(options.containerRuntime, {
      rootDir: join(sandboxRoot, 'container'),
      baseWorkspaceDir: this.cwd,
      audit: this.audit,
      maxConcurrent: maxConcurrentSandboxes,
    })
    this.sandbox = new SandboxManager({
      process: processProvider,
      directory: directoryProvider,
      container: containerProvider,
      ...(options.wengcheng !== undefined ? { wengcheng: new WengchengSandboxProvider(options.wengcheng) } : {}),
      maxConcurrent: maxConcurrentSandboxes,
      audit: this.audit,
    })
    this.taskMesh = new TaskMesh({
      dbPath: join(dataDir, 'mesh', 'task-mesh.sqlite'),
      audit: this.audit,
    })
    this.network = new AgentNet({
      dataDir: join(dataDir, 'agentnet'),
      audit: this.audit,
    })
    const watchPaths = options.meshWatchPaths ?? []
    const proactiveRules = options.meshProactive?.rules
      ?? (watchPaths.length > 0 ? DEFAULT_MESH_WATCH_RULES : undefined)
    this.mesh = new PersonalAgentMesh({
      dataDir: join(dataDir, 'personal-mesh'),
      audit: this.audit,
      ...(proactiveRules !== undefined ? { rules: proactiveRules } : {}),
      ...(options.meshProactive?.quietHours !== undefined ? { quietHours: options.meshProactive.quietHours } : {}),
      ...(options.meshProactive?.utcOffsetMinutes !== undefined ? { utcOffsetMinutes: options.meshProactive.utcOffsetMinutes } : {}),
      ...(options.meshProactive?.dailyTokenBudget !== undefined ? { dailyTokenBudget: options.meshProactive.dailyTokenBudget } : {}),
    })
    this.meshMothership = new MeshMothership({
      mesh: this.mesh,
      audit: this.audit,
      dataDir,
      ...(options.meshNodeId !== undefined ? { nodeId: options.meshNodeId } : {}),
      ...(options.meshHeartbeatMs !== undefined ? { heartbeatMs: options.meshHeartbeatMs } : {}),
      ...(options.meshLeaseMs !== undefined ? { leaseMs: options.meshLeaseMs } : {}),
      ...(options.meshCapabilities !== undefined ? { capabilities: options.meshCapabilities } : {}),
      ...(options.meshPlatform !== undefined ? { platform: options.meshPlatform } : {}),
    })
    this.meshSession = new MeshSessionBridge({
      ctx: this.ctx,
      mesh: this.mesh,
      audit: this.audit,
    })

    const flags: FeatureFlags = options.flags ?? { master: true, G0: true, G1: true, G2: true, G3: true }
    const stageProvider: AgentOsInstallerOptions['stageProvider'] = options.stageProvider ?? (() => {
      throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', '未配置事务安装 staging provider，拒绝离线安装外部插件')
    })
    this.installer = new AgentOsInstaller({
      hostVersion: options.hostVersion ?? '3.2.2',
      dshEngineVersion: options.dshEngineVersion ?? '0.3.0',
      stageProvider,
    })
    this.controller = new UniverseController({
      dataDir: join(dataDir, 'universe'),
      cwd: this.cwd,
      audit: this.audit,
      tokens: this.tokens,
      policy: this.policy,
      sandbox: this.sandbox,
      mesh: this.taskMesh,
      network: this.network,
      flags,
      health: () => this.combinedHealth(),
      ...(options.adoptionTimeoutMs !== undefined ? { adoptionTimeoutMs: options.adoptionTimeoutMs } : {}),
      host: this.createHostBridge(),
      ...(options.w2m !== undefined ? { w2m: options.w2m } : {}),
    })
    this.meshFleet = new MeshFleetSync({
      mesh: this.mesh,
      w2m: this.controller.w2m,
      ownedDeviceIds: options.w2m?.ownedDeviceIds ?? [],
      audit: this.audit,
      ...(options.meshFleetOfflineAfterMisses !== undefined
        ? { offlineAfterMisses: options.meshFleetOfflineAfterMisses }
        : {}),
    })
    this.meshCapabilities = new MeshCapabilityBroker({
      mesh: this.mesh,
      audit: this.audit,
      nodeId: this.meshMothership.nodeId,
      ...(options.meshShell !== undefined ? { shell: options.meshShell } : {}),
      ...(options.meshCua !== undefined ? { cua: options.meshCua } : {}),
    })
    for (const provider of options.meshCapabilityProviders ?? []) {
      this.meshCapabilities.registerProvider(provider)
    }
    for (const binding of options.meshCapabilityBindings ?? []) {
      this.mesh.capabilities.bind(binding)
    }
    this.meshWatchers = new MeshWatchers({
      mesh: this.mesh,
      audit: this.audit,
      nodeId: this.meshMothership.nodeId,
      paths: watchPaths,
      ...(options.meshWatchDebounceMs !== undefined ? { debounceMs: options.meshWatchDebounceMs } : {}),
      ...(options.meshWatchMaxQueue !== undefined ? { maxQueue: options.meshWatchMaxQueue } : {}),
      ...(options.onProactiveIntent !== undefined ? { onProactiveIntent: options.onProactiveIntent } : {}),
    })
    this.meshPriorityMode = new MeshPriorityModeCoordinator({
      mesh: this.mesh,
      audit: this.audit,
      nodeId: this.meshMothership.nodeId,
      ...(options.meshPriorityMode !== undefined ? { port: options.meshPriorityMode } : {}),
    })
    const defaultMeshDagRemote: MeshDagRemotePort = {
      execute: async (input) => {
        const raw = await this.controller.w2m.dispatch({
          mode: 'split',
          deviceIds: [input.nodeId],
          prompt: input.prompt,
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          taskId: input.taskId,
        })
        return { status: 'dispatched', raw }
      },
    }
    this.meshDag = new MeshDagExecutor({
      mesh: this.mesh,
      taskMesh: this.taskMesh,
      capabilities: this.meshCapabilities,
      remote: options.meshDagRemote ?? defaultMeshDagRemote,
      nodeId: this.meshMothership.nodeId,
      audit: this.audit,
    })
    this.memory = new AgentMemorySystem({
      dataDir: join(dataDir, 'agent-memory'),
      audit: this.audit,
      ...(options.memory?.policy !== undefined ? { policy: options.memory.policy } : {}),
      ...(options.memory?.architecture !== undefined ? { architecture: options.memory.architecture } : {}),
      ...(options.memory?.embedder !== undefined ? { embedder: options.memory.embedder } : {}),
    })
    this.memoryRuntime = flags.master && options.featureMemoryRuntime === true
      ? new MemoryRuntimeBridge({
        memory: this.memory,
        ctx: this.ctx,
        audit: this.audit,
        ...(options.memoryRuntime ?? {}),
      })
      : undefined
    this.teamAgent = new TeamAgentSystem({
      stateDir: join(dataDir, 'teamagent'),
      audit: this.audit,
      ...(options.teamAgent ?? {}),
    })
    this.toolSpecs = createMainAgentToolSpecs(this.controller)
    const layerFsPlatform = options.layerFsPlatform ?? process.platform
    const layerFsFeatureEnabled = options.featureLayerFs ?? true
    const envLayerFsRoot = process.env.LAYERFS_ROOT?.trim()
    this.layerFs = new LayerFsService({
      platform: layerFsPlatform,
      enabled: flags.master && layerFsFeatureEnabled,
      rootDir: options.layerFsRoot ?? (envLayerFsRoot !== undefined && envLayerFsRoot !== '' ? envLayerFsRoot : defaultLayerFsRoot(dataDir)),
      ...(options.layerFsBinDir === undefined ? {} : { binDir: options.layerFsBinDir }),
      ...(options.layerFsRunner === undefined ? {} : { runner: options.layerFsRunner }),
      cwd: this.cwd,
    })
    this.layerFsToolSpecs = isLayerFsSupportedPlatform(layerFsPlatform) && flags.master && layerFsFeatureEnabled
      ? createLayerFsToolSpecs(this.layerFs)
      : []
  }

  /**
   * Mount tools, projection, live preset and event hooks onto the plugin context.
   * @returns promise resolving once all registrations are active.
   */
  async mount(): Promise<void> {
    this.projectionHandle = await this.ctx.sessionProjections.register(createUniverseProjectionDefinition())

    const toolDisposers: Array<() => void> = []
    for (const spec of [...this.toolSpecs, ...this.layerFsToolSpecs]) {
      const toolDef = {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: {
          schema: { type: 'object' } as const,
          render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> => [
            { type: 'text', text: JSON.stringify(value) },
          ],
        },
        execute: async (args: unknown, exec: Parameters<Parameters<typeof this.ctx.tools.register>[0]['execute']>[1]) => {
          const argsRecord = isRecord(args) ? args : {}
          const callerSessionId = exec.agent !== undefined ? String(exec.agent.id) : ''
          return spec.execute(argsRecord, {
            callerSessionId,
            invocationId: String(exec.callId),
            toolCallId: String(exec.callId),
          })
        },
      }
      toolDisposers.push(this.ctx.tools.register(toolDef))
    }
    this.disposers.push(() => {
      for (const disposeTool of toolDisposers) disposeTool()
    })

    if (this.memoryRuntime !== undefined) {
      this.memoryRuntime.mount()
      this.disposers.push(() => {
        this.memoryRuntime?.dispose()
      })
    }

    // oxlint-disable-next-line typescript/no-this-alias -- async generator stream hook requires function* and cannot capture this lexically
    const runtime = this
    const offLlm = this.ctx.on('llm/stream', async function* (options, next) {
      const sid = options.sessionId !== undefined ? String(options.sessionId) : undefined
      runtime.assertModelCallAllowed(sid, options.provider, options.model)
      yield* next()
    })
    this.disposers.push(() => {
      offLlm()
    })

    const offPreStep = this.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const base = await next()
      const sid = String(agent.id)
      const route = this.controller.routePreStep(sid, messages, this.controller.isMainSession(sid))
      if (route.action === 'next') return base
      if (route.action === 'reject') return { kind: 'reject' }
      if (route.forwardTexts.length > 0) {
        try {
          this.controller.flushChildForward(sid, route.forwardTexts)
        } catch (error) {
          let message = 'unknown error'
          if (error instanceof Error) message = error.message
          else if (typeof error === 'string') message = error
          this.audit.append('universe.forward_failed', { sessionId: sid, error: message }, 'host')
        }
      }
      return {
        kind: 'enter',
        messages: [...route.enterMessages],
        ...(base.kind === 'enter' && base.startsRequestSeries === true ? { startsRequestSeries: true as const } : {}),
      }
    })
    this.disposers.push(() => {
      offPreStep()
    })

    const offPreExecute = this.ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
      const params = isRecord(exec.arguments) ? exec.arguments : {}
      const callerSessionId = exec.agent !== undefined ? String(exec.agent.id) : ''
      const outcome = this.evaluateToolCall(exec.name, params, callerSessionId, String(exec.callId))
      if (outcome.kind === 'deny') {
        return { kind: 'deny', reason: `${outcome.code}: ${outcome.reason}` }
      }
      if (outcome.kind === 'ask') {
        return {
          kind: 'ask',
          reason: `${outcome.code}: ${outcome.reason}`,
          ...outcome.autoApproval === undefined ? {} : { autoApproval: outcome.autoApproval },
        }
      }
      return next()
    })
    this.disposers.push(() => {
      offPreExecute()
    })

    const offApprovalEvents = this.ctx.on('session/event', (session, event) => {
      if (event.type === 'approval/asked') {
        if (event.data.callId === undefined) return
        this.handleApprovalAsked(String(session.id), String(event.data.callId), event.data.toolName, String(event.data.id))
        return
      }
      if (event.type === 'approval/decided') {
        this.handleApprovalDecided(String(event.data.id), event.data.outcome)
      }
    })
    this.disposers.push(() => {
      offApprovalEvents()
    })

    const livePreset: LivePresetContribution = {
      value: AGENT_UNIVERSE_PRESET,
      spec: {
        sandbox: 'workspace-write',
        approval: 'ask',
        name: '智能体宇宙',
        description: 'Agent Universe (Badge OS)：主 Agent 治理会话、Token 预算与策略门禁，激进任务下沉瓮城分身。',
      },
      admit: (session) => {
        this.controller.assertAdmission(String(session.id))
      },
      onSelect: (session) => {
        const sid = String(session.id)
        if (this.explicitLeaveInProgress.has(sid)) return
        void this.controller.enter(sid, {
          role: this.controller.isSpawnedChildSession(sid) ? 'child' : 'main',
        }).catch((error: unknown) => {
          this.audit.append('universe.enter_failed', {
            sessionId: sid,
            error: error instanceof Error ? error.message : String(error),
          }, 'host')
        })
      },
      onRestore: (session) => {
        const sid = String(session.id)
        this.controller.startRestoreFromPreset(sid)
      },
      onLeave: (session) => {
        const sid = String(session.id)
        this.clearSessionG2AutoApproval(sid)
        if (this.explicitLeaveInProgress.has(sid)) return
        if (this.controller.isGovernedSession(sid)) {
          this.controller.leave(sid, 'preset-switch', false)
        }
      },
    }
    const removeLivePreset = this.ctx.permissionPresets.registerLivePreset(livePreset)
    this.disposers.push(() => {
      try {
        void Promise.resolve(removeLivePreset()).catch((error: unknown) => {
          let message = 'unknown error'
          if (error instanceof Error) message = error.message
          else if (typeof error === 'string') message = error
          this.audit.append('host.live_preset_dispose_failed', { error: message }, 'host')
        })
      } catch (error: unknown) {
        let message = 'unknown error'
        if (error instanceof Error) message = error.message
        else if (typeof error === 'string') message = error
        this.audit.append('host.live_preset_dispose_failed', { error: message }, 'host')
      }
    })

    this.ctx.effect(() => () => {
      this.dispose()
    }, 'agentos.runtime.cleanup')

    if (this.options.meshAutoLeader === true) {
      this.meshMothership.start()
      this.disposers.push(() => {
        this.meshMothership.stop()
      })
    }
    const stopMeshSession = this.meshSession.start()
    this.disposers.push(stopMeshSession)
    const stopMeshWatchers = this.meshWatchers.start()
    this.disposers.push(stopMeshWatchers)
  }

  /**
   * Dispose runtime-owned resources and domain stores. Safe to call more than once.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const off of this.disposers.splice(0)) {
      try {
        off()
      } catch (error) {
        let message = 'unknown error'
        if (error instanceof Error) message = error.message
        else if (typeof error === 'string') message = error
        this.audit.append('host.dispose_error', { error: message }, 'host')
      }
    }
    this.controller.close()
    this.taskMesh.close()
    for (const handle of this.ownedHandles.splice(0)) {
      void handle.dispose().catch((error: unknown) => {
        let message = 'unknown error'
        if (error instanceof Error) message = error.message
        else if (typeof error === 'string') message = error
        this.audit.append('host.agent_dispose_failed', { error: message }, 'host')
      })
    }
  }

  /**
   * Read the current `universe` projection state for a session (non-deprecated handle API).
   * @param session - session whose committed events are folded.
   * @returns current `UniverseView`, or undefined before projection mount.
   */
  universeView(session: Session): UniverseView | undefined {
    const state = this.projectionHandle?.stateOf(session)
    return state === undefined ? undefined : toUniverseView(state)
  }

  /**
   * Confirm the shared Token policy store (user first-run confirmation action).
   * @param patch - optional user adjustments validated against Token policy rules.
   * @returns confirmed Token policy configuration record.
   */
  confirmTokenPolicy(patch: Parameters<TokenPolicyStore['confirm']>[0] = {}): TokenPolicyRecord {
    const record = this.tokenPolicyStore.confirm(patch)
    this.audit.append('token.policy.user_confirm', { configHash: record.configHash ?? null }, 'user')
    return record
  }

  /**
    * Test whether a session's model calls belong to the Universe/main-Agent scope (as opposed to an ordinary chat session that must
    * neither trigger nor be blocked by Token first-run confirmation).
   * @param sessionId - session identifier string.
   * @returns true for Universe-governed, main-Agent, or Universe-preset sessions.
   */
  isUniverseModelSession(sessionId: string): boolean {
    if (sessionId === '') return false
    if (this.controller.isMainSession(sessionId) || this.controller.isGovernedSession(sessionId)) return true
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) return false
    return this.ctx.permissionPresets.current(session) === AGENT_UNIVERSE_PRESET
  }

  /**
   * Enforce Decision 1 at the model streaming boundary:
   *
   * - ordinary chat sessions are never blocked by Token confirmation;
   * - main/universe sessions before first Token confirmation throw `AGENTOS_TOKEN_UNCONFIGURED` before any provider request runs;
   * - stronger non-default model requests are rejected while `allowModelUpgrade` is false.
   * @param sessionId - session id associated with the model request, when present.
   * @param provider - requested provider route.
   * @param model - requested model identifier.
   * @throws AgentOsError when Token policy is unconfirmed or default-only Flash is violated.
   */
  assertModelCallAllowed(sessionId: string | undefined, provider: string, model: string): void {
    if (sessionId === undefined || sessionId === '') return
    if (!this.isUniverseModelSession(sessionId)) return
    if (!this.tokenPolicyStore.isConfirmed()) {
      throw new AgentOsError(
        'AGENTOS_TOKEN_UNCONFIGURED',
        '首次进入宇宙或主 Agent 模型调用前必须人工确认 Token 智能预算策略（默认每日 1000 万 / 单任务 100 万 / 仅 Flash）',
        { sessionId },
      )
    }
    const config = this.tokenPolicyStore.requireConfirmed()
    if (!config.allowModelUpgrade) {
      if (provider !== config.defaultProvider || model !== config.defaultModel) {
        throw new AgentOsError(
          'AGENTOS_POLICY_DENIED',
          `更强模型升级默认关闭（allowModelUpgrade=false）：宇宙会话仅允许 ${config.defaultProvider}/${config.defaultModel}，请求 ${provider}/${model} 被拒绝`,
          {
            sessionId,
            requestedProvider: provider,
            requestedModel: model,
            defaultProvider: config.defaultProvider,
            defaultModel: config.defaultModel,
          },
        )
      }
    }
  }

  /**
   * Evaluate a tool call through `UniversePolicyGate` and map it to host execution semantics:
   *
    * - hard red lines (fiat payment, unknown plugin install, no-container external untrusted task) always return `deny` in every
    * session (never `ask`);
   * - `confirm` on a governed session maps to `ask` (host user approval);
   * - other denials on governed sessions map to `deny`;
   * - non-governed ordinary sessions delegate non-red-line calls to host policy.
   * @param toolName - tool name being executed.
   * @param params - tool call arguments.
   * @param callerSessionId - calling session identifier (`''` when unknown).
   * @param invocationId - tool call invocation identifier.
   * @param cwd - workspace directory for path normalization.
   * @returns host execution gate verdict (`allow` / `deny` / `ask`).
   */
  evaluateToolCall(
    toolName: string,
    params: Record<string, unknown>,
    callerSessionId: string,
    invocationId: string,
    cwd: string = this.cwd,
  ): ToolGateOutcome {
    const governed = callerSessionId !== '' && this.controller.isGovernedSession(callerSessionId)
    if (CROSS_USER_NETWORK_TOOL.test(toolName) && !governed) {
      return {
        kind: 'deny',
        code: 'AGENTOS_NETWORK_CONSENT_REQUIRED',
        reason: '跨用户网络需在智能体宇宙内执行并开启 NetworkConsent（Decision 4）',
      }
    }
    const untrustedHint = params['untrustedSource'] === 'external-network' || params['externalUntrusted'] === true
    const consentState = this.network.consent.getState()
    const reward = typeof params['rewardCredits'] === 'number' ? params['rewardCredits'] : 0
    const networkConsentEnabled = governed && consentState.active
    const withinConsentQuota = networkConsentEnabled
      && reward <= consentState.perTaskCreditLimit
      && reward <= consentState.remainingDailyCredits
    const trustedParams: Record<string, unknown> = {
      ...params,
      networkConsentEnabled,
      withinConsentQuota,
    }
    const request: PolicyActionRequest = {
      sessionId: callerSessionId,
      cwd,
      toolName,
      params: trustedParams,
      invocationId,
      externalUntrusted: untrustedHint,
      // Container availability is host-verified, never trusted from tool args.
      containerAvailable: this.options.containerRuntime !== undefined,
      inSandbox: false,
    }
    const decision = this.policy.evaluate(request)
    if (decision.kind === 'deny') {
      if (HARD_RED_LINE_CODES.includes(decision.code) || governed) {
        return { kind: 'deny', code: decision.code, reason: decision.reason }
      }
      return { kind: 'allow', code: decision.code, reason: '非宇宙治理会话的非红线动作交由宿主原有权限策略处理' }
    }
    if (decision.kind === 'confirm') {
      if (governed) {
        this.prunePendingAskCheckpoints()
        const reservation = this.g2AutoApproval.beginAutoApproval(callerSessionId, toolName, invocationId)
        this.rememberAskCheckpoint(callerSessionId, toolName, invocationId, reservation?.id)
        return {
          kind: 'ask',
          code: decision.code,
          reason: decision.reason,
          ...reservation === undefined ? {} : { autoApproval: { countdownMs: reservation.countdownMs } },
        }
      }
      return { kind: 'allow', code: decision.code, reason: '非宇宙治理会话交由宿主原有 approval 策略处理' }
    }
    return { kind: 'allow', code: decision.code, reason: decision.reason }
  }

  private seedPreApprovedPlugins(): void {
    const preApproved = [
      FANG_PLUGIN_PACKAGE_NAME,
      W2M_PLUGIN_PACKAGE_NAME,
      AGENTOS_BUNDLE_PACKAGE_NAME,
      '@deepseek-ai/dsh-agentos',
    ]
    for (const pkg of preApproved) {
      this.capabilities.register({
        id: pkg,
        kind: 'plugin',
        origin: 'preapproved',
        enabled: true,
        description: 'AgentOS Decision 8 预批准/默认插件',
      })
    }
  }

  private combinedHealth(): BundleHealthStatus {
    const local = this.controllerLocalHealth()
    if (!local.ok) return local
    if (this.options.bundleHealth !== undefined) {
      return this.options.bundleHealth()
    }
    return { ok: true }
  }

  private controllerLocalHealth(): BundleHealthStatus {
    return { ok: true }
  }

  private approvalCallKey(sessionId: string, callId: string): string {
    return `${sessionId}\u0000${callId}`
  }

  private rememberAskCheckpoint(
    sessionId: string,
    toolName: string,
    callId: string,
    autoReservationId?: string,
  ): void {
    const key = this.approvalCallKey(sessionId, callId)
    const existing = this.pendingApprovalByCall.get(key)
    if (existing?.autoReservationId !== undefined) {
      this.g2AutoApproval.cancelAutoApproval(existing.autoReservationId)
    }
    this.pendingApprovalByCall.set(key, {
      sessionId,
      toolName,
      ...(autoReservationId === undefined ? {} : { autoReservationId }),
      createdAt: this.g2AutoApproval.now(),
    })
  }

  private prunePendingAskCheckpoints(now: number = this.g2AutoApproval.now()): void {
    for (const [key, checkpoint] of [...this.pendingApprovalByCall]) {
      if (now - checkpoint.createdAt <= PENDING_ASK_CHECKPOINT_TTL_MS) continue
      this.pendingApprovalByCall.delete(key)
      if (checkpoint.autoReservationId !== undefined) {
        this.g2AutoApproval.cancelAutoApproval(checkpoint.autoReservationId, now)
      }
    }
  }

  private prunePendingApprovalRequests(now: number = this.g2AutoApproval.now()): void {
    for (const [requestId, checkpoint] of [...this.pendingApprovalByRequest]) {
      if (now - checkpoint.createdAt <= PENDING_APPROVAL_CHECKPOINT_TTL_MS) continue
      this.pendingApprovalByRequest.delete(requestId)
      if (checkpoint.autoReservationId !== undefined) {
        this.g2AutoApproval.cancelAutoApproval(checkpoint.autoReservationId, now)
      }
    }
  }

  private handleApprovalAsked(sessionId: string, callId: string, toolName: string, requestId: string): void {
    this.prunePendingAskCheckpoints()
    this.prunePendingApprovalRequests()
    const key = this.approvalCallKey(sessionId, callId)
    const checkpoint = this.pendingApprovalByCall.get(key)
    if (checkpoint === undefined || checkpoint.toolName !== toolName) return
    this.pendingApprovalByCall.delete(key)
    this.pendingApprovalByRequest.set(requestId, checkpoint)
  }

  private handleApprovalDecided(
    requestId: string,
    outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable',
  ): void {
    this.prunePendingApprovalRequests()
    const checkpoint = this.pendingApprovalByRequest.get(requestId)
    if (checkpoint === undefined) return
    this.pendingApprovalByRequest.delete(requestId)
    if (checkpoint.autoReservationId !== undefined) {
      switch (outcome) {
        case 'allowed-once':
          this.g2AutoApproval.completeAutoApproval(checkpoint.autoReservationId)
          break
        case 'rejected':
          this.g2AutoApproval.rejectAutoApproval(checkpoint.autoReservationId)
          break
        case 'cancelled':
        case 'unavailable':
          this.g2AutoApproval.cancelAutoApproval(checkpoint.autoReservationId)
          break
      }
      return
    }
    if (outcome === 'allowed-once') {
      this.g2AutoApproval.recordManualApproval(checkpoint.sessionId, checkpoint.toolName)
    }
  }

  private clearSessionG2AutoApproval(sessionId: string): void {
    this.g2AutoApproval.clearSession(sessionId)
    for (const [key, checkpoint] of [...this.pendingApprovalByCall]) {
      if (checkpoint.sessionId === sessionId) this.pendingApprovalByCall.delete(key)
    }
    for (const [requestId, checkpoint] of [...this.pendingApprovalByRequest]) {
      if (checkpoint.sessionId === sessionId) this.pendingApprovalByRequest.delete(requestId)
    }
  }

  private createHostBridge(): NonNullable<ConstructorParameters<typeof UniverseController>[0]['host']> {
    return {
      appendEvent: (sessionId, type, data) => {
        this.appendSessionEvent(sessionId, type, data)
      },
      createMainAgent: async (input) => {
        const sessionId = SessionId(`main-${randomUUID()}`)
        const handle = await this.ctx.agents.create({
          sessionId,
          meta: { cwd: input.cwd, origin: 'side' },
        })
        this.ownedHandles.push(handle)
        const id = String(handle.agent.id)
        return { sessionId: id, agentId: id }
      },
      createChildSession: async (input) => {
        const sessionId = SessionId(`child-${randomUUID()}`)
        const handle = await this.ctx.agents.create({
          sessionId,
          meta: { cwd: input.cwd },
        })
        this.ownedHandles.push(handle)
        return { sessionId: String(handle.agent.id) }
      },
      readSessionEvents: async (sessionId, limit) => {
        const session = this.ctx.sessions.get(SessionId(sessionId))
        if (session === undefined) return []
        const events = await session.readEvents()
        if (limit !== undefined && limit > 0) return events.slice(-limit)
        return events
      },
      deliverMainDirective: (input) => {
        this.audit.append('universe.main_directive', {
          targetSessionId: input.targetSessionId,
          mainSessionId: input.mainSessionId,
          adoptionId: input.adoptionId,
          text: input.text,
        }, 'main-agent')
        this.options.onMainDirective?.(input.targetSessionId, input.text)
      },
      forwardChildInputToMain: (input) => {
        this.audit.append('universe.child_forward', {
          mainSessionId: input.mainSessionId,
          fromSessionId: input.fromSessionId,
          adoptionId: input.adoptionId,
          count: input.texts.length,
        }, 'host')
        this.options.onChildForward?.(input.mainSessionId, input.fromSessionId, input.texts)
      },
      getSessionCwd: (sessionId) => {
        const session = this.ctx.sessions.get(SessionId(sessionId))
        return session?.header.cwd ?? this.cwd
      },
      onExplicitLeave: (sessionId) => {
        this.handleExplicitLeave(sessionId)
      },
    }
  }

  private handleExplicitLeave(sessionId: string): void {
    if (this.explicitLeaveInProgress.has(sessionId)) return
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) return
    this.clearSessionG2AutoApproval(sessionId)
    this.explicitLeaveInProgress.add(sessionId)
    try {
      this.ctx.permissionPresets.set(session, 'workspace-write')
      this.audit.append('universe.explicit_leave_restore', { sessionId, preset: 'workspace-write' }, 'user')
    } catch (error) {
      this.audit.append('universe.explicit_leave_restore_failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      }, 'host')
    } finally {
      this.explicitLeaveInProgress.delete(sessionId)
    }
  }

  private appendSessionEvent(sessionId: string, type: string, data: Record<string, unknown>): void {
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) {
      this.audit.append('host.event_skipped_missing_session', { sessionId, type }, 'host')
      return
    }
    try {
      switch (type) {
        case 'universe/adopt': {
          const parentSessionId = optionalStringField(data, 'parentSessionId')
          session.append('universe/adopt', {
            adoptionId: requireStringField(data, 'adoptionId'),
            mainAgentId: requireStringField(data, 'mainAgentId'),
            role: data['role'] === 'main' ? 'main' : 'child',
            policyVersion: requireStringField(data, 'policyVersion'),
            revision: requireNumberField(data, 'revision'),
            ...(parentSessionId !== undefined ? { parentSessionId } : {}),
          })
          return
        }
        case 'universe/leave': {
          session.append('universe/leave', {
            adoptionId: requireStringField(data, 'adoptionId'),
            reason: requireStringField(data, 'reason'),
            revision: requireNumberField(data, 'revision'),
          })
          return
        }
        case 'universe/status': {
          const mainAgentId = optionalStringField(data, 'mainAgentId')
          const missionId = optionalStringField(data, 'missionId')
          const resumeError = optionalStringField(data, 'resumeError')
          const rawBudget = data['tokenBudget']
          const tokenBudget = isRecord(rawBudget)
            ? {
              dailyLimit: requireNumberField(rawBudget, 'dailyLimit'),
              taskLimit: requireNumberField(rawBudget, 'taskLimit'),
            }
            : undefined
          session.append('universe/status', {
            adoptionId: requireStringField(data, 'adoptionId'),
            status: parseUniverseStatus(data['status']),
            revision: requireNumberField(data, 'revision'),
            ...(mainAgentId !== undefined ? { mainAgentId } : {}),
            ...(missionId !== undefined ? { missionId } : {}),
            ...(tokenBudget !== undefined ? { tokenBudget } : {}),
            ...(resumeError !== undefined ? { resumeError } : {}),
          })
          return
        }
        case 'agentos/main': {
          session.append('agentos/main', {
            marker: requireStringField(data, 'marker'),
            adoptionId: requireStringField(data, 'adoptionId'),
            revision: requireNumberField(data, 'revision'),
          })
          return
        }
        default: {
          this.audit.append('host.unknown_event_skipped', { sessionId, type }, 'host')
        }
      }
    } catch (error) {
      this.audit.append('host.event_append_failed', {
        sessionId,
        type,
        error: error instanceof Error ? error.message : String(error),
      }, 'host')
    }
  }
}



