/**
 * `ControlPlaneService` (`ctx.controlPlane`): single-owner convergence registry,
 * runtime authority audit and 7-domain unified trace for P2-3.
 *
 * @module @deepseek-ai/dsh-control-plane/service
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  HashChainAuditLog,
  type AuditEntry,
} from '@deepseek-ai/dsh-extension-trust'
import {
  parseOwnershipSnapshot,
  registryOptionsFromSnapshot,
  OwnershipRegistry,
  type OwnershipSnapshot,
} from './ownership.ts'
import { UnifiedTraceStore, type TraceSpan } from './trace.ts'
import {
  type AuthorityCheckResult,
  type ControlDomain,
  ControlPlaneError,
  type ControlParticipant,
  type ControlPlaneAudit,
  type ControlPlaneConfig,
  type DomainOwnershipSpec,
  type ParticipantInput,
  type StartSpanOptions,
  type TraceCoverage,
  type TraceDomain,
  type TraceEvent,
  type TraceEventInput,
  type TraceFilter,
  type TraceStoreStats,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    controlPlane: ControlPlaneService
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}`
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, filePath)
}

/**
 * Control-plane convergence and unified trace service. See package README for
 * the four domain authorities and delegation rules.
 */
export class ControlPlaneService extends Service {
  /** Schemastery configuration schema with fail-safe defaults. */
  static Config: z<ControlPlaneConfig> = z.object({
    dataDir: z.string().default(''),
    maxInMemoryTraces: z.number().default(5000),
    persistTraces: z.boolean().default(true),
    redactAttributes: z.boolean().default(true),
    maxAttributeLength: z.number().default(512),
    registerDefaults: z.boolean().default(true),
  })

  private readonly ownership: OwnershipRegistry
  private readonly traceStore: UnifiedTraceStore
  private readonly auditLog: HashChainAuditLog
  private readonly ownershipFilePath: string
  private readonly serviceLookup: (serviceKey: string) => unknown

  /**
   * Construct and mount `ctx.controlPlane`.
   * @param ctx - Cordis context.
   * @param config - validated configuration.
   */
  constructor(ctx: Context, config: ControlPlaneConfig) {
    super(ctx, 'controlPlane')
    const dataDir = config.dataDir !== '' ? resolve(config.dataDir) : resolve(process.cwd(), '.scaffold', 'control-plane')
    mkdirSync(dataDir, { recursive: true })
    this.ownershipFilePath = join(dataDir, 'ownership.json')
    this.auditLog = new HashChainAuditLog(join(dataDir, 'audit.jsonl'))
    this.serviceLookup = (serviceKey: string): unknown => {
      const service: unknown = ctx.get(serviceKey, false)
      return service
    }

    const persistOwnership = (): void => {
      writeJsonAtomic(this.ownershipFilePath, this.ownership.toSnapshot())
    }

    if (existsSync(this.ownershipFilePath)) {
      const rawText = readFileSync(this.ownershipFilePath, 'utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        throw new ControlPlaneError('ownership.json contains invalid JSON', 'STATE_CORRUPT')
      }
      const snapshot = parseOwnershipSnapshot(parsed)
      this.ownership = new OwnershipRegistry(registryOptionsFromSnapshot(snapshot, { onChange: persistOwnership }))
    } else {
      this.ownership = new OwnershipRegistry({ seedDefaults: config.registerDefaults ?? true, onChange: persistOwnership })
      persistOwnership()
    }

    this.traceStore = new UnifiedTraceStore({
      dataDir,
      persistTraces: config.persistTraces ?? true,
      redactAttributes: config.redactAttributes ?? true,
      maxAttributeLength: config.maxAttributeLength ?? 512,
      maxInMemoryTraces: config.maxInMemoryTraces ?? 5000,
    })
    this.auditLog.append('service.mounted', 'control-plane', 'controlPlane service initialized', {
      participants: this.ownership.participants().length,
    })
  }

  /**
   * Get domain ownership specification.
   * @param domain - control domain.
   * @returns Domain ownership spec.
   */
  specification(domain: ControlDomain): DomainOwnershipSpec {
    return this.ownership.specification(domain)
  }

  /**
   * List all four domain ownership specifications.
   * @returns All domain specs in canonical order.
   */
  specifications(): DomainOwnershipSpec[] {
    return this.ownership.specifications()
  }

  /**
   * List participants, optionally filtered by domain.
   * @param domain - optional domain filter.
   * @returns Matching participant records.
   */
  participants(domain?: ControlDomain): ControlParticipant[] {
    return this.ownership.participants(domain)
  }

  /**
   * Register a gateway or adapter (or idempotent authority declaration). Second
   * authorities and cross-domain delegations are rejected with `OWNER_CONFLICT`.
   * @param input - participant input.
   * @returns Registered participant.
   */
  registerParticipant(input: ParticipantInput): ControlParticipant {
    const participant = this.ownership.register(input)
    this.auditLog.append('participant.register', 'control-plane', `${input.domain}:${input.id}`, {
      role: participant.role,
      delegatesTo: participant.delegatesTo ?? '',
    })
    return participant
  }

