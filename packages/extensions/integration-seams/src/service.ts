/**
 * `ctx.integrationSeams` — factory and registry service wiring external components
 * through explicit seams (network: W2M/IM2A, execution: LayerFS on ExecutionBroker,
 * verification: Rattle promotion gate) instead of bloating the core runtime.
 *
 * @module @deepseek-ai/dsh-integration-seams/service
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  ExecutionBackend,
  LayerFsCheckpointBridge,
  RattlePromotionGate,
} from '@deepseek-ai/dsh-execution-broker'
import { HashChainAuditLog, type AuditEntry } from '@deepseek-ai/dsh-extension-trust'
import z from '@deepseek-ai/schemastery'
import {
  LayerFsCheckpointBridgeAdapter,
  LayerFsWorkspaceBackend,
  type LayerFsBackendOptions,
  type LayerFsPort,
} from './layerfs-seam.ts'
import {
  Im2aNetworkSeam,
  type Im2aSeamOptions,
  type NetworkSeam,
  W2mNetworkSeam,
  type W2mSeamOptions,
} from './network-seam.ts'
import { RattleVerificationSeam, type RattleSeamOptions } from './rattle-seam.ts'
import { IntegrationSeamsError, type IntegrationSeamsConfig, type NetworkSeamInfo } from './types.ts'

/** Structural slice of `ctx.executionBroker` needed to attach seams. */
export interface BrokerAttachTarget {
  registerBackend(backend: ExecutionBackend): void
  attachLayerFs(layerfs: LayerFsCheckpointBridge): void
  attachPromotionGate(gate: RattlePromotionGate): void
}

/** Factory options for `createLayerFsBackend` (LayerFS port optional when mounted on `ctx`). */
export interface LayerFsBackendFactoryOptions {
  readonly layerfs?: LayerFsPort | undefined
  readonly id?: string
  readonly sessionId?: string
  readonly defaultStore?: string
  readonly sandbox?: string
  readonly hostWorkspacePath?: string
  readonly isolationLevel?: LayerFsBackendOptions['isolationLevel']
  readonly persistenceMode?: LayerFsBackendOptions['persistenceMode']
  readonly networkPolicies?: LayerFsBackendOptions['networkPolicies']
  readonly cost?: number
}

/** Factory options for `createLayerFsBridge`. */
export interface LayerFsBridgeFactoryOptions {
  readonly layerfs?: LayerFsPort | undefined
  readonly defaultStore?: string | undefined
}

/** Options for `attachToBroker` — selects which seams to wire onto a broker. */
export interface AttachToBrokerOptions {
  readonly broker?: BrokerAttachTarget | undefined
  readonly layerfs?: LayerFsPort | undefined
  readonly layerfsBackendOptions?: Partial<Omit<LayerFsBackendOptions, 'layerfs'>> | undefined
  readonly rattle?: RattleSeamOptions | undefined
  readonly attachLayerFsBackend?: boolean
  readonly attachCheckpointBridge?: boolean
  readonly attachRattleGate?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    integrationSeams: IntegrationSeamsService
  }
}

