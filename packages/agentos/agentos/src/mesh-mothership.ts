/**
 * Local mothership bootstrap for the Personal Agent Mesh control plane: registers
 * the local device as an owned/trusted mothership node, claims or renews the
 * single leader lease without stealing another valid leader, and tears the node
 * down cleanly on runtime dispose.
 *
 * @module @deepseek-ai/dsh-agentos/mesh-mothership
 */

import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import type {
  MeshLeader,
  MeshNode,
  MeshNodePlatform,
  PersonalAgentMesh,
} from '@deepseek-ai/dsh-agentos-mesh'

/** Default local heartbeat interval in milliseconds. */
const DEFAULT_HEARTBEAT_MS = 10_000
/** Default leader lease duration in milliseconds. */
const DEFAULT_LEASE_MS = 30_000
/** Minimum allowed heartbeat interval in milliseconds. */
const MIN_HEARTBEAT_MS = 1_000
/** Node id grammar mirrored from the mesh registry. */
const NODE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
/** Prefixes reserved by the mesh registry for agents/sessions. */
const RESERVED_NODE_PREFIXES = ['ag_', 'main-', 'child-', 'session-'] as const
/** Default capabilities advertised by the local mothership node. */
const DEFAULT_CAPABILITIES: readonly string[] = ['filesystem', 'shell']

/**
 * Options for constructing a {@link MeshMothership}.
 */
export interface MeshMothershipOptions {
  /** Mesh control plane whose registry this bootstrap drives. */
  readonly mesh: PersonalAgentMesh
  /** Shared append-only audit ledger. */
  readonly audit: AuditLedger
  /** Runtime data directory used to derive a deterministic default node id. */
  readonly dataDir: string
  /** Explicit local node id; defaults to `mothership-<12 hex>` from hostname + dataDir. */
  readonly nodeId?: string
  /** Heartbeat interval in milliseconds (>= 1000; default 10000). */
  readonly heartbeatMs?: number
  /** Leader lease duration in milliseconds (>= heartbeat * 2; default 30000). */
  readonly leaseMs?: number
  /** Capabilities advertised by the local node (default `['filesystem', 'shell']`). */
  readonly capabilities?: readonly string[]
  /** Platform reported for the local node; defaults from `process.platform`. */
  readonly platform?: MeshNodePlatform
}

/**
 * Serializable diagnostics snapshot of the mothership bootstrap.
 */
export interface MeshMothershipSnapshot {
  /** Local node identifier. */
  readonly nodeId: string
  /** Whether the bootstrap timer is running. */
  readonly started: boolean
  /** Configured heartbeat interval in milliseconds. */
  readonly heartbeatMs: number
  /** Configured leader lease duration in milliseconds. */
  readonly leaseMs: number
  /** Platform reported by the local node. */
  readonly platform: MeshNodePlatform
  /** Capabilities advertised by the local node. */
  readonly capabilities: readonly string[]
  /** Current active leader lease, or null. */
  readonly leader: MeshLeader | null
  /** Current local node card, or undefined before start. */
  readonly node: MeshNode | undefined
}

/**
 * Map a Node.js `process.platform` value onto the mesh platform vocabulary.
 * @param platform - host platform string (`process.platform`).
 * @returns mesh node platform (`macos` / `windows` / `linux`) or `unknown`.
 */
export function mapHostPlatform(platform: string): MeshNodePlatform {
  switch (platform) {
    case 'darwin':
      return 'macos'
    case 'win32':
      return 'windows'
    case 'linux':
      return 'linux'
    default:
      return 'unknown'
  }
}

function deriveNodeId(dataDir: string): string {
  const digest = createHash('sha256').update(`${hostname()}\0${resolve(dataDir)}`).digest('hex')
  return `mothership-${digest.slice(0, 12)}`
}

function assertValidNodeId(nodeId: string): void {
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `无效的网格节点标识：${nodeId}`, { nodeId })
  }
  if (RESERVED_NODE_PREFIXES.some(prefix => nodeId.startsWith(prefix))) {
    throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `节点标识 ${nodeId} 属于 Agent 或会话保留前缀，禁止作为设备 ID`, { nodeId })
  }
}

function normalizeCapabilities(values: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed !== '') seen.add(trimmed)
  }
  return Object.freeze([...seen])
}

function validateTiming(heartbeatMs: number, leaseMs: number): void {
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < MIN_HEARTBEAT_MS) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `meshHeartbeatMs 必须为不小于 ${MIN_HEARTBEAT_MS} 的整数`, { heartbeatMs })
  }
  if (!Number.isInteger(leaseMs) || leaseMs < heartbeatMs * 2) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'meshLeaseMs 必须为整数且不小于 heartbeatMs 的两倍', { heartbeatMs, leaseMs })
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

/**
 * Owns the local mothership node card and leader lease lifecycle.
 */
export class MeshMothership {
  /** Local mesh node identifier. */
  readonly nodeId: string
  /** Configured heartbeat interval in milliseconds. */
  readonly heartbeatMs: number
  /** Configured leader lease duration in milliseconds. */
  readonly leaseMs: number
  /** Platform reported by the local node. */
  readonly platform: MeshNodePlatform
  /** Capabilities advertised by the local node. */
  readonly capabilities: readonly string[]

