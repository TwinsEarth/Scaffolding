/**
 * Single-owner declarations and fail-closed delegation-chain enforcement for
 * the four control domains (schedule, approval, sandbox, memory).
 *
 * @module @deepseek-ai/dsh-control-plane/ownership
 */

import {
  type AuthorityCheckResult,
  type ControlDomain,
  ControlPlaneError,
  type ControlParticipant,
  type DomainAuditResult,
  type DomainOwnershipSpec,
  type ParticipantInput,
  type ControlPlaneAudit,
} from './types.ts'

/** All four control domains in canonical order. */
export const CONTROL_DOMAINS: readonly ControlDomain[] = ['schedule', 'approval', 'sandbox', 'memory']

/**
 * Default DSH / AgentOS single-owner mapping:
 * - schedule: DSH `ctx.schedule` (`ScheduleService` / `ScheduleRunCenter`); TeamAgent is an upper adapter.
 * - approval: `ctx.approvalHub` (`ApprovalHubService`, one cross-end pending record);
 *   user-approval, agentos-policy and TeamAgent gates are request adapters.
 * - sandbox: DSH `ctx.sandbox` (`SandboxProvider.confine`, fail-closed confinement policy);
 *   executionBroker and agentos-sandbox delegate confinement to it.
 * - memory: AgentOS `AgentMemorySystem` (`runtime.memory`);
 *   `ctx.memoryFederation` is the federation gateway and external providers are non-authoritative.
 */
export const DEFAULT_DOMAIN_OWNERSHIP: Readonly<Record<ControlDomain, DomainOwnershipSpec>> = {
  schedule: {
    domain: 'schedule',
    authorityId: 'dsh:schedule',
    authorityServiceKey: 'schedule',
    side: 'DSH',
    responsibilities: '定时任务持久化、运行记录、重试/退避/死信、漏跑补偿、并发策略、权限与预算快照及投递回执',
    rationale: 'DSH ScheduleService 内建 ScheduleRunCenter 与 DeliverySink；TeamScheduleAdapter 已声明 TeamAgent 仅作上层适配器，不另建权威调度库。',
    packages: ['packages/schedule/schedule'],
  },
  approval: {
    domain: 'approval',
    authorityId: 'dsh:approval-hub',
    authorityServiceKey: 'approvalHub',
    side: 'DSH',
    responsibilities: '跨端唯一待审批记录、一次性授权绑定会话/工具/参数哈希与过期、全端决策同步、过期自动拒绝与审计回放',
    rationale: 'ApprovalHubService 集中 DSH user-approval、AgentOS policy 与 TeamAgent 人工门请求，first-decision-wins；其余三者只作请求来源适配器。',
    packages: ['packages/interaction/approval-hub'],
  },
  sandbox: {
    domain: 'sandbox',
    authorityId: 'dsh:sandbox',
    authorityServiceKey: 'sandbox',
    side: 'DSH',
    responsibilities: '主机隔离策略裁决与 confine(argv, policy)；无可用隔离后端时抛 SandboxUnavailableError，绝不降级为无隔离执行',
    rationale: 'DSH SandboxProvider 是沙箱策略权威；ctx.executionBroker 负责环境生命周期编排（prepare/exec/snapshot/restore/promote）但必须遵守沙箱策略，agentos-sandbox 作为执行后端接入。',
    packages: ['packages/sandbox/sandbox'],
  },
  memory: {
    domain: 'memory',
    authorityId: 'agentos:memory',
    authorityServiceKey: null,
    side: 'AgentOS',
    responsibilities: '长期记忆写入流水线、去重与冲突、索引检索、租户与安全隔离、生命周期与记忆演化（AgentOsRuntime.memory）',
    rationale: 'AgentMemorySystem 是本地权威记忆内核；ctx.memoryFederation 作为联邦网关路由至默认内置 AgentOsMemoryProvider 与显式接入的外部 provider，外部 provider 不成为本地第二权威。',
    packages: ['packages/agentos/agentos-memory', 'packages/agentos/agentos', 'packages/agentos/memory-provider'],
  },
}

/**
 * Default non-authority participants known to exist in the repository.
 * Every entry's delegation chain terminates at the domain's `authorityId`.
 */
