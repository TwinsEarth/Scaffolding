import { describe, expect, it } from 'vitest'
import {
  G2_AUTO_APPROVAL_COUNTDOWN_MS,
  G2_AUTO_APPROVAL_RATE_LIMIT,
  G2AutoApprovalTracker,
} from '../src/index.ts'

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function setup(start = 1_000_000): { tracker: G2AutoApprovalTracker; advance: (ms: number) => void; now: () => number } {
  let current = start
  const tracker = new G2AutoApprovalTracker({ now: () => current })
  return {
    tracker,
    advance: (ms: number) => { current += ms },
    now: () => current,
  }
}

function autoApprove(tracker: G2AutoApprovalTracker, advance: (ms: number) => void, sessionId: string, toolName: string): void {
  const reservation = tracker.beginAutoApproval(sessionId, toolName)
  expect(reservation).toBeDefined()
  advance(G2_AUTO_APPROVAL_COUNTDOWN_MS + 1)
  expect(tracker.completeAutoApproval(reservation!.id)).toBe(true)
  advance(1)
}

describe('G2AutoApprovalTracker: 3-minute reuse and countdown', () => {
  it('offers a 3-second automatic countdown only after a manual approval for the same session and tool', () => {
    const { tracker, now } = setup()
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()

    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(true)
    expect(tracker.isAutoApprovalEligible('s1', 'write')).toBe(false)
    expect(tracker.isAutoApprovalEligible('s2', 'bash')).toBe(false)

    const reservation = tracker.beginAutoApproval('s1', 'bash')
    expect(reservation).toMatchObject({
      sessionId: 's1',
      toolName: 'bash',
      countdownMs: 3_000,
      startedAt: now(),
    })
    expect(tracker.snapshot('s1', 'bash').pendingReservations).toBe(1)
  })

  it('does not refresh the 3-minute window from automatic approvals', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    advance(30 * SECOND)
    autoApprove(tracker, advance, 's1', 'bash')
    advance(2 * MINUTE + 31 * SECOND)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()
  })

  it('allows exactly three minutes from the last manual approval and then falls back', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    advance(3 * MINUTE)
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(true)
    advance(1)
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(false)
  })

  it('allows at most one countdown in flight per session and spaces automatic grants by more than three seconds', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    const first = tracker.beginAutoApproval('s1', 'bash')
    expect(first).toBeDefined()
    // A concurrent duplicate must fall back to manual approval instead of producing a second grant.
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()

    advance(3 * SECOND)
    expect(tracker.completeAutoApproval(first!.id)).toBe(true)
    // Completion at the same instant cannot start another countdown.
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()
    advance(1)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeDefined()
  })

  it('releases the pending countdown without consuming quota when cancelled or unavailable', () => {
    const { tracker } = setup()
    tracker.recordManualApproval('s1', 'bash')
    const reservation = tracker.beginAutoApproval('s1', 'bash')!
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({ pendingReservations: 1, remainingQuota: 9 })
    expect(tracker.cancelAutoApproval(reservation.id)).toBe(true)
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({
      pendingReservations: 0,
      automaticApprovalsInWindow: 0,
      remainingQuota: 10,
      eligible: true,
    })
    expect(tracker.completeAutoApproval(reservation.id)).toBe(false)
    expect(tracker.snapshot('s1', 'bash').automaticApprovalsInWindow).toBe(0)
  })
})

describe('G2AutoApprovalTracker: rolling 60-second quota', () => {
  it('counts pending reservations and falls back on the 11th request in the rolling window', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    for (let index = 0; index < G2_AUTO_APPROVAL_RATE_LIMIT - 1; index += 1) {
      autoApprove(tracker, advance, 's1', 'bash')
    }
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({
      automaticApprovalsInWindow: 9,
      pendingReservations: 0,
      remainingQuota: 1,
      eligible: true,
    })

    const tenth = tracker.beginAutoApproval('s1', 'bash')
    expect(tenth).toBeDefined()
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({
      automaticApprovalsInWindow: 9,
      pendingReservations: 1,
      remainingQuota: 0,
      eligible: false,
    })
    advance(G2_AUTO_APPROVAL_COUNTDOWN_MS + 1)
    expect(tracker.completeAutoApproval(tenth!.id)).toBe(true)
    advance(1)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()

    // Roll the window past every completed approval: quota opens again.
    advance(60 * SECOND)
    expect(tracker.snapshot('s1', 'bash').automaticApprovalsInWindow).toBe(0)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeDefined()
  })

  it('treats manual confirmations as not consuming auto quota or pending reservations', () => {
    const { tracker, now } = setup()
    tracker.recordManualApproval('s1', 'bash')
    tracker.recordManualApproval('s1', 'bash')
    tracker.recordManualApproval('s1', 'bash')
    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash', now())).toMatchObject({
      automaticApprovalsInWindow: 0,
      pendingReservations: 0,
      remainingQuota: 10,
    })
  })
})

