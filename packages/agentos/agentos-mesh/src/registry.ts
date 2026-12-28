/**
 * Persistent mesh node registry and single-leader lease/fencing store.
 *
 * One Personal Agent Mesh owns one commander identity. Device shells register a
 * card with capabilities, trust tier, isolation tiers and a heartbeat lease. At
 * most one shell can hold the active leader lease; every leadership claim bumps
 * a monotonically increasing fencing epoch.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/registry
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AgentOsError,
  isRecord,
  randomId,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import {
  MESH_PROTOCOL_VERSION,
  type MeshHeartbeatPatch,
  type MeshIdentity,
  type MeshIsolationTier,
  type MeshLeader,
  type MeshNode,
  type MeshNodePlatform,
  type MeshNodeRole,
  type MeshNodeStatus,
  type MeshRegistryOptions,
  type MeshRegistrySnapshot,
  type MeshTrustTier,
  type RegisterMeshNodeInput,
} from './types.ts'

const RESERVED_NODE_PREFIXES = ['ag_', 'main-', 'child-', 'session-'] as const
const NODE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u

function parseRole(value: unknown): MeshNodeRole | null {
  switch (value) {
    case 'mothership':
    case 'desktop':
    case 'mobile':
    case 'compute':
    case 'edge':
      return value
    default:
      return null
  }
}

function parsePlatform(value: unknown): MeshNodePlatform | null {
  switch (value) {
    case 'windows':
    case 'macos':
    case 'linux':
    case 'ios':
    case 'android':
    case 'unknown':
      return value
    default:
      return null
  }
}

function parseTrust(value: unknown): MeshTrustTier | null {
  switch (value) {
    case 'trusted':
    case 'restricted':
    case 'untrusted':
      return value
    default:
      return null
  }
}

function parseStatus(value: unknown): MeshNodeStatus | null {
  switch (value) {
    case 'online':
    case 'offline':
    case 'draining':
    case 'quarantined':
      return value
    default:
      return null
  }
}

function parseIsolation(value: unknown): MeshIsolationTier | null {
  switch (value) {
    case 'directory':
    case 'process':
    case 'wengcheng':
    case 'container':
      return value
    default:
      return null
  }
}

function normalizeStringList(values: readonly string[] | undefined): string[] {
  if (values === undefined) return []
  const seen = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed !== '') seen.add(trimmed)
  }
  return [...seen]
}

function normalizeIsolationTiers(
  values: readonly MeshIsolationTier[] | undefined,
  fallback: readonly MeshIsolationTier[],
): MeshIsolationTier[] {
  if (values === undefined) return [...fallback]
  const seen = new Set<MeshIsolationTier>()
  for (const raw of values) {
    const parsed = parseIsolation(raw)
    if (parsed !== null) seen.add(parsed)
  }
  return seen.size > 0 ? [...seen] : [...fallback]
}

function normalizeLabels(
  labels: Readonly<Record<string, string>> | undefined,
  fallback: Readonly<Record<string, string>>,
): Record<string, string> {
  if (labels === undefined) return { ...fallback }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(labels)) {
    if (key.trim() !== '' && typeof value === 'string') result[key] = value
  }
  return result
}

function cloneNode(node: MeshNode): MeshNode {
  return {
    ...node,
    capabilities: [...node.capabilities],
    isolationTiers: [...node.isolationTiers],
    labels: { ...node.labels },
  }
}

function cloneLeader(leader: MeshLeader): MeshLeader {
  return { ...leader }
}

/**
 * Validate a node id and reject identifiers reserved for agents, sessions, or AgentNet.
 * @param nodeId - candidate device id.
 * @param isReservedId - optional host-supplied reserved-id predicate.
 */
function assertValidNodeId(nodeId: string, isReservedId?: (candidate: string) => boolean): void {
  if (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId)) {
    throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `无效的网格节点标识：${nodeId}`, { nodeId })
  }
  if (RESERVED_NODE_PREFIXES.some(prefix => nodeId.startsWith(prefix)) || isReservedId?.(nodeId) === true) {
    throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `节点标识 ${nodeId} 属于 Agent 或会话保留前缀，禁止作为设备 ID`, { nodeId })
  }
}

interface StoredRegistryState {
  readonly protocolVersion: string
  readonly identity: MeshIdentity
  readonly leader: MeshLeader | null
  readonly lastEpoch: number
  readonly nodes: MeshNode[]
}