export const DEFAULT_ADAPTERS: readonly ParticipantInput[] = [
  {
    domain: 'schedule',
    id: 'teamagent:schedule',
    role: 'adapter',
    delegatesTo: 'dsh:schedule',
    description: 'TeamAgent 定时任务（经 TeamScheduleAdapter 注册到 ScheduleRunCenter）',
  },
  {
    domain: 'approval',
    id: 'dsh:user-approval',
    role: 'adapter',
    delegatesTo: 'dsh:approval-hub',
    serviceKey: 'approval',
    package: 'packages/interaction/user-approval',
    description: 'DSH user-approval 会话内 ask/prompt 入口，跨端统一裁决请求转交 approvalHub 记录',
  },
  {
    domain: 'approval',
    id: 'agentos:policy',
    role: 'adapter',
    delegatesTo: 'dsh:approval-hub',
    package: 'packages/agentos/agentos-policy',
    description: 'AgentOS policy 风险分级与策略判定，需要人工裁决时向 approvalHub 提交请求',
  },
  {
    domain: 'approval',
    id: 'teamagent:human-gate',
    role: 'adapter',
    delegatesTo: 'dsh:approval-hub',
    package: 'packages/agentos',
    description: 'TeamAgent 人工门，人工裁决通过 approvalHub 单记录闭环',
  },
  {
    domain: 'sandbox',
    id: 'dsh:execution-broker',
    role: 'adapter',
    delegatesTo: 'dsh:sandbox',
    serviceKey: 'executionBroker',
    package: 'packages/execution/execution-broker',
    description: '环境生命周期编排（prepare/exec/snapshot/restore/promote），主机沙箱策略服从 ctx.sandbox',
  },
  {
    domain: 'sandbox',
    id: 'agentos:sandbox',
    role: 'adapter',
    delegatesTo: 'dsh:sandbox',
    package: 'packages/agentos/agentos-sandbox',
    description: 'AgentOS 沙箱执行后端，作为执行目标注册而非独立沙箱策略权威',
  },
  {
    domain: 'memory',
    id: 'scaffold:memory-federation',
    role: 'gateway',
    delegatesTo: 'agentos:memory',
    serviceKey: 'memoryFederation',
    package: 'packages/agentos/memory-provider',
    description: '外部记忆 Provider 联邦网关：默认内置 AgentOS provider 落本地权威内核，外部 provider 经驻留/租户策略受限接入',
  },
]

