/**
 * G2 automatic approval tracker.
 *
 * Policy (session + tool name scope):
 * - A manual approval is reusable for 3 minutes.
 * - Reuse shows a 3-second client countdown; at most one countdown may be pending per session and
 *   completed automatic approvals are spaced by the countdown (never faster than 3 seconds).
 * - A rolling 60-second window allows at most 10 automatic approvals per session. Pending
 *   countdowns reserve quota until they settle; cancellation or no answer releases the reservation.
 * - 3 manual approvals within 60 minutes grant automatic approval for 3 hours.
 * - 6 manual approvals within 6 hours grant automatic approval for 7 days.
 * - More than 22 manual approvals within 66 hours grant permanent automatic approval.
 * - Automatic approvals never refresh trust windows or tier grants.
 * - Explicit rejection during a countdown clears the tool's remembered trust.
 */

/** Countdown shown by the approval card before an automatic grant. */
export const G2_AUTO_APPROVAL_COUNTDOWN_MS = 3_000
/** Manual-approval reuse window. */
export const G2_AUTO_APPROVAL_REUSE_WINDOW_MS = 3 * 60_000
/** Rolling per-session automatic-approval rate window. */
export const G2_AUTO_APPROVAL_RATE_WINDOW_MS = 60_000
/** Maximum automatic approvals per session within the rolling rate window. */
export const G2_AUTO_APPROVAL_RATE_LIMIT = 10
/** Minimum spacing between automatic approvals. */
export const G2_AUTO_APPROVAL_MIN_INTERVAL_MS = 3_000
/** Safety TTL for a countdown reservation that never settles. */
export const G2_AUTO_APPROVAL_PENDING_TTL_MS = 60_000

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Tier grants derived from manual approvals. */
export interface G2AutoApprovalTierGrants {
  readonly threeManualInHourWindow: number
  readonly sixManualInSixHourWindow: number
  readonly manualInSixtySixHourWindow: number
  readonly permanent: boolean
}

/** A reserved automatic-approval countdown. */
export interface G2AutoApprovalReservation {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly invocationId?: string
  readonly startedAt: number
  readonly countdownMs: number
}

/** Read-only snapshot used for tests and diagnostics. */
export interface G2AutoApprovalSnapshot {
  readonly eligible: boolean
  readonly recentManualApproval: boolean
  readonly tier: 'none' | 'recent' | 'three-hour' | 'seven-day' | 'permanent'
  readonly trustedUntil?: number
  readonly automaticApprovalsInWindow: number
  readonly pendingReservations: number
  readonly remainingQuota: number
}

/**
 * Options for the G2 auto-approval tracker.
 */
export interface G2AutoApprovalTrackerOptions {
  /** Clock override; defaults to `Date.now`. */
  readonly now?: () => number
}

interface ToolTrustState {
  lastManualAt?: number
  manualApprovals: number[]
  trustedUntil?: number
  tier: 'none' | 'three-hour' | 'seven-day' | 'permanent'
  permanent: boolean
}

interface SessionState {
  tools: Map<string, ToolTrustState>
  /** Completed automatic approvals (timestamps). */
  autoApprovals: number[]
  /** Countdowns that have not settled yet. */
  pending: Map<string, G2AutoApprovalReservation>
  lastAutoCompletedAt?: number
}

interface StoredReservation {
  readonly sessionId: string
  readonly reservation: G2AutoApprovalReservation
}

function isWithin(now: number, timestamp: number, windowMs: number): boolean {
  return now >= timestamp && now - timestamp <= windowMs
}

/**
 * Tracks G2 reuse windows, tier grants, rolling quotas and countdown reservations.
 */
export class G2AutoApprovalTracker {
  private readonly clock: () => number
  private readonly sessions = new Map<string, SessionState>()
  private readonly reservations = new Map<string, StoredReservation>()
  private nextReservationId = 1

  constructor(options: G2AutoApprovalTrackerOptions = {}) {
    this.clock = options.now ?? (() => Date.now())
  }

  /**
   * Current tracker time.
   * @returns The numeric result.
   */
  now(): number {
    return this.clock()
  }

  /**
   * Reserve an automatic-approval countdown when the tool is currently trusted and quota remains.
   * Returns `undefined` when the caller must fall back to a normal manual approval card.
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param invocationId - Tool invocation identifier.
   * @param now - Current time, in epoch milliseconds.
   * @returns The result, or undefined when none applies.
   */
  beginAutoApproval(
    sessionId: string,
    toolName: string,
    invocationId?: string,
    now: number = this.clock(),
  ): G2AutoApprovalReservation | undefined {
    this.prune(now)
    const session = this.sessions.get(sessionId)
    if (session === undefined) return undefined
    if (!this.isEligible(session, toolName, now)) return undefined
    // The countdown is the minimum automatic-approval interval; only one may be in flight per
    // session so concurrent duplicates cannot grant two G2 actions within three seconds.
    if (session.pending.size > 0) return undefined
    if (session.lastAutoCompletedAt !== undefined && now <= session.lastAutoCompletedAt) return undefined
    if (session.autoApprovals.length + session.pending.size >= G2_AUTO_APPROVAL_RATE_LIMIT) return undefined

    const id = `g2a_${String(this.nextReservationId)}`
    this.nextReservationId += 1
    const reservation: G2AutoApprovalReservation = {
      id,
      sessionId,
      toolName,
      ...(invocationId === undefined ? {} : { invocationId }),
      startedAt: now,
      countdownMs: G2_AUTO_APPROVAL_COUNTDOWN_MS,
    }
    session.pending.set(id, reservation)
    this.reservations.set(id, { sessionId, reservation })
    return reservation
  }