  /**
   * Remove a non-authority participant with no dependents.
   * @param id - participant id.
   * @returns true when removed, false when absent.
   */
  unregisterParticipant(id: string): boolean {
    const removed = this.ownership.unregister(id)
    if (removed) {
      this.auditLog.append('participant.unregister', 'control-plane', id, {})
    }
    return removed
  }

  /**
   * Explicitly transfer a domain's authority with mandatory reason (recorded in hash-chained audit).
   * @param domain - control domain.
   * @param newAuthorityId - new authority id.
   * @param reason - non-empty human reason.
   * @param newServiceKey - optional `ctx` service key for the new authority.
   * @returns Updated domain ownership specification.
   */
  overrideAuthority(domain: ControlDomain, newAuthorityId: string, reason: string, newServiceKey?: string): DomainOwnershipSpec {
    const before = this.ownership.specification(domain).authorityId
    const spec = this.ownership.overrideAuthority(domain, newAuthorityId, reason, newServiceKey)
    this.auditLog.append('authority.override', 'control-plane', `${domain}: ${before} -> ${newAuthorityId}`, {
      reason,
      domain,
      previousAuthorityId: before,
      newAuthorityId,
    })
    return spec
  }

  /**
   * Check whether claimant is the authoritative service of the domain.
   * @param domain - control domain.
   * @param claimantId - claimant participant id.
   * @returns true iff claimant is the unique authority.
   */
  isAuthoritative(domain: ControlDomain, claimantId: string): boolean {
    return this.ownership.isAuthoritative(domain, claimantId)
  }

  /**
   * Assert that claimant is the authoritative owner; denies and audits on failure.
   * @param domain - control domain.
   * @param claimantId - claimant participant id.
   */
  assertAuthoritative(domain: ControlDomain, claimantId: string): void {
    try {
      this.ownership.assertAuthoritative(domain, claimantId)
    } catch (error) {
      this.auditLog.append('authority.denied', 'control-plane', `${domain}:${claimantId}`, {
        claimantId,
        authorityId: this.ownership.specification(domain).authorityId,
      })
      throw error
    }
  }

  /**
   * Non-throwing authority check returning machine code and reason.
   * @param domain - control domain.
   * @param claimantId - claimant participant id.
   * @returns Authority check result.
   */
  checkAuthority(domain: ControlDomain, claimantId: string): AuthorityCheckResult {
    const result = this.ownership.checkAuthority(domain, claimantId)
    if (!result.allowed) {
      this.auditLog.append('authority.denied', 'control-plane', `${domain}:${claimantId}`, {
        claimantId,
        code: result.code,
      })
    }
    return result
  }

  /**
   * Resolve the delegation chain from a participant up to its domain authority.
   * @param domain - control domain.
   * @param id - starting participant id.
   * @returns Chain of participant ids ending at authorityId.
   */
  delegationChain(domain: ControlDomain, id: string): string[] {
    return this.ownership.delegationChain(domain, id)
  }

  /**
   * Audit all four domains (and live `ctx` mounting when available).
   * @param options - `requireMountedAuthorities` also requires authority `ctx` keys to be present.
   * @returns Convergence audit report.
   */
  auditRuntime(options?: { readonly requireMountedAuthorities?: boolean }): ControlPlaneAudit {
    return this.ownership.audit(this.serviceLookup, options)
  }

  /**
   * List hash-chained control-plane audit entries.
   * @returns Copy of all audit entries.
   */
  auditEntries(): AuditEntry[] {
    return [...this.auditLog.list()]
  }

  /**
   * Verify the hash-chained control-plane audit log integrity.
   * @returns `{ ok, length, firstBadSeq }` verification result.
   */
  verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    return this.auditLog.verify()
  }

  /**
   * Record a unified trace event (redacted).
   * @param input - trace event input.
   * @returns Recorded trace event.
   */
  traceEvent(input: TraceEventInput): TraceEvent {
    return this.traceStore.recordEvent(input)
  }

  /**
   * Start a unified trace span (`turn`, `step`, `tool`, `model`, `memory`, `approval`, `delivery`).
   * @param domain - trace domain.
   * @param name - span name.
   * @param options - parent context and attributes.
   * @returns Span handle to `.end()`.
   */
  traceSpan(domain: TraceDomain, name: string, options?: StartSpanOptions): TraceSpan {
    return this.traceStore.startSpan(domain, name, options)
  }

  /**
   * Query recorded trace events.
   * @param filter - optional trace/session/domain/time/limit filter.
   * @returns Matching trace events.
   */
  traceQuery(filter?: TraceFilter): TraceEvent[] {
    return this.traceStore.query(filter)
  }

  /**
   * Check whether all seven trace domains have recorded entries.
   * @param sessionId - optional session filter.
   * @returns Coverage report.
   */
  traceCoverage(sessionId?: string): TraceCoverage {
    return this.traceStore.coverage(sessionId)
  }

  /**
   * Get trace store statistics.
   * @returns Trace statistics.
   */
  traceStats(): TraceStoreStats {
    return this.traceStore.stats()
  }

  /**
   * Return persisted ownership snapshot for inspection or migration.
   * @returns Ownership snapshot.
   */
  ownershipSnapshot(): OwnershipSnapshot {
    return this.ownership.toSnapshot()
  }
}

export type { TraceSpan } from './trace.ts'
