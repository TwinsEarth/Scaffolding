import {
  AgentOsError,
  localDayKey,
  randomId,
} from '@deepseek-ai/dsh-agentos-core'

/**
 * Purpose category of a token budget account.
 */
export type BudgetKind = 'main' | 'task' | 'child' | 'sandbox'

/**
 * Per-budget accounting counters.
 */
export interface BudgetAccount {
  readonly budgetId: string
  readonly kind: BudgetKind
  readonly limit: number
  readonly used: number
  readonly reserved: number
  readonly estimatedUsed: number
  readonly actualUsed: number
  readonly parentBudgetId: string | undefined
  readonly backingReservationId: string | undefined
  readonly closed: boolean
}

/**
 * One in-flight token reservation held against a budget account.
 */
export interface TokenReservation {
  readonly reservationId: string
  readonly budgetId: string
  readonly amount: number
  readonly createdAt: number
  readonly settled: boolean
  readonly purpose: string
}

interface MutableBudget {
  budgetId: string
  kind: BudgetKind
  limit: number
  used: number
  reserved: number
  estimatedUsed: number
  actualUsed: number
  parentBudgetId: string | undefined
  backingReservationId: string | undefined
  closed: boolean
}

interface MutableReservation {
  reservationId: string
  budgetId: string
  amount: number
  createdAt: number
  settled: boolean
  purpose: string
}

/**
  * Token usage ledger with atomic reservations, child-budget backing reservations on parent accounts (preventing concurrent
  * oversubscription and reclaiming unused child budget on close), daily rollover tracking, and usage-source attribution.
 */
export class TokenLedger {
  private readonly budgets = new Map<string, MutableBudget>()
  private readonly reservations = new Map<string, MutableReservation>()
  private dailyLimitValue: number
  private dayKey: string
  private dailyUsedValue = 0
  private dailyReservedValue = 0

  /**
   * Create a ledger bound to a daily budget ceiling.
   * @param dailyLimit - initial daily token limit.
   * @param nowMs - current epoch milliseconds for initial day key.
   */
  constructor(dailyLimit: number, nowMs: number = Date.now()) {
    this.dailyLimitValue = dailyLimit
    this.dayKey = localDayKey(nowMs)
  }

  /**
   * Update the daily ceiling from confirmed policy settings.
   * @param limit - new daily token limit.
   */
  setDailyLimit(limit: number): void {
    this.dailyLimitValue = limit
  }

  private rolloverIfNeeded(nowMs: number): void {
    const key = localDayKey(nowMs)
    if (key !== this.dayKey) {
      this.dayKey = key
      this.dailyUsedValue = 0
      // In-flight reservations remain reserved against their budgets, but were
      // reserved on the prior day; track current-day reservations separately.
      let currentDayReserved = 0
      for (const reservation of this.reservations.values()) {
        if (!reservation.settled && localDayKey(reservation.createdAt) === key) {
          currentDayReserved += reservation.amount
        }
      }
      this.dailyReservedValue = currentDayReserved
    }
  }