  /**
   * Complete a reserved countdown as an automatic `allowed-once` grant.
   * @param reservationId - Auto-approval reservation identifier.
   * @param now - Current time, in epoch milliseconds.
   * @returns True when the condition holds.
   */
  completeAutoApproval(reservationId: string, now: number = this.clock()): boolean {
    this.prune(now)
    const stored = this.reservations.get(reservationId)
    if (stored === undefined) return false
    const session = this.sessions.get(stored.sessionId)
    if (session === undefined || !session.pending.delete(reservationId)) {
      this.reservations.delete(reservationId)
      return false
    }
    this.reservations.delete(reservationId)
    session.autoApprovals.push(now)
    session.lastAutoCompletedAt = now
    return true
  }

  /**
   * Release a pending countdown without granting or consuming quota.
   * @param reservationId - Auto-approval reservation identifier.
   * @param now - Current time, in epoch milliseconds.
   * @returns True when the condition holds.
   */
  cancelAutoApproval(reservationId: string, now: number = this.clock()): boolean {
    this.prune(now)
    const stored = this.reservations.get(reservationId)
    if (stored === undefined) return false
    this.reservations.delete(reservationId)
    const session = this.sessions.get(stored.sessionId)
    if (session === undefined) return false
    return session.pending.delete(reservationId)
  }

  /**
   * Reject a pending countdown: release its reservation and clear all remembered trust for the
   * tool so the next request requires manual confirmation again.
   * @param reservationId - Auto-approval reservation identifier.
   * @param now - Current time, in epoch milliseconds.
   * @returns True when the condition holds.
   */
  rejectAutoApproval(reservationId: string, now: number = this.clock()): boolean {
    this.prune(now)
    const stored = this.reservations.get(reservationId)
    if (stored === undefined) return false
    const { sessionId, reservation } = stored
    this.reservations.delete(reservationId)
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    const released = session.pending.delete(reservationId)
    session.tools.delete(reservation.toolName)
    return released
  }

  /**
   * Record a manual `allowed-once` approval. Automatic approvals must not call this method.
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param now - Current time, in epoch milliseconds.
   */
  recordManualApproval(sessionId: string, toolName: string, now: number = this.clock()): void {
    this.prune(now)
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = { tools: new Map(), autoApprovals: [], pending: new Map() }
      this.sessions.set(sessionId, session)
    }
    let trust = session.tools.get(toolName)
    if (trust === undefined) {
      trust = { manualApprovals: [], tier: 'none', permanent: false }
      session.tools.set(toolName, trust)
    }

    trust.manualApprovals.push(now)
    trust.manualApprovals = trust.manualApprovals.filter(timestamp => isWithin(now, timestamp, 66 * HOUR_MS))
    trust.lastManualAt = now

    const inHour = trust.manualApprovals.filter(timestamp => isWithin(now, timestamp, HOUR_MS)).length
    const inSixHours = trust.manualApprovals.filter(timestamp => isWithin(now, timestamp, 6 * HOUR_MS)).length
    const inSixtySixHours = trust.manualApprovals.filter(timestamp => isWithin(now, timestamp, 66 * HOUR_MS)).length

