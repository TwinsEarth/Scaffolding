/**
 * Mirrors explicitly owned W2M fleet devices into the Personal Agent Mesh registry
 * and moves mesh log cursors through an injected transport port.
 */

import { AgentOsError, isRecord, toIso, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type {
  MeshCursor,
  MeshLogBatch,
  MeshNodePlatform,
  MeshNodeRole,
  PersonalAgentMesh,
} from '@deepseek-ai/dsh-agentos-mesh'

const NODE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
const RESERVED_PREFIXES = ['ag_', 'main-', 'child-', 'session-'] as const

/**
 * W2M bridge payload shape accepted by fleet mirroring (status fields stay unknown and are parsed defensively).
 */
export type MeshFleetStatus = Readonly<Record<string, unknown>>

/**
 * Narrow W2M status source used by {@link MeshFleetSync}.
 */
export interface MeshFleetStatusSource {
  /** Query W2M device/status/task state. */
  status(): Promise<MeshFleetStatus>
}

/**
 * Optional out-of-band transport used to push a mesh log batch to an owned peer.
 */
export interface MeshFleetTransport {
  /**
   * Deliver one log batch to a peer device.
   * @param peerDeviceId - owned peer device id.
   * @param batch - exported mesh log batch.
   */
  sendBatch(peerDeviceId: string, batch: MeshLogBatch): Promise<void>
}

/**
 * Options for constructing a {@link MeshFleetSync}.
 */
export interface MeshFleetSyncOptions {
  /** Personal Agent Mesh control plane receiving mirrored device nodes and log batches. */
  readonly mesh: PersonalAgentMesh
  /** Narrow W2M status source (typically `controller.w2m`). */
  readonly w2m: MeshFleetStatusSource
  /** Explicit user-owned device whitelist; no other device is ever mirrored. */
  readonly ownedDeviceIds: readonly string[]
  /** Optional transport for {@link MeshFleetSync.pushTo}. */
  readonly transport?: MeshFleetTransport
  /** Audit ledger for fleet sync diagnostics. */
  readonly audit: AuditLedger
  /** Clock used for diagnostics timestamps. */
  readonly now?: () => number
  /** Consecutive missed syncs before a mirrored node is marked offline (default 2). */
  readonly offlineAfterMisses?: number
  /** Optional local node id recorded in diagnostics only. */
  readonly nodeId?: string
}

/**
 * Result of one {@link MeshFleetSync.syncOnce} pass.
 */
export interface MeshFleetSyncResult {
  /** Whether W2M was available for this pass. */
  readonly available: boolean
  /** Reason when unavailable. */
  readonly reason?: string
  /** Owned device ids refreshed in this pass. */
  readonly registered: readonly string[]
  /** Owned device ids that crossed the offline threshold in this pass. */
  readonly offline: readonly string[]
}

/**
 * Diagnostic snapshot of fleet mirroring and cursor state.
 */
export interface MeshFleetSyncSnapshot {
  /** Mirrored owned device ids known to this synchronizer. */
  readonly mirroredNodeIds: readonly string[]
  /** Consecutive misses per previously mirrored device id. */
  readonly misses: Readonly<Record<string, number>>
  /** Configured offline threshold. */
  readonly offlineAfterMisses: number
  /** Whether W2M was available on the last pass. */
  readonly available: boolean | null
  /** Last unavailable reason, if any. */
  readonly lastReason: string | null
  /** Timestamp of the last completed pass. */
  readonly lastCheckedAt: string | null
  /** Optional local node id, for diagnostics only. */
  readonly nodeId: string | null
}

type InferableRole = MeshNodeRole
type InferablePlatform = MeshNodePlatform

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return 'UNKNOWN'
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

function firstString(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function isValidDeviceId(deviceId: string): boolean {
  if (!NODE_ID_PATTERN.test(deviceId)) return false
  return !RESERVED_PREFIXES.some(prefix => deviceId.startsWith(prefix))
}

function inferRole(deviceName: string, explicit: unknown): InferableRole {
  if (typeof explicit === 'string') {
    switch (explicit) {
      case 'mothership':
      case 'desktop':
      case 'mobile':
      case 'compute':
      case 'edge':
        return explicit
      default:
        break
    }
  }
  const text = deviceName.toLowerCase()
  if (/(iphone|android|mobile|phone|ipad)/u.test(text)) return 'mobile'
  if (/(mothership|commander)/u.test(text)) return 'mothership'
  if (/(pve|linux|ubuntu|server|worker|compute)/u.test(text)) return 'compute'
  if (/(nas|edge|router|box)/u.test(text)) return 'edge'
  if (/(win|mac|darwin|desktop|laptop|pc)/u.test(text)) return 'desktop'
  return 'compute'
}

function inferPlatform(deviceName: string, explicit: unknown): InferablePlatform {
  if (typeof explicit === 'string') {
    switch (explicit) {
      case 'windows':
      case 'macos':
      case 'linux':
      case 'ios':
      case 'android':
      case 'unknown':
        return explicit
      default:
        break
    }
  }
  const text = deviceName.toLowerCase()
  if (/(win|windows)/u.test(text)) return 'windows'
  if (/(mac|macos|darwin|osx)/u.test(text)) return 'macos'
  if (/(linux|ubuntu|pve|debian)/u.test(text)) return 'linux'
  if (/(ios|iphone|ipad)/u.test(text)) return 'ios'
  if (/(android)/u.test(text)) return 'android'
  return 'unknown'
}

interface ParsedDeviceEntry {
  readonly id: string
  readonly name: string
  readonly role: unknown
  readonly platform: unknown
}

function parseDeviceEntry(entry: unknown): ParsedDeviceEntry | undefined {
  if (typeof entry === 'string') {
    const id = entry.trim()
    if (id === '') return undefined
    return { id, name: id, role: undefined, platform: undefined }
  }
  if (!isRecord(entry)) return undefined
  const id = firstString([entry['id'], entry['deviceId'], entry['nodeId'], entry['name']])
  if (id === undefined) return undefined
  const name = firstString([entry['name'], entry['displayName'], entry['id'], entry['deviceId']]) ?? id
  return { id, name, role: entry['role'], platform: entry['platform'] }
}

function extractDeviceEntries(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (!isRecord(raw)) return []
  const nested = raw['devices']
  if (Array.isArray(nested)) return nested
  if (typeof nested === 'string') return [nested]
  if (isRecord(nested)) {
    return Object.entries(nested).map(([key, value]) => {
      if (isRecord(value)) return { id: key, ...value }
      if (typeof value === 'string') return { id: key, name: value }
      return { id: key }
    })
  }
  if (Array.isArray(raw['items'])) return raw['items']
  if (firstString([raw['id'], raw['deviceId'], raw['nodeId'], raw['name']]) !== undefined) return [raw]
  const entries = Object.entries(raw)
  if (entries.length === 0) return []
  return entries.map(([key, value]) => {
    if (isRecord(value)) return { id: key, ...value }
    if (typeof value === 'string') return { id: key, name: value }
    return { id: key }
  })
}

/**
 * Owned-device-only W2M fleet mirror plus cursor export/import/push helpers.
 * Devices are always registered as `owned:true, trust:'restricted', isLocal:false`;
 * trust promotion is never automatic.
 */
export class MeshFleetSync {
  private readonly mesh: PersonalAgentMesh
  private readonly w2m: MeshFleetStatusSource
  private readonly ownedDeviceIds: Set<string>
  private readonly transport: MeshFleetTransport | undefined
  private readonly audit: AuditLedger
  private readonly now: () => number
  private readonly offlineAfterMisses: number
  private readonly nodeId: string | undefined
  private readonly mirrored = new Set<string>()
  private readonly misses = new Map<string, number>()
  private lastAvailable: boolean | null = null
  private lastReason: string | null = null
  private lastCheckedAt: string | null = null

  /**
   * @param options - mesh, W2M status source, owned whitelist, optional transport/audit/clock.
   */
  constructor(options: MeshFleetSyncOptions) {
    const threshold = options.offlineAfterMisses ?? 2
    if (!Number.isSafeInteger(threshold) || threshold < 1) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'offlineAfterMisses 必须是 >= 1 的整数', {
        offlineAfterMisses: threshold,
      })
    }
    this.mesh = options.mesh
    this.w2m = options.w2m
    this.ownedDeviceIds = new Set(options.ownedDeviceIds.map(id => id.trim()).filter(id => id !== ''))
    this.transport = options.transport
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
    this.offlineAfterMisses = threshold
    this.nodeId = options.nodeId
    for (const node of this.mesh.registry.listNodes()) {
      if (node.labels['source'] === 'w2m') this.mirrored.add(node.nodeId)
    }
  }

  /**
   * Poll W2M once and mirror only explicitly owned devices.
   * Unavailable W2M, invalid ids, and registry failures are audited and never throw out of this method.
   * @returns owned registration/offline transitions from this pass.
   */
  async syncOnce(): Promise<MeshFleetSyncResult> {
    this.lastCheckedAt = toIso(this.now())
    let raw: MeshFleetStatus
    try {
      raw = await this.w2m.status()
    } catch (error) {
      const reason = errorMessageOf(error)
      this.lastAvailable = false
      this.lastReason = reason
      this.audit.append('mesh.fleet.unavailable', {
        reason,
        code: errorCodeOf(error),
        ...(this.nodeId === undefined ? {} : { nodeId: this.nodeId }),
      }, 'host', this.now())
      return { available: false, reason, registered: [], offline: [] }
    }
    if (raw['available'] !== true) {
      const reason = typeof raw['reason'] === 'string' ? raw['reason'] : 'w2m-unavailable'
      this.lastAvailable = false
      this.lastReason = reason
      this.audit.append('mesh.fleet.unavailable', {
        reason,
        ...(this.nodeId === undefined ? {} : { nodeId: this.nodeId }),
      }, 'host', this.now())
      return { available: false, reason, registered: [], offline: [] }
    }
    this.lastAvailable = true
    this.lastReason = null
    const entries = extractDeviceEntries(raw['devices'])
    const presentOwned = new Set<string>()
    const registered: string[] = []
    for (const entry of entries) {
      const parsed = parseDeviceEntry(entry)
      if (parsed === undefined) {
        this.audit.append('mesh.fleet.invalid_device', { reason: 'entry-without-id' }, 'host', this.now())
        continue
      }
      if (!isValidDeviceId(parsed.id)) {
        this.audit.append('mesh.fleet.invalid_device', { deviceId: parsed.id, reason: 'invalid-node-id' }, 'host', this.now())
        continue
      }
      if (!this.ownedDeviceIds.has(parsed.id)) continue
      if (presentOwned.has(parsed.id)) continue
      presentOwned.add(parsed.id)
      try {
        const node = this.mesh.registry.registerNode({
          nodeId: parsed.id,
          displayName: parsed.name,
          role: inferRole(`${parsed.name} ${parsed.id}`, parsed.role),
          platform: inferPlatform(`${parsed.name} ${parsed.id}`, parsed.platform),
          owned: true,
          trust: 'restricted',
          isLocal: false,
          capabilities: ['remote-exec'],
          isolationTiers: ['process'],
          labels: { source: 'w2m' },
        })
        this.mesh.registry.heartbeat(node.nodeId, { status: 'online' })
        this.mirrored.add(node.nodeId)
        this.misses.set(node.nodeId, 0)
        registered.push(node.nodeId)
      } catch (error) {
        this.audit.append('mesh.fleet.mirror_failed', {
          deviceId: parsed.id,
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host', this.now())
      }
    }
    const offline: string[] = []
    for (const nodeId of [...this.mirrored]) {
      if (presentOwned.has(nodeId)) continue
      const nextMisses = (this.misses.get(nodeId) ?? 0) + 1
      this.misses.set(nodeId, nextMisses)
      if (nextMisses < this.offlineAfterMisses) continue
      try {
        const node = this.mesh.registry.getNode(nodeId)
        if (node === undefined) continue
        if (node.status === 'offline') continue
        this.mesh.registry.heartbeat(nodeId, { status: 'offline' })
        offline.push(nodeId)
        this.audit.append('mesh.fleet.device_offline', { nodeId, misses: nextMisses }, 'host', this.now())
      } catch (error) {
        this.audit.append('mesh.fleet.mirror_failed', {
          deviceId: nodeId,
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host', this.now())
      }
    }
    this.audit.append('mesh.fleet.sync_completed', {
      registered: registered.length,
      offline: offline.length,
      checkedAt: this.lastCheckedAt,
    }, 'host', this.now())
    return { available: true, registered, offline }
  }

  /**
   * Export the local mesh log since the supplied cursors.
   * @param cursors - per-stream cursors; omitted exports from the beginning.
   * @returns mesh log batch.
   */
  exportBatch(cursors?: Readonly<Record<string, MeshCursor>>): MeshLogBatch {
    return this.mesh.log.exportSince(cursors ?? {})
  }

  /**
   * Import a mesh log batch idempotently and audit the result.
   * @param batch - mesh log batch from a peer.
   * @returns imported/skipped counts.
   */
  ingestBatch(batch: MeshLogBatch): { readonly imported: number; readonly skipped: number } {
    try {
      const result = this.mesh.log.importBatch(batch)
      this.audit.append('mesh.fleet.imported', {
        imported: result.imported,
        skipped: result.skipped,
      }, 'host', this.now())
      return result
    } catch (error) {
      this.audit.append('mesh.fleet.import_failed', {
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      }, 'host', this.now())
      if (error instanceof AgentOsError) throw error
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `网格日志批次导入失败：${errorMessageOf(error)}`)
    }
  }

  /**
   * Push exported events to an owned peer through the injected transport port.
   * Fails closed with a typed error when no transport was configured.
   * @param peerDeviceId - owned peer device id.
   * @param cursors - optional source cursors.
   */
  async pushTo(
    peerDeviceId: string,
    cursors?: Readonly<Record<string, MeshCursor>>,
  ): Promise<void> {
    if (this.transport === undefined) {
      this.audit.append('mesh.fleet.push_unavailable', { peerDeviceId, reason: 'transport-missing' }, 'host', this.now())
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未配置网格舰队传输端口，拒绝推送日志批次', {
        peerDeviceId,
      })
    }
    if (!isValidDeviceId(peerDeviceId)) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `无效的网格节点标识：${peerDeviceId}`, { nodeId: peerDeviceId })
    }
    const batch = this.exportBatch(cursors)
    try {
      await this.transport.sendBatch(peerDeviceId, batch)
      this.audit.append('mesh.fleet.pushed', {
        peerDeviceId,
        eventCount: batch.events.length,
      }, 'host', this.now())
    } catch (error) {
      this.audit.append('mesh.fleet.push_failed', {
        peerDeviceId,
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      }, 'host', this.now())
      if (error instanceof AgentOsError) throw error
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `网格日志批次推送失败：${errorMessageOf(error)}`, {
        peerDeviceId,
      })
    }
  }

  /**
   * Return a diagnostic snapshot without device credentials.
   * @returns mirrored nodes, miss counters, and last pass status.
   */
  snapshot(): MeshFleetSyncSnapshot {
    const misses: Record<string, number> = {}
    for (const [nodeId, count] of this.misses) misses[nodeId] = count
    return {
      mirroredNodeIds: [...this.mirrored].sort((left, right) => left.localeCompare(right)),
      misses,
      offlineAfterMisses: this.offlineAfterMisses,
      available: this.lastAvailable,
      lastReason: this.lastReason,
      lastCheckedAt: this.lastCheckedAt,
      nodeId: this.nodeId ?? null,
    }
  }
}