/**
 * Persistent registry of device shells, trust tiers, leases and the single mesh leader.
 */
export class MeshRegistry {
  private readonly filePath: string | undefined
  private readonly leaseTtlMs: number
  private readonly now: () => number
  private readonly isReservedId: ((candidate: string) => boolean) | undefined
  private readonly audit: AuditLedger | undefined
  private readonly identity: MeshIdentity
  private leader: MeshLeader | null
  private lastEpoch: number
  private readonly nodes = new Map<string, MeshNode>()

  /**
   * Construct a registry, loading and validating any existing state file.
   * @param options - persistence path, commander identity, lease defaults, clock, audit hook.
   */
  constructor(options: MeshRegistryOptions = {}) {
    this.filePath = options.filePath
    this.leaseTtlMs = Math.max(1000, Math.floor(options.leaseTtlMs ?? 30_000))
    this.now = options.now ?? (() => Date.now())
    this.isReservedId = options.isReservedId
    this.audit = options.audit
    const nowMs = this.now()

    if (this.filePath !== undefined && existsSync(this.filePath)) {
      const loaded = this.loadState()
      if (options.commanderId !== undefined && options.commanderId !== loaded.identity.commanderId) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格身份文件与配置的 commanderId 不一致', {
          expected: options.commanderId,
          actual: loaded.identity.commanderId,
        })
      }
      this.identity = { ...loaded.identity }
      this.leader = loaded.leader !== null ? cloneLeader(loaded.leader) : null
      this.lastEpoch = loaded.lastEpoch
      for (const node of loaded.nodes) this.nodes.set(node.nodeId, cloneNode(node))
      return
    }

    const commanderId = options.commanderId?.trim() !== undefined && options.commanderId.trim() !== ''
      ? options.commanderId.trim()
      : randomId('cmd')
    this.identity = {
      commanderId,
      displayName: options.displayName?.trim() !== undefined && options.displayName.trim() !== '' ? options.displayName.trim() : '队长',
      createdAt: toIso(nowMs),
    }
    this.leader = null
    this.lastEpoch = 0
    if (this.filePath !== undefined) this.persist()
  }

  /**
   * Return the mesh's immutable commander identity.
   * @returns commander identity copy.
   */
  getIdentity(): MeshIdentity {
    return { ...this.identity }
  }

  /**
   * Register a node card or update an existing card and renew its heartbeat lease.
   * @param input - node role, capabilities, trust/ownership and lease options.
   * @returns the stored node card copy.
   */
  registerNode(input: RegisterMeshNodeInput): MeshNode {
    assertValidNodeId(input.nodeId, this.isReservedId)
    const role = parseRole(input.role)
    if (role === null) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `非法节点角色：${input.role}`, { nodeId: input.nodeId })
    }
    const platformInput = input.platform ?? 'unknown'
    const platform = parsePlatform(platformInput)
    if (platform === null) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `非法节点平台：${platformInput}`, { nodeId: input.nodeId })
    }
    const existing = this.nodes.get(input.nodeId)
    const owned = input.owned ?? existing?.owned ?? false
    const trustInput = input.trust ?? existing?.trust ?? (owned ? 'restricted' : 'untrusted')
    const trust = parseTrust(trustInput)
    if (trust === null) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `非法信任等级：${trustInput}`, { nodeId: input.nodeId })
    }
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const leaseTtlMs = Math.max(1000, Math.floor(input.leaseTtlMs ?? this.leaseTtlMs))
    const maxConcurrent = Math.max(1, Math.floor(input.maxConcurrent ?? existing?.maxConcurrent ?? 2))
    const node: MeshNode = {
      nodeId: input.nodeId,
      displayName: input.displayName ?? existing?.displayName ?? input.nodeId,
      role,
      platform,
      owned,
      trust,
      capabilities: normalizeStringList(input.capabilities ?? existing?.capabilities),
      isolationTiers: normalizeIsolationTiers(input.isolationTiers, existing?.isolationTiers ?? ['directory']),
      maxConcurrent,
      activeTasks: Math.max(0, Math.floor(existing?.activeTasks ?? 0)),
      latencyMs: existing?.latencyMs ?? null,
      batteryPct: existing?.batteryPct ?? null,
      isLocal: input.isLocal ?? existing?.isLocal ?? false,
      endpoint: input.endpoint ?? existing?.endpoint ?? null,
      labels: normalizeLabels(input.labels, existing?.labels ?? {}),
      status: 'online',
      lastHeartbeatAt: nowIso,
      leaseExpiresAtMs: nowMs + leaseTtlMs,
      registeredAt: existing?.registeredAt ?? nowIso,
      updatedAt: nowIso,
      revision: (existing?.revision ?? 0) + 1,
    }
    this.nodes.set(node.nodeId, node)
    this.persist()
    this.record('mesh.node.registered', {
      nodeId: node.nodeId,
      role: node.role,
      owned: node.owned,
      trust: node.trust,
      revision: node.revision,
    })
    return cloneNode(node)
  }

  /**
   * Apply a heartbeat patch and renew the node lease. Quarantined nodes cannot self-clear via heartbeat.
   * @param nodeId - registered device id.
   * @param patch - optional status/load/latency updates.
   * @returns updated node card copy.
   */
  heartbeat(nodeId: string, patch: MeshHeartbeatPatch = {}): MeshNode {
    const existing = this.nodes.get(nodeId)
    if (existing === undefined) {
      throw new AgentOsError('AGENTOS_MESH_NODE_UNKNOWN', `未知网格节点：${nodeId}`, { nodeId })
    }
    if (existing.status === 'quarantined') {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', `节点 ${nodeId} 处于隔离状态，心跳不能自行解除隔离`, { nodeId })
    }
    const statusInput: unknown = patch.status
    if (statusInput !== undefined && statusInput !== 'offline' && statusInput !== 'draining' && statusInput !== 'online') {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', '心跳包含非法节点状态', { nodeId })
    }
    const nowMs = this.now()
    const leaseTtlMs = Math.max(1000, Math.floor(patch.leaseTtlMs ?? this.leaseTtlMs))
    const activeTasks = patch.activeTasks !== undefined
      ? Math.max(0, Math.floor(patch.activeTasks))
      : existing.activeTasks
    let batteryPct = existing.batteryPct
    if (patch.batteryPct !== undefined) {
      batteryPct = patch.batteryPct === null ? null : Math.max(0, Math.min(100, Math.round(patch.batteryPct)))
    }
    const updated: MeshNode = {
      ...existing,
      status: patch.status ?? 'online',
      activeTasks,
      latencyMs: patch.latencyMs !== undefined ? patch.latencyMs : existing.latencyMs,
      batteryPct,
      lastHeartbeatAt: toIso(nowMs),
      leaseExpiresAtMs: nowMs + leaseTtlMs,
      updatedAt: toIso(nowMs),
      revision: existing.revision + 1,
    }
    this.nodes.set(nodeId, updated)
    this.persist()
    return cloneNode(updated)
  }

  /**
   * Change a node's trust tier. Downgrading the active leader node revokes leadership immediately.
   * @param nodeId - registered device id.
   * @param trust - new trust tier.
   * @returns updated node card copy.
   */
  setTrust(nodeId: string, trust: MeshTrustTier): MeshNode {
    const existing = this.requireNode(nodeId)
    const parsed = parseTrust(trust)
    if (parsed === null) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `非法信任等级：${trust}`, { nodeId })
    }
    const updated: MeshNode = {
      ...existing,
      trust: parsed,
      updatedAt: toIso(this.now()),
      revision: existing.revision + 1,
    }
    this.nodes.set(nodeId, updated)
    if (parsed !== 'trusted' && this.leader?.nodeId === nodeId) {
      this.leader = null
      this.record('mesh.leader.revoked', { nodeId, reason: 'trust_downgraded', trust: parsed })
    }
    this.persist()
    this.record('mesh.node.trust_changed', { nodeId, trust: parsed })
    return cloneNode(updated)
  }

  /**
   * Force a node status transition (used by host health/watchdog paths).
   * @param nodeId - registered device id.
   * @param status - target node status.
   * @returns updated node card copy.
   */
  setStatus(nodeId: string, status: MeshNodeStatus): MeshNode {
    const existing = this.requireNode(nodeId)
    const parsed = parseStatus(status)
    if (parsed === null) {
      throw new AgentOsError('AGENTOS_MESH_INVALID_NODE', `非法节点状态：${status}`, { nodeId })
    }
    const updated: MeshNode = {
      ...existing,
      status: parsed,
      updatedAt: toIso(this.now()),
      revision: existing.revision + 1,
    }
    this.nodes.set(nodeId, updated)
    if (parsed !== 'online' && this.leader?.nodeId === nodeId) {
      this.leader = null
      this.record('mesh.leader.revoked', { nodeId, reason: 'node_not_online', status: parsed })
    }
    this.persist()
    return cloneNode(updated)
  }

  /**
   * List all node cards after expiring stale leases.
   * @returns node card copies sorted by node id.
   */
  listNodes(): MeshNode[] {
    this.expire()
    return [...this.nodes.values()].map(cloneNode).sort((left, right) => left.nodeId.localeCompare(right.nodeId))
  }

  /**
   * Retrieve one node card after expiring stale leases.
   * @param nodeId - registered device id.
   * @returns node card copy, or undefined.
   */
  getNode(nodeId: string): MeshNode | undefined {
    this.expire()
    const node = this.nodes.get(nodeId)
    return node !== undefined ? cloneNode(node) : undefined
  }

  /**
   * Return the currently valid leader lease, if any.
   * @returns active leader copy or null.
   */
  activeLeader(): MeshLeader | null {
    this.expire()
    if (this.leader === null) return null
    const node = this.nodes.get(this.leader.nodeId)
    if (
      node === undefined
      || !node.owned
      || node.trust !== 'trusted'
      || node.status !== 'online'
      || node.leaseExpiresAtMs === null
      || node.leaseExpiresAtMs <= this.now()
    ) {
      return null
    }
    return cloneLeader(this.leader)
  }

  /**
   * Claim leadership for an owned, trusted, online node with a higher fencing epoch.
   * @param nodeId - candidate leader node id.
   * @param input - optional explicit epoch and lease duration.
   * @returns the new active leader lease.
   */
  claimLeadership(nodeId: string, input: { epoch?: number; leaseMs?: number } = {}): MeshLeader {
    const nowMs = this.now()
    this.expire(nowMs)
    const node = this.requireNode(nodeId)
    if (!node.owned) {
      throw new AgentOsError('AGENTOS_MESH_NODE_NOT_OWNED', `节点 ${nodeId} 不属于当前用户的个人网格，禁止认领队长`, { nodeId })
    }
    if (node.trust !== 'trusted') {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', `节点 ${nodeId} 未被信任，禁止认领队长`, { nodeId, trust: node.trust })
    }
    if (node.status !== 'online') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `节点 ${nodeId} 状态为 ${node.status}，禁止认领队长`, { nodeId })
    }
    const active = this.activeLeader()
    if (active !== null && active.nodeId !== nodeId) {
      throw new AgentOsError('AGENTOS_MESH_LEADER_EPOCH_STALE', `节点 ${active.nodeId} 仍持有有效队长租约（epoch ${active.epoch}）`, {
        currentLeader: active.nodeId,
        currentEpoch: active.epoch,
      })
    }
    const requestedEpoch = input.epoch
    if (requestedEpoch !== undefined && (!Number.isInteger(requestedEpoch) || requestedEpoch <= this.lastEpoch)) {
      throw new AgentOsError('AGENTOS_MESH_LEADER_EPOCH_STALE', `申请的 epoch ${String(requestedEpoch)} 不大于当前最大 epoch ${this.lastEpoch}`, {
        requestedEpoch,
        lastEpoch: this.lastEpoch,
      })
    }
    const epoch = requestedEpoch ?? (this.lastEpoch + 1)
    const leaseMs = Math.max(1000, Math.floor(input.leaseMs ?? this.leaseTtlMs))
    const leader: MeshLeader = {
      commanderId: this.identity.commanderId,
      nodeId,
      epoch,
      leaseExpiresAtMs: nowMs + leaseMs,
      claimedAt: toIso(nowMs),
    }
    this.leader = leader
    this.lastEpoch = epoch
    this.persist()
    this.record('mesh.leader.claimed', { nodeId, epoch, leaseExpiresAtMs: leader.leaseExpiresAtMs })
    return cloneLeader(leader)
  }

  /**
   * Renew an active leader lease only when both node id and epoch match.
   * @param nodeId - current leader node id.
   * @param epoch - active fencing epoch.
   * @param leaseMs - optional new lease duration.
   * @returns renewed leader lease.
   */
  renewLeadership(nodeId: string, epoch: number, leaseMs?: number): MeshLeader {
    const nowMs = this.now()
    const active = this.activeLeader()
    if (active === null || active.nodeId !== nodeId || active.epoch !== epoch) {
      throw new AgentOsError('AGENTOS_MESH_LEADER_EPOCH_STALE', '队长租约不存在、已过期或 fencing epoch 不匹配', {
        nodeId,
        epoch,
        current: active !== null ? { nodeId: active.nodeId, epoch: active.epoch } : null,
      })
    }
    const ttlMs = Math.max(1000, Math.floor(leaseMs ?? this.leaseTtlMs))
    const renewed: MeshLeader = { ...active, leaseExpiresAtMs: nowMs + ttlMs }
    this.leader = renewed
    this.persist()
    this.record('mesh.leader.renewed', { nodeId, epoch, leaseExpiresAtMs: renewed.leaseExpiresAtMs })
    return cloneLeader(renewed)
  }

  /**
   * Assert that a node/epoch pair currently owns the active leader lease (write fence).
   * @param nodeId - writer node id.
   * @param epoch - writer fencing epoch.
   */
  assertLeader(nodeId: string, epoch: number): void {
    const active = this.activeLeader()
    if (active === null || active.nodeId !== nodeId || active.epoch !== epoch) {
      throw new AgentOsError('AGENTOS_MESH_LEADER_EPOCH_STALE', `写操作被 fencing 拒绝：node=${nodeId}, epoch=${epoch}`, {
        nodeId,
        epoch,
        current: active !== null ? { nodeId: active.nodeId, epoch: active.epoch } : null,
      })
    }
  }

  /**
   * Mark expired node/leader leases as offline. Persists only when state changes.
   * @param nowMs - reference time in epoch milliseconds.
   * @returns true when anything changed.
   */
  expire(nowMs: number = this.now()): boolean {
    let changed = false
    for (const [nodeId, node] of this.nodes) {
      if (node.status === 'online' && node.leaseExpiresAtMs !== null && node.leaseExpiresAtMs <= nowMs) {
        this.nodes.set(nodeId, {
          ...node,
          status: 'offline',
          updatedAt: toIso(nowMs),
          revision: node.revision + 1,
        })
        changed = true
        this.record('mesh.node.lease_expired', { nodeId })
      }
    }
    if (this.leader !== null && this.leader.leaseExpiresAtMs <= nowMs) {
      const nodeId = this.leader.nodeId
      const epoch = this.leader.epoch
      this.leader = null
      changed = true
      this.record('mesh.leader.expired', { nodeId, epoch })
    }
    if (changed) this.persist()
    return changed
  }

  /**
   * Produce a serializable snapshot of identity, active leader and all nodes.
   * @returns registry snapshot.
   */
  snapshot(): MeshRegistrySnapshot {
    return {
      protocolVersion: MESH_PROTOCOL_VERSION,
      identity: this.getIdentity(),
      leader: this.activeLeader(),
      nodes: this.listNodes(),
    }
  }

  private requireNode(nodeId: string): MeshNode {
    const node = this.nodes.get(nodeId)
    if (node === undefined) {
      throw new AgentOsError('AGENTOS_MESH_NODE_UNKNOWN', `未知网格节点：${nodeId}`, { nodeId })
    }
    return node
  }

  private loadState(): StoredRegistryState {
    if (this.filePath === undefined) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '未配置文件路径时不应读取网格状态')
    }
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格状态文件无法解析，拒绝以降级状态启动', {}, { cause: error })
    }
    if (!isRecord(raw) || raw['protocolVersion'] !== MESH_PROTOCOL_VERSION || !isRecord(raw['identity']) || !Array.isArray(raw['nodes'])) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格状态文件结构非法')
    }
    const identityRaw = raw['identity']
    const commanderId = identityRaw['commanderId']
    const displayName = identityRaw['displayName']
    const createdAt = identityRaw['createdAt']
    if (typeof commanderId !== 'string' || typeof displayName !== 'string' || typeof createdAt !== 'string') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格身份字段缺失或类型错误')
    }
    const lastEpochRaw = raw['lastEpoch']
    const lastEpoch = typeof lastEpochRaw === 'number' && Number.isInteger(lastEpochRaw) && lastEpochRaw >= 0 ? lastEpochRaw : null
    if (lastEpoch === null) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格 lastEpoch 字段非法')
    }
    let leader: MeshLeader | null = null
    if (raw['leader'] !== null && raw['leader'] !== undefined) {
      if (!isRecord(raw['leader'])) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格 leader 字段非法')
      }
      const entry = raw['leader']
      if (
        typeof entry['commanderId'] !== 'string'
        || typeof entry['nodeId'] !== 'string'
        || typeof entry['epoch'] !== 'number'
        || typeof entry['leaseExpiresAtMs'] !== 'number'
        || typeof entry['claimedAt'] !== 'string'
      ) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格 leader 字段缺失')
      }
      leader = {
        commanderId: entry['commanderId'],
        nodeId: entry['nodeId'],
        epoch: entry['epoch'],
        leaseExpiresAtMs: entry['leaseExpiresAtMs'],
        claimedAt: entry['claimedAt'],
      }
    }
    const nodes: MeshNode[] = []
    for (const entry of raw['nodes']) {
      if (!isRecord(entry)) throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格节点条目非法')
      const role = parseRole(entry['role'])
      const platform = parsePlatform(entry['platform'])
      const trust = parseTrust(entry['trust'])
      const status = parseStatus(entry['status'])
      const nodeId = entry['nodeId']
      const displayNameValue = entry['displayName']
      const capabilities = entry['capabilities']
      const isolationTiersRaw = entry['isolationTiers']
      const labels = entry['labels']
      if (
        typeof nodeId !== 'string'
        || typeof displayNameValue !== 'string'
        || role === null
        || platform === null
        || trust === null
        || status === null
        || typeof entry['owned'] !== 'boolean'
        || !Array.isArray(capabilities)
        || !Array.isArray(isolationTiersRaw)
        || typeof entry['maxConcurrent'] !== 'number'
        || typeof entry['activeTasks'] !== 'number'
        || typeof entry['isLocal'] !== 'boolean'
        || typeof entry['updatedAt'] !== 'string'
        || typeof entry['registeredAt'] !== 'string'
        || typeof entry['revision'] !== 'number'
        || !isRecord(labels)
      ) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `网格节点 ${String(entry['nodeId'])} 字段非法`)
      }
      const isolationTiers: MeshIsolationTier[] = []
      for (const tier of isolationTiersRaw) {
        const parsed = parseIsolation(tier)
        if (parsed === null) throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格节点隔离等级非法')
        isolationTiers.push(parsed)
      }
      const capabilityList: string[] = []
      for (const capability of capabilities) {
        if (typeof capability !== 'string') throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格节点能力列表非法')
        capabilityList.push(capability)
      }
      const labelRecord: Record<string, string> = {}
      for (const [key, value] of Object.entries(labels)) {
        if (typeof value !== 'string') throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '网格节点标签非法')
        labelRecord[key] = value
      }
      nodes.push({
        nodeId,
        displayName: displayNameValue,
        role,
        platform,
        owned: entry['owned'],
        trust,
        capabilities: capabilityList,
        isolationTiers,
        maxConcurrent: entry['maxConcurrent'],
        activeTasks: entry['activeTasks'],
        latencyMs: typeof entry['latencyMs'] === 'number' ? entry['latencyMs'] : null,
        batteryPct: typeof entry['batteryPct'] === 'number' ? entry['batteryPct'] : null,
        isLocal: entry['isLocal'],
        endpoint: typeof entry['endpoint'] === 'string' ? entry['endpoint'] : null,
        labels: labelRecord,
        status,
        lastHeartbeatAt: typeof entry['lastHeartbeatAt'] === 'string' ? entry['lastHeartbeatAt'] : entry['updatedAt'],
        leaseExpiresAtMs: typeof entry['leaseExpiresAtMs'] === 'number' ? entry['leaseExpiresAtMs'] : null,
        registeredAt: entry['registeredAt'],
        updatedAt: entry['updatedAt'],
        revision: entry['revision'],
      })
    }
    return {
      protocolVersion: MESH_PROTOCOL_VERSION,
      identity: { commanderId, displayName, createdAt },
      leader,
      lastEpoch,
      nodes,
    }
  }

  private persist(): void {
    if (this.filePath === undefined) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${String(process.pid)}.tmp`
    const state: StoredRegistryState = {
      protocolVersion: MESH_PROTOCOL_VERSION,
      identity: this.identity,
      leader: this.leader,
      lastEpoch: this.lastEpoch,
      nodes: [...this.nodes.values()].sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
    }
    writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(temp, this.filePath)
  }

  private record(kind: string, payload: Record<string, unknown>): void {
    this.audit?.append(kind, payload, 'host', this.now())
  }
}
