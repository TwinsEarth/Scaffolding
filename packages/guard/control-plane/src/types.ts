/**
 * Public types for control-plane ownership convergence and unified trace.
 *
 * @module @deepseek-ai/dsh-control-plane/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Four control domains that each have exactly one authoritative owner. */
export type ControlDomain = 'schedule' | 'approval' | 'sandbox' | 'memory'

/** Participant role inside one control domain. */
export type ParticipantRole = 'authority' | 'gateway' | 'adapter'

/** Human- and machine-readable ownership declaration for one domain. */
export interface DomainOwnershipSpec {
  readonly domain: ControlDomain
  readonly authorityId: string
  readonly authorityServiceKey: string | null
  readonly side: 'DSH' | 'AgentOS'
  readonly responsibilities: string
  readonly rationale: string
  readonly packages: readonly string[]
}

/** One registered participant (authority, gateway or adapter) in a domain. */
export interface ControlParticipant {
  readonly domain: ControlDomain
  readonly id: string
  readonly role: ParticipantRole
  readonly delegatesTo: string | null
  readonly serviceKey: string | null
  readonly package: string | null
  readonly description: string
  readonly registeredAt: string
}

/** Input for registering a participant. */
export interface ParticipantInput {
  readonly domain: ControlDomain
  readonly id: string
  readonly role: ParticipantRole
  readonly delegatesTo?: string | null | undefined
  readonly serviceKey?: string | null | undefined
  readonly package?: string | null | undefined
  readonly description?: string | undefined
}

/** Non-throwing authority check result. */
export interface AuthorityCheckResult {
  readonly allowed: boolean
  readonly code: string
  readonly reason: string
}

/** Audit outcome for one domain. */
export interface DomainAuditResult {
  readonly domain: ControlDomain
  readonly authorityId: string
  readonly authorityServiceKey: string | null
  readonly authorityMounted: boolean | null
  readonly converged: boolean
  readonly findings: string[]
}

/** Full control-plane ownership audit report. */
export interface ControlPlaneAudit {
  readonly converged: boolean
  readonly auditedAt: string
  readonly domains: DomainAuditResult[]
  readonly findings: string[]
}

/** Unified trace domain covering the seven cross-cutting stages. */
export type TraceDomain = 'turn' | 'step' | 'tool' | 'model' | 'memory' | 'approval' | 'delivery'

/** Whether the record completes a span or is a point-in-time event. */
export type TracePhase = 'span' | 'event'

/** Terminal outcome status of a span or event. */
export type TraceStatus = 'ok' | 'error' | 'denied' | 'timeout' | 'cancelled'

/** Scalar trace attribute value after redaction. */
export type TraceAttributeValue = string | number | boolean

/** One recorded trace entry. */
export interface TraceEvent {
  readonly id: string
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | null
  readonly domain: TraceDomain
  readonly phase: TracePhase
  readonly name: string
  readonly status: TraceStatus
  readonly at: string
  readonly durationMs: number | null
  readonly sessionId: string | null
  readonly turnId: string | null
  readonly attributes: Record<string, TraceAttributeValue>
}

/** W3C Trace Context identifiers. */
export interface TraceContext {
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: string
}

/** Filter for trace queries. */
export interface TraceFilter {
  readonly traceId?: string
  readonly sessionId?: string
  readonly domain?: TraceDomain
  readonly since?: string
  readonly limit?: number
}

/** Trace domain coverage report. */
export interface TraceCoverage {
  readonly required: TraceDomain[]
  readonly observed: TraceDomain[]
  readonly missing: TraceDomain[]
  readonly complete: boolean
}

/** Trace store statistics. */
export interface TraceStoreStats {
  readonly count: number
  readonly droppedCorruptLines: number
  readonly byDomain: Record<TraceDomain, number>
}

/** Input for recording a point-in-time trace event. */
export interface TraceEventInput {
  readonly domain: TraceDomain
  readonly name: string
  readonly status?: TraceStatus
  readonly traceId?: string
  readonly spanId?: string
  readonly parentSpanId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly attributes?: Record<string, unknown>
}

/** Options when starting a trace span. */
export interface StartSpanOptions {
  readonly traceId?: string
  readonly spanId?: string
  readonly parentSpanId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly attributes?: Record<string, unknown>
}

/** Service configuration for `ctx.controlPlane`. */
export interface ControlPlaneConfig {
  readonly dataDir: string
  readonly maxInMemoryTraces?: number
  readonly persistTraces?: boolean
  readonly redactAttributes?: boolean
  readonly maxAttributeLength?: number
  readonly registerDefaults?: boolean
}

/** Machine-readable error codes for control plane operations. */
export type ControlPlaneErrorCode =
  | 'UNKNOWN_DOMAIN'
  | 'OWNER_CONFLICT'
  | 'INVALID_PARTICIPANT'
  | 'DELEGATION_CYCLE'
  | 'DELEGATION_ORPHAN'
  | 'NOT_AUTHORITY'
  | 'INVALID_TRACE_DOMAIN'
  | 'STATE_CORRUPT'

/** Typed error raised by control-plane operations. */
export class ControlPlaneError extends HarnessError {
  /** Stable error code. */
  override readonly code: ControlPlaneErrorCode

  constructor(message: string, code: ControlPlaneErrorCode) {
    super(message, code)
    this.name = 'ControlPlaneError'
    this.code = code
  }
}