  private readonly mesh: PersonalAgentMesh
  private readonly audit: AuditLedger
  private timer: ReturnType<typeof setInterval> | undefined
  private started = false

  /**
   * Construct the bootstrap without touching the registry until {@link start}.
   * @param options - mesh, audit, data directory and optional identity/timing overrides.
   */
  constructor(options: MeshMothershipOptions) {
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
    validateTiming(heartbeatMs, leaseMs)
    const nodeId = options.nodeId ?? deriveNodeId(options.dataDir)
    assertValidNodeId(nodeId)
    this.mesh = options.mesh
    this.audit = options.audit
    this.nodeId = nodeId
    this.heartbeatMs = heartbeatMs
    this.leaseMs = leaseMs
    this.platform = options.platform ?? mapHostPlatform(process.platform)
    this.capabilities = normalizeCapabilities(options.capabilities ?? DEFAULT_CAPABILITIES)
  }

  /**
   * Register/refresh the local mothership node and claim or renew leadership when allowed.
   * Idempotent while already started.
   */
  start(): void {
    if (this.started) return
    this.started = true
    try {
      this.registerAndClaim()
    } catch (error) {
      this.started = false
      this.audit.append('mesh.mothership.start_failed', {
        nodeId: this.nodeId,
        error: errorMessage(error),
      }, 'host')
      throw error
    }
    this.timer = setInterval(() => {
      this.tick()
    }, this.heartbeatMs)
    this.timer.unref()
    this.audit.append('mesh.mothership.started', {
      nodeId: this.nodeId,
      heartbeatMs: this.heartbeatMs,
      leaseMs: this.leaseMs,
      leader: this.leader()?.nodeId ?? null,
    }, 'host')
  }

  /**
   * Stop the heartbeat timer and mark the local node offline (safe to call repeatedly).
   */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (!this.started) return
    this.started = false
    try {
      this.mesh.registry.setStatus(this.nodeId, 'offline')
      this.audit.append('mesh.mothership.stopped', { nodeId: this.nodeId }, 'host')
    } catch (error) {
      this.audit.append('mesh.mothership.stop_failed', {
        nodeId: this.nodeId,
        error: errorMessage(error),
      }, 'host')
    }
  }

  /**
   * Heartbeat the local node and renew/claim leadership once when no valid other leader holds it.
   * Failures are audited rather than thrown so timers never crash the host.
   */
  tick(): void {
    if (!this.started) return
    try {
      this.mesh.registry.getNode(this.nodeId)
      this.mesh.registry.heartbeat(this.nodeId, { status: 'online', leaseTtlMs: this.leaseMs })
      const active = this.mesh.registry.activeLeader()
      if (active === null) {
        const claimed = this.mesh.registry.claimLeadership(this.nodeId, { leaseMs: this.leaseMs })
        this.audit.append('mesh.mothership.leader_claimed', {
          nodeId: this.nodeId,
          epoch: claimed.epoch,
        }, 'host')
        return
      }
      if (active.nodeId === this.nodeId) {
        this.mesh.registry.renewLeadership(this.nodeId, active.epoch, this.leaseMs)
      }
    } catch (error) {
      this.audit.append('mesh.mothership.tick_failed', {
        nodeId: this.nodeId,
        error: errorMessage(error),
      }, 'host')
    }
  }

  /**
   * Return the current active leader lease.
   * @returns active leader lease or null.
   */
  leader(): MeshLeader | null {
    return this.mesh.leader()
  }

  /**
   * Return the current local node card.
   * @returns local node card, or undefined before start.
   */
  node(): MeshNode | undefined {
    return this.mesh.registry.getNode(this.nodeId)
  }

  /**
   * Build a serializable diagnostics snapshot without secrets.
   * @returns mothership state summary.
   */
  snapshot(): MeshMothershipSnapshot {
    return {
      nodeId: this.nodeId,
      started: this.started,
      heartbeatMs: this.heartbeatMs,
      leaseMs: this.leaseMs,
      platform: this.platform,
      capabilities: [...this.capabilities],
      leader: this.leader(),
      node: this.node(),
    }
  }

  private registerAndClaim(): void {
    this.mesh.registry.registerNode({
      nodeId: this.nodeId,
      displayName: hostname(),
      role: 'mothership',
      platform: this.platform,
      owned: true,
      trust: 'trusted',
      capabilities: [...this.capabilities],
      isolationTiers: ['directory', 'process'],
      maxConcurrent: 1,
      isLocal: true,
      leaseTtlMs: this.leaseMs,
    })
    const active = this.mesh.registry.activeLeader()
    if (active === null) {
      const claimed = this.mesh.registry.claimLeadership(this.nodeId, { leaseMs: this.leaseMs })
      this.audit.append('mesh.mothership.leader_claimed', {
        nodeId: this.nodeId,
        epoch: claimed.epoch,
      }, 'host')
      return
    }
    if (active.nodeId === this.nodeId) {
      this.mesh.registry.renewLeadership(this.nodeId, active.epoch, this.leaseMs)
      return
    }
    this.audit.append('mesh.mothership.leader_held_elsewhere', {
      nodeId: this.nodeId,
      leaderNodeId: active.nodeId,
      epoch: active.epoch,
    }, 'host')
  }
}