    if (inSixtySixHours > 22) {
      trust.permanent = true
      trust.tier = 'permanent'
    } else if (inSixHours >= 6) {
      const until = now + 7 * DAY_MS
      if (until >= (trust.trustedUntil ?? 0)) {
        trust.trustedUntil = until
        trust.tier = 'seven-day'
      }
    } else if (inHour >= 3) {
      const until = now + 3 * HOUR_MS
      if (until >= (trust.trustedUntil ?? 0)) {
        trust.trustedUntil = until
        trust.tier = 'three-hour'
      }
    }
  }

  /**
   * Clear all remembered automatic-approval trust for one tool in one session.
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param now - Current time, in epoch milliseconds.
   */
  clearToolAuthorization(sessionId: string, toolName: string, now: number = this.clock()): void {
    this.prune(now)
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    session.tools.delete(toolName)
    for (const reservation of [...session.pending.values()]) {
      if (reservation.toolName === toolName) this.cancelAutoApproval(reservation.id, now)
    }
  }

  /**
   * Clear all G2 automatic-approval state for a session (leaving Agent Universe).
   * @param sessionId - Session identifier.
   */
  clearSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    for (const reservationId of session.pending.keys()) this.reservations.delete(reservationId)
    this.sessions.delete(sessionId)
  }

  /**
   * Whether a new countdown would currently be offered.
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param now - Current time, in epoch milliseconds.
   * @returns True when the condition holds.
   */
  isAutoApprovalEligible(sessionId: string, toolName: string, now: number = this.clock()): boolean {
    this.prune(now)
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    if (!this.isEligible(session, toolName, now)) return false
    if (session.pending.size > 0) return false
    if (session.lastAutoCompletedAt !== undefined && now <= session.lastAutoCompletedAt) return false
    return session.autoApprovals.length + session.pending.size < G2_AUTO_APPROVAL_RATE_LIMIT
  }

  /**
   * Inspect the current trust tier and quota state for a session + tool.
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param now - Current time, in epoch milliseconds.
   * @returns The resulting value.
   */
  snapshot(sessionId: string, toolName: string, now: number = this.clock()): G2AutoApprovalSnapshot {
    this.prune(now)
    const session = this.sessions.get(sessionId)
    const trust = session?.tools.get(toolName)
    const recentManualApproval = trust?.lastManualAt !== undefined
      && isWithin(now, trust.lastManualAt, G2_AUTO_APPROVAL_REUSE_WINDOW_MS)
    let tier: G2AutoApprovalSnapshot['tier'] = 'none'
    if (trust?.permanent === true) tier = 'permanent'
    else if (trust?.trustedUntil !== undefined && trust.trustedUntil >= now) {
      tier = trust.tier === 'seven-day' ? 'seven-day' : 'three-hour'
    } else if (recentManualApproval) tier = 'recent'

    const automaticApprovalsInWindow = session?.autoApprovals.length ?? 0
    const pendingReservations = session?.pending.size ?? 0
    const eligible = session !== undefined
      && trust !== undefined
      && tier !== 'none'
      && pendingReservations === 0
      && (session.lastAutoCompletedAt === undefined || now > session.lastAutoCompletedAt)
      && automaticApprovalsInWindow + pendingReservations < G2_AUTO_APPROVAL_RATE_LIMIT

    return {
      eligible,
      recentManualApproval,
      tier,
      ...(trust?.trustedUntil === undefined ? {} : { trustedUntil: trust.trustedUntil }),
      automaticApprovalsInWindow,
      pendingReservations,
      remainingQuota: Math.max(0, G2_AUTO_APPROVAL_RATE_LIMIT - automaticApprovalsInWindow - pendingReservations),
    }
  }

  /**
   * Number of manual approvals currently observed in the tier windows (diagnostics/tests).
   * @param sessionId - Session identifier.
   * @param toolName - Tool name.
   * @param now - Current time, in epoch milliseconds.
   * @returns The resulting value.
   */
  manualApprovalCounts(sessionId: string, toolName: string, now: number = this.clock()): G2AutoApprovalTierGrants {
    this.prune(now)
    const trust = this.sessions.get(sessionId)?.tools.get(toolName)
    const history = trust?.manualApprovals ?? []
    return {
      threeManualInHourWindow: history.filter(timestamp => isWithin(now, timestamp, HOUR_MS)).length,
      sixManualInSixHourWindow: history.filter(timestamp => isWithin(now, timestamp, 6 * HOUR_MS)).length,
      manualInSixtySixHourWindow: history.filter(timestamp => isWithin(now, timestamp, 66 * HOUR_MS)).length,
      permanent: trust?.permanent === true,
    }
  }

  private isEligible(session: SessionState, toolName: string, now: number): boolean {
    const trust = session.tools.get(toolName)
    if (trust === undefined) return false
    if (trust.permanent) return true
    if (trust.trustedUntil !== undefined && trust.trustedUntil >= now) return true
    return trust.lastManualAt !== undefined && isWithin(now, trust.lastManualAt, G2_AUTO_APPROVAL_REUSE_WINDOW_MS)
  }

  private prune(now: number): void {
    for (const [sessionId, session] of this.sessions) {
      session.autoApprovals = session.autoApprovals.filter(
        timestamp => now - timestamp < G2_AUTO_APPROVAL_RATE_WINDOW_MS,
      )
      for (const [reservationId, reservation] of [...session.pending]) {
        if (now - reservation.startedAt > G2_AUTO_APPROVAL_PENDING_TTL_MS) {
          session.pending.delete(reservationId)
          this.reservations.delete(reservationId)
        }
      }
      for (const trust of session.tools.values()) {
        trust.manualApprovals = trust.manualApprovals.filter(
          timestamp => isWithin(now, timestamp, 66 * HOUR_MS),
        )
      }
      if (session.tools.size === 0 && session.autoApprovals.length === 0 && session.pending.size === 0) {
        this.sessions.delete(sessionId)
      }
    }
  }
}