  /**
    * Open (or update an open budget's limit) a budget account. When `parentBudgetId` is given, `limit` is atomically reserved on the
    * parent via a backing reservation so child allocations can never exceed parent budget.
   * @param budgetId - unique budget identifier.
   * @param limit - account token ceiling.
   * @param kind - account category.
   * @param parentBudgetId - optional parent account supplying budget.
   * @param nowMs - clock for reservation timestamp.
   * @returns immutable snapshot of the account.
   */
  openBudget(budgetId: string, limit: number, kind: BudgetKind, parentBudgetId?: string, nowMs: number = Date.now()): BudgetAccount {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new AgentOsError('AGENTOS_TOKEN_CONFIG_INVALID', `Budget limit must be a positive integer: ${String(limit)}`)
    }
    this.rolloverIfNeeded(nowMs)
    const existing = this.budgets.get(budgetId)
    if (existing !== undefined) {
      if (existing.closed) {
        throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Budget "${budgetId}" is already closed`, { budgetId })
      }
      existing.limit = Math.max(limit, existing.used + existing.reserved)
      return this.toSnapshot(existing)
    }

    let backingReservationId: string | undefined
    if (parentBudgetId !== undefined) {
      const parent = this.budgets.get(parentBudgetId)
      if (parent === undefined) {
        throw new AgentOsError('AGENTOS_BUDGET_NOT_FOUND', `Parent budget "${parentBudgetId}" not found`, { budgetId: parentBudgetId })
      }
      if (parent.closed) {
        throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Parent budget "${parentBudgetId}" is closed`, { budgetId: parentBudgetId })
      }
      const backingId = randomId('backing')
      this.reserve(parentBudgetId, limit, backingId, 'child-budget-backing', nowMs)
      backingReservationId = backingId
    }

    const account: MutableBudget = {
      budgetId,
      kind,
      limit,
      used: 0,
      reserved: 0,
      estimatedUsed: 0,
      actualUsed: 0,
      parentBudgetId,
      backingReservationId,
      closed: false,
    }
    this.budgets.set(budgetId, account)
    return this.toSnapshot(account)
  }

  /**
   * Reserve tokens before an LLM call or sub-task dispatch.
   * @param budgetId - budget account to charge.
   * @param amount - token amount to reserve (must be non-negative).
   * @param reservationId - idempotency key; repeating the same id returns the existing reservation.
   * @param purpose - short non-sensitive label for diagnostics.
   * @param nowMs - clock override.
   * @returns created or existing reservation.
   */
  reserve(budgetId: string, amount: number, reservationId?: string, purpose = 'llm-call', nowMs: number = Date.now()): TokenReservation {
    this.rolloverIfNeeded(nowMs)
    if (!Number.isSafeInteger(amount) || amount < 0) {
      throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Reservation amount must be a non-negative integer: ${String(amount)}`)
    }
    const id = reservationId ?? randomId('res')
    const existing = this.reservations.get(id)
    if (existing !== undefined) {
      if (existing.budgetId !== budgetId || existing.amount !== amount) {
        throw new AgentOsError('AGENTOS_OPERATION_CONFLICT', `Reservation "${id}" already exists with different parameters`)
      }
      return { ...existing }
    }
    const budget = this.budgets.get(budgetId)
    if (budget === undefined) {
      throw new AgentOsError('AGENTOS_BUDGET_NOT_FOUND', `Budget "${budgetId}" does not exist`, { budgetId })
    }
    if (budget.closed) {
      throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Budget "${budgetId}" is closed`, { budgetId })
    }
    if (budget.used + budget.reserved + amount > budget.limit) {
      throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Budget "${budgetId}" insufficient for ${String(amount)} tokens`, {
        budgetId, limit: budget.limit, used: budget.used, reserved: budget.reserved, requested: amount,
      })
    }
    if (purpose !== 'child-budget-backing' && this.dailyUsedValue + this.dailyReservedValue + amount > this.dailyLimitValue) {
      throw new AgentOsError('AGENTOS_BUDGET_EXHAUSTED', `Daily token limit ${String(this.dailyLimitValue)} would be exceeded`, {
        dailyLimit: this.dailyLimitValue, dailyUsed: this.dailyUsedValue, dailyReserved: this.dailyReservedValue,
      })
    }
    const reservation: MutableReservation = {
      reservationId: id,
      budgetId,
      amount,
      createdAt: nowMs,
      settled: false,
      purpose,
    }
    this.reservations.set(id, reservation)
    budget.reserved += amount
    this.dailyReservedValue += amount
    return { ...reservation }
  }

  /**
   * Release an unsettled reservation back to its budget without spending tokens.
   * @param reservationId - reservation to release.
   * @returns true when an active reservation was released; false if already settled/released or missing.
   */
  release(reservationId: string): boolean {
    const reservation = this.reservations.get(reservationId)
    if (reservation === undefined || reservation.settled) return false
    const budget = this.budgets.get(reservation.budgetId)
    if (budget !== undefined) {
      budget.reserved = Math.max(0, budget.reserved - reservation.amount)
    }
    this.dailyReservedValue = Math.max(0, this.dailyReservedValue - reservation.amount)
    this.reservations.delete(reservationId)
    return true
  }

  /**
    * Settle a reservation after the provider responds. Actual provider usage is preferred; when omitted, the estimated reservation is
    * booked as `estimated`.
   * @param reservationId - reservation to settle.
   * @param actualTokens - real token count from provider usage (optional).
   * @returns settlement record with source and delta.
   */
  settle(reservationId: string, actualTokens?: number): { settledTokens: number; source: 'provider' | 'estimated'; budgetId: string } {
    const reservation = this.reservations.get(reservationId)
    if (reservation === undefined) {
      throw new AgentOsError('AGENTOS_RESERVATION_NOT_FOUND', `Reservation "${reservationId}" not found`, { reservationId })
    }
    if (reservation.settled) {
      throw new AgentOsError('AGENTOS_OPERATION_CONFLICT', `Reservation "${reservationId}" is already settled`, { reservationId })
    }
    const budget = this.budgets.get(reservation.budgetId)
    if (budget === undefined) {
      throw new AgentOsError('AGENTOS_BUDGET_NOT_FOUND', `Budget "${reservation.budgetId}" not found`)
    }
    const validActual = actualTokens !== undefined && Number.isFinite(actualTokens) && actualTokens >= 0
      ? Math.round(actualTokens)
      : undefined
    const spent = validActual ?? reservation.amount
    budget.reserved = Math.max(0, budget.reserved - reservation.amount)
    budget.used += spent
    if (validActual !== undefined) {
      budget.actualUsed += spent
    } else {
      budget.estimatedUsed += spent
    }
    this.dailyReservedValue = Math.max(0, this.dailyReservedValue - reservation.amount)
    this.dailyUsedValue += spent
    reservation.settled = true
    return {
      settledTokens: spent,
      source: validActual !== undefined ? 'provider' : 'estimated',
      budgetId: budget.budgetId,
    }
  }

  /**
    * Close a child/sandbox budget: releases its unsettled reservations and settles its parent backing reservation at the child's
    * actual `used` amount, returning unused allocated budget to the parent.
   * @param budgetId - child budget to close.
   * @returns snapshot of the closed budget and amount reclaimed by parent.
   */
  closeBudget(budgetId: string): { budget: BudgetAccount; reclaimedByParent: number } {
    const budget = this.budgets.get(budgetId)
    if (budget === undefined) {
      throw new AgentOsError('AGENTOS_BUDGET_NOT_FOUND', `Budget "${budgetId}" does not exist`, { budgetId })
    }
    if (budget.closed) {
      return { budget: this.toSnapshot(budget), reclaimedByParent: 0 }
    }
    for (const reservation of [...this.reservations.values()]) {
      if (!reservation.settled && reservation.budgetId === budgetId) {
        this.release(reservation.reservationId)
      }
    }
    let reclaimed = 0
    if (budget.backingReservationId !== undefined) {
      const backing = this.reservations.get(budget.backingReservationId)
      if (backing !== undefined && !backing.settled) {
        reclaimed = Math.max(0, backing.amount - budget.used)
        // Daily usage of this child's spend was already counted by its own reservations;
        // adjust dailyUsed back by the backing settlement to avoid double counting.
        const dailyBefore = this.dailyUsedValue
        this.settle(backing.reservationId, budget.used)
        this.dailyUsedValue = dailyBefore
      }
      budget.backingReservationId = undefined
    }
    budget.closed = true
    return { budget: this.toSnapshot(budget), reclaimedByParent: reclaimed }
  }

  /**
   * Read a budget snapshot, or undefined if unknown.
   * @param budgetId - budget identifier.
   * @returns account snapshot or undefined.
   */
  getBudget(budgetId: string): BudgetAccount | undefined {
    const budget = this.budgets.get(budgetId)
    return budget === undefined ? undefined : this.toSnapshot(budget)
  }

  /**
   * Remaining unspent and unreserved tokens in a budget.
   * @param budgetId - budget identifier.
   * @returns `limit - used - reserved`.
   */
  remainingOf(budgetId: string): number {
    const budget = this.budgets.get(budgetId)
    if (budget === undefined) return 0
    return budget.limit - budget.used - budget.reserved
  }

  /**
   * Current aggregate status including daily usage and open budgets.
   * @param nowMs - clock override for daily rollover.
   * @returns serializable status summary.
   */
  status(nowMs: number = Date.now()): {
    day: string
    dailyLimit: number
    dailyUsed: number
    dailyReserved: number
    dailyRemaining: number
    budgets: BudgetAccount[]
  } {
    this.rolloverIfNeeded(nowMs)
    return {
      day: this.dayKey,
      dailyLimit: this.dailyLimitValue,
      dailyUsed: this.dailyUsedValue,
      dailyReserved: this.dailyReservedValue,
      dailyRemaining: Math.max(0, this.dailyLimitValue - this.dailyUsedValue - this.dailyReservedValue),
      budgets: [...this.budgets.values()].map(b => this.toSnapshot(b)),
    }
  }

  private toSnapshot(budget: MutableBudget): BudgetAccount {
    return { ...budget }
  }
}