/** State snapshot persisted by `ControlPlaneService`. */
export interface OwnershipSnapshot {
  readonly schemaVersion: number
  readonly specOverrides: Partial<Record<ControlDomain, { authorityId: string }>>
  readonly participants: ParticipantInput[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isControlDomain(value: unknown): value is ControlDomain {
  return typeof value === 'string' && (CONTROL_DOMAINS as readonly string[]).includes(value)
}

function isParticipantRole(value: unknown): value is ControlParticipant['role'] {
  return value === 'authority' || value === 'gateway' || value === 'adapter'
}

function toStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Single-owner registry with DAG-guaranteed delegation chains (each
 * participant points only to an already-registered node in the same domain,
 * and chains must terminate at the domain's authority).
 */
export class OwnershipRegistry {
  private readonly specs = new Map<ControlDomain, DomainOwnershipSpec>()
  private readonly byId = new Map<string, ControlParticipant>()
  private readonly now: () => string
  private readonly onChange: (() => void) | undefined

  /**
   * Construct a registry and seed default (or supplied) specs and participants.
   * @param options - optional spec overrides, participants, seedDefaults flag and clock.
   */
  constructor(options?: {
    readonly specs?: Partial<Record<ControlDomain, DomainOwnershipSpec>>
    readonly participants?: readonly ParticipantInput[]
    readonly seedDefaults?: boolean
    readonly now?: () => string
    readonly onChange?: () => void
  }) {
    this.now = options?.now ?? (() => new Date().toISOString())
    this.onChange = options?.onChange
    for (const domain of CONTROL_DOMAINS) {
      const base = DEFAULT_DOMAIN_OWNERSHIP[domain]
      const custom = options?.specs?.[domain]
      this.specs.set(domain, {
        ...base,
        ...custom,
        domain,
        packages: [...(custom?.packages ?? base.packages)],
      })
    }
    for (const domain of CONTROL_DOMAINS) {
      const spec = this.specs.get(domain)
      if (spec === undefined) continue
      this.insert({
        domain,
        id: spec.authorityId,
        role: 'authority',
        delegatesTo: null,
        serviceKey: spec.authorityServiceKey,
        package: spec.packages[0] ?? null,
        description: spec.responsibilities,
      })
    }
    if (options?.seedDefaults !== false) {
      for (const adapter of DEFAULT_ADAPTERS) {
        const spec = this.specs.get(adapter.domain)
        if (spec === undefined) continue
        const existingTarget = adapter.delegatesTo === undefined || adapter.delegatesTo === null ? '' : adapter.delegatesTo
        const target = this.hasInDomain(adapter.domain, existingTarget) ? existingTarget : spec.authorityId
        this.insert(this.normalizeInput({ ...adapter, delegatesTo: target }))
      }
    }
    if (options?.participants !== undefined) {
      for (const participant of options.participants) {
        const normalized = this.normalizeInput(participant)
        if (normalized.role !== 'authority') {
          const target = normalized.delegatesTo === null ? undefined : this.byId.get(normalized.delegatesTo)
          if (target === undefined) {
            throw new ControlPlaneError(`Delegation target ${String(normalized.delegatesTo)} is not registered for ${normalized.domain}`, 'DELEGATION_ORPHAN')
          }
          if (target.domain !== normalized.domain) {
            throw new ControlPlaneError(`Cross-domain delegation from ${normalized.domain} to ${target.domain} is not allowed`, 'INVALID_PARTICIPANT')
          }
        }
        if (normalized.role === 'authority' && normalized.id !== this.specs.get(normalized.domain)?.authorityId) {
          throw new ControlPlaneError(`Snapshot authority ${normalized.id} differs from domain authority spec`, 'OWNER_CONFLICT')
        }
        this.insert(normalized)
      }
    }
  }

  private hasInDomain(domain: ControlDomain, id: string): boolean {
    return this.byId.get(id)?.domain === domain
  }

  private normalizeInput(input: ParticipantInput): Omit<ControlParticipant, 'registeredAt'> {
    if (!isControlDomain(input.domain)) {
      throw new ControlPlaneError(`Unknown control domain: ${JSON.stringify(input.domain)}`, 'UNKNOWN_DOMAIN')
    }
    if (typeof input.id !== 'string' || input.id.trim() === '') {
      throw new ControlPlaneError('Participant id must be a non-empty string', 'INVALID_PARTICIPANT')
    }
    if (!isParticipantRole(input.role)) {
      throw new ControlPlaneError(`Invalid participant role for ${input.id}`, 'INVALID_PARTICIPANT')
    }
    const delegatesTo = toStringOrNull(input.delegatesTo)
    if (input.role === 'authority' && delegatesTo !== null) {
      throw new ControlPlaneError(`Authority ${input.id} cannot delegate to ${delegatesTo}`, 'INVALID_PARTICIPANT')
    }
    if (input.role !== 'authority' && delegatesTo === null) {
      throw new ControlPlaneError(`Participant ${input.id} must declare delegatesTo`, 'INVALID_PARTICIPANT')
    }
    return {
      domain: input.domain,
      id: input.id,
      role: input.role,
      delegatesTo,
      serviceKey: toStringOrNull(input.serviceKey),
      package: toStringOrNull(input.package),
      description: input.description ?? '',
    }
  }

  private insert(record: Omit<ControlParticipant, 'registeredAt'>): ControlParticipant {
    const full: ControlParticipant = { ...record, registeredAt: this.now() }
    this.byId.set(full.id, full)
    return full
  }

  private specOf(domain: ControlDomain): DomainOwnershipSpec {
    const spec = this.specs.get(domain)
    if (spec === undefined) throw new ControlPlaneError(`Unknown control domain: ${domain}`, 'UNKNOWN_DOMAIN')
    return spec
  }

  /**
   * Return the ownership specification for one domain.
   * @param domain - control domain.
   * @returns Immutable domain ownership spec.
   */
  specification(domain: ControlDomain): DomainOwnershipSpec {
    return this.specOf(domain)
  }

  /**
   * List all four domain specifications in canonical order.
   * @returns Array of four domain specs.
   */
  specifications(): DomainOwnershipSpec[] {
    return CONTROL_DOMAINS.map(domain => this.specOf(domain))
  }

  /**
   * Register a participant (idempotent when identical, conflict on divergence).
   * @param input - participant registration input.
   * @returns Registered participant record.
   */
  register(input: ParticipantInput): ControlParticipant {
    const normalized = this.normalizeInput(input)
    const spec = this.specOf(normalized.domain)
    const existing = this.byId.get(normalized.id)
    if (existing !== undefined) {
      if (existing.role === normalized.role
        && existing.delegatesTo === normalized.delegatesTo
        && existing.serviceKey === normalized.serviceKey
        && existing.domain === normalized.domain) {
        return existing
      }
      throw new ControlPlaneError(`Participant ${normalized.id} is already registered with different role or delegation`, 'OWNER_CONFLICT')
    }
    if (normalized.role === 'authority') {
      if (normalized.id !== spec.authorityId) {
        throw new ControlPlaneError(
          `Domain ${normalized.domain} already has authority ${spec.authorityId}; refusing second authority ${normalized.id}`,
          'OWNER_CONFLICT',
        )
      }
    } else {
      const targetId = normalized.delegatesTo ?? ''
      const target = this.byId.get(targetId)
      if (target === undefined) {
        throw new ControlPlaneError(`Delegation target ${targetId} is not registered`, 'DELEGATION_ORPHAN')
      }
      if (target.domain !== normalized.domain) {
        throw new ControlPlaneError(`Delegation target ${targetId} belongs to domain ${target.domain}, not ${normalized.domain}`, 'INVALID_PARTICIPANT')
      }
    }
    const inserted = this.insert(normalized)
    this.onChange?.()
    return inserted
  }

  /**
   * Unregister a non-authority participant only when no other participant delegates to it.
   * @param id - participant id to unregister.
   * @returns true when removed; false when participant was absent.
   */
  unregister(id: string): boolean {
    const existing = this.byId.get(id)
    if (existing === undefined) return false
    if (existing.role === 'authority') {
      throw new ControlPlaneError(`Cannot unregister domain authority ${id}`, 'OWNER_CONFLICT')
    }
    for (const participant of this.byId.values()) {
      if (participant.delegatesTo === id) {
        throw new ControlPlaneError(`Participant ${id} still has dependents such as ${participant.id}`, 'OWNER_CONFLICT')
      }
    }
    this.byId.delete(id)
    this.onChange?.()
    return true
  }

  /**
   * Explicitly transfer a domain's authority with mandatory audit reason. The
   * previous authority is demoted to an adapter delegating to the new authority
   * so existing chains remain convergent.
   * @param domain - control domain.
   * @param newAuthorityId - new authoritative participant id.
   * @param reason - non-empty human reason recorded in audit.
   * @param newServiceKey - optional `ctx` service key of the new authority.
   * @returns Updated domain ownership spec.
   */
  overrideAuthority(domain: ControlDomain, newAuthorityId: string, reason: string, newServiceKey?: string): DomainOwnershipSpec {
    const spec = this.specOf(domain)
    if (newAuthorityId.trim() === '' || reason.trim() === '') {
      throw new ControlPlaneError('overrideAuthority requires non-empty newAuthorityId and reason', 'INVALID_PARTICIPANT')
    }
    const current = this.byId.get(spec.authorityId)
    if (spec.authorityId !== newAuthorityId) {
      if (current !== undefined && current.domain === domain) {
        this.byId.set(current.id, {
          ...current,
          role: 'adapter',
          delegatesTo: newAuthorityId,
          description: `Demoted from authority: ${reason}`,
        })
      }
      const existingTarget = this.byId.get(newAuthorityId)
      if (existingTarget !== undefined && existingTarget.domain !== domain) {
        throw new ControlPlaneError(`newAuthorityId ${newAuthorityId} belongs to another domain`, 'INVALID_PARTICIPANT')
      }
      if (existingTarget !== undefined && existingTarget.role !== 'authority') {
        // Remove the demoted temp link so registration of authority succeeds cleanly.
        this.byId.delete(newAuthorityId)
      }
      this.insert({
        domain,
        id: newAuthorityId,
        role: 'authority',
        delegatesTo: null,
        serviceKey: newServiceKey !== undefined ? newServiceKey : spec.authorityServiceKey,
        package: spec.packages[0] ?? null,
        description: reason,
      })
      // Re-point non-authority participants that pointed at themselves or dangle to new authority.
      for (const [pid, participant] of [...this.byId.entries()]) {
        if (participant.domain === domain && participant.role !== 'authority' && participant.id !== newAuthorityId
          && participant.delegatesTo !== null && this.byId.get(participant.delegatesTo) === undefined) {
          this.byId.set(pid, { ...participant, delegatesTo: newAuthorityId })
        }
      }
      this.specs.set(domain, { ...spec, authorityId: newAuthorityId })
      this.onChange?.()
      return this.specOf(domain)
    }
    return spec
  }

  /**
   * Resolve the chain from a participant up to its domain authority.
   * @param domain - control domain.
   * @param id - starting participant id.
   * @returns Ordered chain of ids `[start, ..., authorityId]`.
   */
  delegationChain(domain: ControlDomain, id: string): string[] {
    this.specOf(domain)
    const chain: string[] = []
    const visited = new Set<string>()
    let current: string | null = id
    while (current !== null) {
      if (visited.has(current)) {
        throw new ControlPlaneError(`Delegation cycle detected at ${current}`, 'DELEGATION_CYCLE')
      }
      visited.add(current)
      const participant = this.byId.get(current)
      if (participant === undefined) {
        throw new ControlPlaneError(`Delegation target ${current} is not registered`, 'DELEGATION_ORPHAN')
      }
      if (participant.domain !== domain) {
        throw new ControlPlaneError(`Participant ${current} is outside domain ${domain}`, 'INVALID_PARTICIPANT')
      }
      chain.push(participant.id)
      if (participant.role === 'authority') return chain
      current = participant.delegatesTo
      if (chain.length > 64) {
        throw new ControlPlaneError(`Delegation chain too long from ${id}`, 'DELEGATION_CYCLE')
      }
    }
    throw new ControlPlaneError(`Non-authority participant ${id} has no delegation target`, 'DELEGATION_ORPHAN')
  }

  /**
   * Check whether `claimantId` IS the authoritative service for `domain` (strict:
   * gateways and adapters return false and must delegate to the authority).
   * @param domain - control domain.
   * @param claimantId - participant claiming authority.
   * @returns true iff claimant is the single domain authority with convergent chain.
   */
  isAuthoritative(domain: ControlDomain, claimantId: string): boolean {
    try {
      const spec = this.specOf(domain)
      const participant = this.byId.get(claimantId)
      if (participant === undefined || participant.role !== 'authority' || participant.id !== spec.authorityId) {
        return false
      }
      const chain = this.delegationChain(domain, claimantId)
      return chain.at(-1) === spec.authorityId
    } catch {
      return false
    }
  }

  /**
   * Fail-closed assertion that `claimantId` is the authoritative service.
   * @param domain - control domain.
   * @param claimantId - participant claiming authority.
   */
  assertAuthoritative(domain: ControlDomain, claimantId: string): void {
    if (!this.isAuthoritative(domain, claimantId)) {
      const spec = this.specOf(domain)
      throw new ControlPlaneError(`Claimant ${claimantId} is not the authority for ${domain} (authority=${spec.authorityId})`, 'NOT_AUTHORITY')
    }
  }

  /**
   * Non-throwing authority check with reason.
   * @param domain - control domain.
   * @param claimantId - participant claiming authority.
   * @returns `{ allowed, code, reason }`.
   */
  checkAuthority(domain: ControlDomain, claimantId: string): AuthorityCheckResult {
    try {
      this.assertAuthoritative(domain, claimantId)
      return { allowed: true, code: 'OK', reason: `${claimantId} is the authoritative owner for ${domain}` }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof ControlPlaneError ? error.code : 'NOT_AUTHORITY'
      return { allowed: false, code, reason: message }
    }
  }

  /**
   * List registered participants, optionally filtered by domain.
   * @param domain - optional domain filter.
   * @returns Copy of matching participants in registration order.
   */
  participants(domain?: ControlDomain): ControlParticipant[] {
    const all = [...this.byId.values()]
    return domain === undefined ? all : all.filter(participant => participant.domain === domain)
  }

  /**
   * Snapshot specs overrides and participants for atomic persistence.
   * @returns JSON-serializable ownership snapshot.
   */
  toSnapshot(): OwnershipSnapshot {
    const specOverrides: Partial<Record<ControlDomain, { authorityId: string }>> = {}
    for (const domain of CONTROL_DOMAINS) {
      const spec = this.specOf(domain)
      if (spec.authorityId !== DEFAULT_DOMAIN_OWNERSHIP[domain].authorityId) {
        specOverrides[domain] = { authorityId: spec.authorityId }
      }
    }
    return {
      schemaVersion: 1,
      specOverrides,
      participants: this.participants(),
    }
  }

  /**
   * Audit registry consistency and (optionally) live `ctx` service mounting.
   * @param serviceLookup - function resolving a `ctx` service key to a value (`undefined` when absent).
   * @param options - `requireMountedAuthorities` to fail when an authority with a `ctx` key is not mounted.
   * @returns Convergence report across all four domains.
   */
  audit(
    serviceLookup: (serviceKey: string) => unknown,
    options?: { readonly requireMountedAuthorities?: boolean },
  ): ControlPlaneAudit {
    const requireMounted = options?.requireMountedAuthorities ?? false
    const domainResults: DomainAuditResult[] = []
    const seenServiceKeys = new Map<string, string>()
    for (const participant of this.byId.values()) {
      if (participant.serviceKey !== null) {
        const previous = seenServiceKeys.get(participant.serviceKey)
        if (previous !== undefined && previous !== participant.id) {
          // Recorded below in both domain checks via collision lookup.
          seenServiceKeys.set(`${participant.serviceKey}::dup`, participant.id)
        } else {
          seenServiceKeys.set(participant.serviceKey, participant.id)
        }
      }
    }
    for (const domain of CONTROL_DOMAINS) {
      const spec = this.specOf(domain)
      const findings: string[] = []
      const authorities = [...this.byId.values()].filter(p => p.domain === domain && p.role === 'authority')
      if (authorities.length !== 1 || authorities[0]?.id !== spec.authorityId) {
        findings.push(`Expected exactly one authority ${spec.authorityId}, found ${authorities.map(a => a.id).join(', ')}`)
      }
      for (const participant of this.byId.values()) {
        if (participant.domain !== domain) continue
        try {
          const chain = this.delegationChain(domain, participant.id)
          if (chain.at(-1) !== spec.authorityId) {
            findings.push(`Chain for ${participant.id} terminates at ${String(chain.at(-1))} instead of ${spec.authorityId}`)
          }
        } catch (error) {
          findings.push(error instanceof Error ? error.message : String(error))
        }
        if (participant.serviceKey !== null && seenServiceKeys.has(`${participant.serviceKey}::dup`)) {
          findings.push(`Service key collision on ctx.${participant.serviceKey} (${participant.id} shares key with another participant)`)
        }
      }
      let authorityMounted: boolean | null = null
      if (spec.authorityServiceKey !== null) {
        authorityMounted = serviceLookup(spec.authorityServiceKey) !== undefined
        if (requireMounted && !authorityMounted) {
          findings.push(`Authoritative service ctx.${spec.authorityServiceKey} is not mounted`)
        }
      }
      domainResults.push({
        domain,
        authorityId: spec.authorityId,
        authorityServiceKey: spec.authorityServiceKey,
        authorityMounted,
        converged: findings.length === 0,
        findings,
      })
    }
    const findings = domainResults.flatMap(result => result.findings.map(f => `[${result.domain}] ${f}`))
    return {
      converged: findings.length === 0,
      auditedAt: this.now(),
      domains: domainResults,
      findings,
    }
  }
}

/**
 * Parse and validate a persisted `OwnershipSnapshot` from unknown JSON.
 * @param raw - parsed JSON candidate.
 * @returns Validated ownership snapshot.
 */
export function parseOwnershipSnapshot(raw: unknown): OwnershipSnapshot {
  if (!isRecord(raw) || raw['schemaVersion'] !== 1 || !Array.isArray(raw['participants'])) {
    throw new ControlPlaneError('ownership.json has unexpected schemaVersion or participants shape', 'STATE_CORRUPT')
  }
  const rawOverrides: unknown = raw['specOverrides']
  const specOverrides: Partial<Record<ControlDomain, { authorityId: string }>> = {}
  if (rawOverrides !== undefined) {
    if (!isRecord(rawOverrides)) {
      throw new ControlPlaneError('ownership.json specOverrides must be an object', 'STATE_CORRUPT')
    }
    for (const [key, value] of Object.entries(rawOverrides)) {
      if (!isControlDomain(key) || !isRecord(value) || typeof value['authorityId'] !== 'string' || value['authorityId'] === '') {
        throw new ControlPlaneError(`Invalid specOverrides entry for ${key}`, 'STATE_CORRUPT')
      }
      specOverrides[key] = { authorityId: value['authorityId'] }
    }
  }
  const participants: ParticipantInput[] = []
  for (const entry of raw['participants'] as unknown[]) {
    if (!isRecord(entry) || !isControlDomain(entry['domain']) || typeof entry['id'] !== 'string'
      || !isParticipantRole(entry['role'])) {
      throw new ControlPlaneError('Invalid participant entry in ownership.json', 'STATE_CORRUPT')
    }
    participants.push({
      domain: entry['domain'],
      id: entry['id'],
      role: entry['role'],
      delegatesTo: typeof entry['delegatesTo'] === 'string' ? entry['delegatesTo'] : null,
      serviceKey: typeof entry['serviceKey'] === 'string' ? entry['serviceKey'] : null,
      package: typeof entry['package'] === 'string' ? entry['package'] : null,
      description: typeof entry['description'] === 'string' ? entry['description'] : '',
    })
  }
  // Sort participants so authorities register before adapters regardless of original file order.
  participants.sort((a, b) => {
    if (a.role === 'authority' && b.role !== 'authority') return -1
    if (a.role !== 'authority' && b.role === 'authority') return 1
    return 0
  })
  return {
    schemaVersion: 1,
    specOverrides,
    participants,
  }
}

/**
 * Build `OwnershipRegistry` constructor options from a persisted snapshot.
 * @param snapshot - validated snapshot.
 * @returns Options object for `new OwnershipRegistry`.
 * @param hooks - Lifecycle hooks.
 */
export function registryOptionsFromSnapshot(
  snapshot: OwnershipSnapshot,
  hooks: { readonly onChange: () => void; readonly now?: () => string },
): ConstructorParameters<typeof OwnershipRegistry>[0] {
  const specs: Partial<Record<ControlDomain, DomainOwnershipSpec>> = {}
  for (const [domainKey, override] of Object.entries(snapshot.specOverrides) as Array<[ControlDomain, { authorityId: string }]>) {
    const base = DEFAULT_DOMAIN_OWNERSHIP[domainKey]
    specs[domainKey] = { ...base, authorityId: override.authorityId }
  }
  const authorities: ParticipantInput[] = snapshot.participants
    .filter(p => p.role === 'authority')
    .map(p => ({ domain: p.domain, id: p.id, role: 'authority', serviceKey: p.serviceKey, package: p.package, description: p.description }))
  const others: ParticipantInput[] = snapshot.participants
    .filter(p => p.role !== 'authority')
    .map(p => ({
      domain: p.domain,
      id: p.id,
      role: p.role,
      delegatesTo: p.delegatesTo ?? null,
      serviceKey: p.serviceKey,
      package: p.package,
      description: p.description,
    }))
  return {
    specs,
    seedDefaults: false,
    // Authorities first so delegated targets exist, then topological order for non-authorities.
    participants: topoSortOthers(authorities, others),
    onChange: hooks.onChange,
    ...(hooks.now === undefined ? {} : { now: hooks.now }),
  }
}

function topoSortOthers(authorities: ParticipantInput[], others: ParticipantInput[]): ParticipantInput[] {
  const pending = [...others]
  const known = new Set(authorities.map(p => p.id))
  const ordered: ParticipantInput[] = [...authorities]
  let guard = 0
  while (pending.length > 0 && guard <= others.length + 2) {
    guard += 1
    let progressed = false
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i]
      if (item === undefined) continue
      const target = item.delegatesTo ?? null
      if (target !== null && known.has(target)) {
        ordered.push(item)
        known.add(item.id)
        pending.splice(i, 1)
        progressed = true
        i -= 1
      }
    }
    if (!progressed) break
  }
  // Any remaining cyclic/orphan entries are appended last and will fail validation on construction (fail closed).
  for (const item of pending) ordered.push(item)
  return ordered
}