describe('G2AutoApprovalTracker: manual trust tiers', () => {
  it('grants 3 hours after 3 manual approvals within 60 minutes', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    advance(10 * MINUTE)
    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash').tier).toBe('recent')
    advance(10 * MINUTE)
    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash').tier).toBe('three-hour')
    expect(tracker.manualApprovalCounts('s1', 'bash')).toMatchObject({
      threeManualInHourWindow: 3,
      sixManualInSixHourWindow: 3,
      manualInSixtySixHourWindow: 3,
      permanent: false,
    })

    advance(3 * HOUR)
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(true)
    advance(1)
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(false)
    expect(tracker.snapshot('s1', 'bash').tier).toBe('none')
  })

  it('grants 7 days after 6 manual approvals within 6 hours even when the 3-minute window lapses', () => {
    const { tracker, advance } = setup()
    for (let index = 0; index < 5; index += 1) {
      tracker.recordManualApproval('s1', 'bash')
      advance(30 * MINUTE)
    }
    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash').tier).toBe('seven-day')
    expect(tracker.manualApprovalCounts('s1', 'bash').sixManualInSixHourWindow).toBe(6)

    advance(6 * HOUR + 1)
    expect(tracker.manualApprovalCounts('s1', 'bash').sixManualInSixHourWindow).toBe(0)
    expect(tracker.snapshot('s1', 'bash').tier).toBe('seven-day')
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(true)

    advance(7 * DAY - (6 * HOUR + 1))
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(true)
    advance(1)
    expect(tracker.isAutoApprovalEligible('s1', 'bash')).toBe(false)
  })

  it('grants permanent trust only after more than 22 manual approvals within 66 hours and keeps the 3-second spacing limit', () => {
    const { tracker, advance } = setup()
    for (let index = 0; index < 22; index += 1) {
      tracker.recordManualApproval('s1', 'bash')
      advance(MINUTE)
    }
    expect(tracker.manualApprovalCounts('s1', 'bash')).toMatchObject({
      manualInSixtySixHourWindow: 22,
      permanent: false,
    })

    advance(2 * HOUR)
    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash').tier).toBe('permanent')
    expect(tracker.manualApprovalCounts('s1', 'bash').permanent).toBe(true)

    advance(30 * DAY)
    const first = tracker.beginAutoApproval('s1', 'bash')
    expect(first).toBeDefined()
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()
    advance(G2_AUTO_APPROVAL_COUNTDOWN_MS)
    expect(tracker.completeAutoApproval(first!.id)).toBe(true)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()
    advance(1)
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeDefined()
  })

  it('does not count automatic approvals toward manual trust tiers', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    for (let index = 0; index < 5; index += 1) {
      autoApprove(tracker, advance, 's1', 'bash')
    }
    expect(tracker.manualApprovalCounts('s1', 'bash')).toMatchObject({
      threeManualInHourWindow: 1,
      sixManualInSixHourWindow: 1,
      manualInSixtySixHourWindow: 1,
      permanent: false,
    })
    expect(tracker.snapshot('s1', 'bash').tier).toBe('recent')
  })
})

describe('G2AutoApprovalTracker: rejection and session cleanup', () => {
  it('clears remembered trust when the user rejects a countdown', () => {
    const { tracker, advance } = setup()
    for (let index = 0; index < 23; index += 1) {
      tracker.recordManualApproval('s1', 'bash')
      advance(SECOND)
    }
    expect(tracker.snapshot('s1', 'bash').tier).toBe('permanent')

    autoApprove(tracker, advance, 's1', 'bash')
    const reservation = tracker.beginAutoApproval('s1', 'bash')!
    expect(reservation).toBeDefined()
    advance(1 * SECOND)
    expect(tracker.rejectAutoApproval(reservation.id)).toBe(true)
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({
      eligible: false,
      recentManualApproval: false,
      tier: 'none',
      pendingReservations: 0,
      automaticApprovalsInWindow: 1,
    })
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()

    tracker.recordManualApproval('s1', 'bash')
    expect(tracker.snapshot('s1', 'bash').tier).toBe('recent')
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeDefined()
  })

  it('clears trust, quota and pending reservations on session exit without affecting other sessions', () => {
    const { tracker, advance } = setup()
    tracker.recordManualApproval('s1', 'bash')
    tracker.recordManualApproval('s2', 'bash')
    autoApprove(tracker, advance, 's1', 'bash')
    tracker.recordManualApproval('s1', 'bash')
    const pending = tracker.beginAutoApproval('s1', 'bash')
    expect(pending).toBeDefined()
    expect(tracker.snapshot('s1', 'bash').pendingReservations).toBe(1)

    tracker.clearSession('s1')
    expect(tracker.beginAutoApproval('s1', 'bash')).toBeUndefined()
    expect(tracker.completeAutoApproval(pending!.id)).toBe(false)
    expect(tracker.snapshot('s1', 'bash')).toMatchObject({
      eligible: false,
      automaticApprovalsInWindow: 0,
      pendingReservations: 0,
      remainingQuota: 10,
    })
    expect(tracker.beginAutoApproval('s2', 'bash')).toBeDefined()
  })
})