function isLayerFsPort(value: unknown): value is LayerFsPort {
  if (value === null || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec['status'] === 'function' && typeof rec['workspace'] === 'function'
    && typeof rec['checkpoint'] === 'function' && typeof rec['history'] === 'function'
    && typeof rec['branch'] === 'function'
}

function isBrokerTarget(value: unknown): value is BrokerAttachTarget {
  if (value === null || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec['registerBackend'] === 'function' && typeof rec['attachLayerFs'] === 'function'
    && typeof rec['attachPromotionGate'] === 'function'
}

/**
 * `ctx.integrationSeams` service: constructs and tracks network/execution/verification
 * seam adapters, records seam lifecycle events to a hash-chained audit log, and can
 * attach them to `ctx.executionBroker` on demand (never auto-mounted by default).
 */
export class IntegrationSeamsService extends Service {
  /** Schemastery configuration schema for `integrationSeams`. */
  static Config: z<IntegrationSeamsConfig> = z.object({
    dataDir: z.string().default(''),
    defaultStore: z.string().default('scaffold'),
    layerfsSandbox: z.string().default(''),
    layerfsHostWorkspace: z.string().default(''),
    layerfsIsolation: z.string().default('process'),
  })

  private readonly auditLog: HashChainAuditLog
  private readonly defaultStore: string
  private readonly layerfsSandbox: string
  private readonly layerfsHostWorkspace: string
  private readonly layerfsIsolation: string
  private readonly networkSeams = new Map<string, NetworkSeam>()
  private readonly serviceLookup: (serviceKey: string) => unknown

  /**
   * Construct and mount `ctx.integrationSeams`.
   * @param ctx - Cordis context.
   * @param config - validated configuration.
   */
  constructor(ctx: Context, config: IntegrationSeamsConfig) {
    super(ctx, 'integrationSeams')
    const dataDir = config.dataDir !== '' ? resolve(config.dataDir) : resolve(process.cwd(), '.scaffold', 'integration-seams')
    mkdirSync(dataDir, { recursive: true })
    this.auditLog = new HashChainAuditLog(join(dataDir, 'audit.jsonl'))
    this.defaultStore = config.defaultStore !== '' ? config.defaultStore : 'scaffold'
    this.layerfsSandbox = config.layerfsSandbox
    this.layerfsHostWorkspace = config.layerfsHostWorkspace
    this.layerfsIsolation = config.layerfsIsolation
    this.serviceLookup = (serviceKey: string): unknown => {
      const service: unknown = ctx.get(serviceKey, false)
      return service
    }
  }

  /**
   * Create, register and audit a W2M network seam.
   * @param options - W2M bridge or adapter and allowed targets.
   * @returns Created W2M network seam.
   */
  createW2mSeam(options: W2mSeamOptions): W2mNetworkSeam {
    const seam = new W2mNetworkSeam(options)
    this.networkSeams.set(seam.id, seam)
    this.auditLog.append('network.seam.created', 'ctx.integrationSeams', `Created W2M network seam ${seam.id}`, {
      id: seam.id,
      family: 'w2m',
      allowedTargetCount: options.allowedTargets.length,
    })
    return seam
  }

  /**
   * Create, register and audit an IM2A network seam.
   * @param options - IM2A endpoint, token env var and allowed targets.
   * @returns Created IM2A network seam.
   */
  createIm2aSeam(options: Im2aSeamOptions): Im2aNetworkSeam {
    const seam = new Im2aNetworkSeam(options)
    this.networkSeams.set(seam.id, seam)
    this.auditLog.append('network.seam.created', 'ctx.integrationSeams', `Created IM2A network seam ${seam.id}`, {
      id: seam.id,
      family: 'im2a',
      allowedTargetCount: options.allowedTargets.length,
    })
    return seam
  }

  /**
   * Look up a registered network seam by id.
   * @param id - seam identifier.
   * @returns Registered network seam.
   */
  getNetworkSeam(id: string): NetworkSeam {
    const seam = this.networkSeams.get(id)
    if (seam === undefined) throw new IntegrationSeamsError(`Network seam not found: ${id}`, 'SEAM_NOT_FOUND')
    return seam
  }

  /**
   * List registered network seams with metadata (allowlist count, family, closed state).
   * @returns Array of seam info records.
   */
  listNetworkSeams(): NetworkSeamInfo[] {
    return [...this.networkSeams.values()].map(seam => ({
      id: seam.id,
      family: seam.family,
      allowedTargetCount: seam.allowedTargetCount,
      closed: seam.closed,
    }))
  }

  /**
   * Check target allowlist policy for a registered network seam.
   * @param id - registered seam id.
   * @param target - target identifier to evaluate.
   * @returns true when target is allowed by that seam.
   */
  networkTargetAllowed(id: string, target: string): boolean {
    return this.getNetworkSeam(id).allowsTarget(target)
  }

  /**
   * Close and remove a registered network seam.
   * @param id - seam identifier.
   * @returns true when a seam was found and removed.
   */
  removeNetworkSeam(id: string): boolean {
    const seam = this.networkSeams.get(id)
    if (seam === undefined) return false
    seam.close()
    this.networkSeams.delete(id)
    this.auditLog.append('network.seam.removed', 'ctx.integrationSeams', `Removed network seam ${id}`, { id })
    return true
  }

  private resolveLayerFsPort(explicit?: LayerFsPort): LayerFsPort {
    if (explicit !== undefined) return explicit
    for (const key of ['layerfs', 'layerFs']) {
      const candidate: unknown = this.serviceLookup(key)
      if (isLayerFsPort(candidate)) return candidate
    }
    throw new IntegrationSeamsError('LayerFS port unavailable: pass options.layerfs or mount LayerFsService on ctx', 'LAYERFS_UNAVAILABLE')
  }

  /**
   * Create a LayerFS `ExecutionBackend` adapter backed by a LayerFS port (explicit or on `ctx`).
   * @param options - optional LayerFS port override and backend policy options.
   * @returns LayerFS workspace `ExecutionBackend`.
   */
  createLayerFsBackend(options: LayerFsBackendFactoryOptions = {}): LayerFsWorkspaceBackend {
    const layerfs = this.resolveLayerFsPort(options.layerfs)
    const isolationLevel = options.isolationLevel
      ?? (this.layerfsIsolation === 'container' || this.layerfsIsolation === 'vm' || this.layerfsIsolation === 'none'
        ? this.layerfsIsolation
        : 'process')
    const sandbox = options.sandbox ?? (this.layerfsSandbox !== '' ? this.layerfsSandbox : undefined)
    const hostWorkspacePath = options.hostWorkspacePath ?? (this.layerfsHostWorkspace !== '' ? this.layerfsHostWorkspace : undefined)
    const backend = new LayerFsWorkspaceBackend({
      layerfs,
      ...(options.id === undefined ? {} : { id: options.id }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      defaultStore: options.defaultStore ?? this.defaultStore,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(hostWorkspacePath === undefined ? {} : { hostWorkspacePath }),
      isolationLevel,
      ...(options.persistenceMode === undefined ? {} : { persistenceMode: options.persistenceMode }),
      ...(options.networkPolicies === undefined ? {} : { networkPolicies: options.networkPolicies }),
      ...(options.cost === undefined ? {} : { cost: options.cost }),
    })
    this.auditLog.append('execution.seam.backend.created', 'ctx.integrationSeams', `Created LayerFS execution backend ${backend.id}`, {
      id: backend.id,
      isolation: backend.descriptor.isolation,
    })
    return backend
  }

  /**
   * Create a `LayerFsCheckpointBridge` adapter (normalizes project/branch/label/agentId for LayerFS).
   * @param options - optional LayerFS port and default store override.
   * @returns LayerFS checkpoint bridge for `ExecutionBroker.attachLayerFs`.
   */
  createLayerFsBridge(options: LayerFsBridgeFactoryOptions = {}): LayerFsCheckpointBridge {
    const layerfs = this.resolveLayerFsPort(options.layerfs)
    return new LayerFsCheckpointBridgeAdapter({ layerfs, defaultStore: options.defaultStore ?? this.defaultStore })
  }

  /**
   * Create a Rattle verification seam (`verifyBundle`, `prove`, `createPromotionGate`).
   * @param options - policy, external verifier and cache options.
   * @returns Rattle verification seam instance.
   */
  createRattleSeam(options: RattleSeamOptions = {}): RattleVerificationSeam {
    this.auditLog.append('verification.seam.created', 'ctx.integrationSeams', 'Created Rattle verification seam', {
      requireProvedCache: options.requireProvedCache ?? false,
      hasExternalVerifier: options.verifier !== undefined,
    })
    return new RattleVerificationSeam(options)
  }

  /**
   * Attach LayerFS backend, LayerFS checkpoint bridge and/or Rattle promotion gate
   * onto `ctx.executionBroker` (or an explicit `options.broker`).
   * @param options - seam ports and toggles.
   * @returns Summary flags of what was attached.
   */
  attachToBroker(options: AttachToBrokerOptions = {}): {
    readonly backendRegistered: boolean
    readonly checkpointBridgeAttached: boolean
    readonly promotionGateAttached: boolean
  } {
    const brokerCandidate: unknown = options.broker ?? this.serviceLookup('executionBroker')
    if (!isBrokerTarget(brokerCandidate)) {
      throw new IntegrationSeamsError('ctx.executionBroker is not available for seam attachment', 'BROKER_UNAVAILABLE')
    }
    const broker = options.broker ?? brokerCandidate
    let backendRegistered = false
    let checkpointBridgeAttached = false
    let promotionGateAttached = false

    if (options.attachLayerFsBackend !== false || options.attachCheckpointBridge !== false) {
      const layerfs = this.resolveLayerFsPort(options.layerfs)
      if (options.attachLayerFsBackend !== false) {
        const baseOpts = options.layerfsBackendOptions ?? {}
        const backend = this.createLayerFsBackend({ ...baseOpts, layerfs })
        broker.registerBackend(backend)
        backendRegistered = true
      }
      if (options.attachCheckpointBridge !== false) {
        broker.attachLayerFs(new LayerFsCheckpointBridgeAdapter({ layerfs, defaultStore: this.defaultStore }))
        checkpointBridgeAttached = true
      }
    }
    if (options.attachRattleGate !== false) {
      const rattle = this.createRattleSeam(options.rattle ?? {})
      broker.attachPromotionGate(rattle.createPromotionGate())
      promotionGateAttached = true
    }
    this.auditLog.append('seams.attached.to.broker', 'ctx.integrationSeams', 'Attached integration seams to execution broker', {
      backendRegistered,
      checkpointBridgeAttached,
      promotionGateAttached,
    })
    return { backendRegistered, checkpointBridgeAttached, promotionGateAttached }
  }

  /**
   * List audit entries written by this service.
   * @returns Audit log entries.
   */
  auditEntries(): AuditEntry[] {
    return [...this.auditLog.list()]
  }

  /**
   * Verify integrity of the service's hash-chained audit log.
   * @returns `{ ok, length, firstBadSeq }` verification result.
   */
  verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    return this.auditLog.verify()
  }
}

export default IntegrationSeamsService
