/**
 * Artifact reference attached to task inputs or outputs.
 */
export interface ArtifactRef {
  readonly ref: string
  readonly digest?: string | undefined
  readonly kind?: string | undefined
}

/**
 * Task network scope.
 */
export type TaskScope = 'local' | 'fleet' | 'network'

/**
 * Exact TaskEnvelope lifecycle states from design section 10.1.
 */
export type TaskState =
  | 'draft'
  | 'proposed'
  | 'open'
  | 'leased'
  | 'in_progress'
  | 'submitted'
  | 'verifying'
  | 'accepted'
  | 'settled'
  | 'archived'
  | 'rejected'
  | 'disputed'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'unknown'

/**
 * Lease granting exclusive submission right with a monotonic fencing token.
 */
export interface TaskLease {
  readonly owner: string
  readonly fencingToken: number
  readonly expiresAt: string
}

/**
 * Submission result attached to a task.
 */
export interface TaskResult {
  readonly artifacts: ArtifactRef[]
  readonly evidence: string[]
  readonly digest: string
}

/**
 * Credit reward attached to a task budget (credits only, never fiat).
 */
export interface CreditReward {
  readonly unit: 'credit'
  readonly amount: number
}

/**
 * Canonical TaskEnvelope contract (design section 10.1).
 */
export interface TaskEnvelope {
  readonly taskId: string
  readonly rootTaskId: string
  readonly parentTaskId?: string | undefined
  readonly scope: TaskScope
  readonly title: string
  readonly goal: string
  readonly constraints: string[]
  readonly acceptanceCriteria: string[]
  readonly inputRefs: ArtifactRef[]
  readonly requiredCapabilities: string[]
  readonly budget: {
    readonly tokens: number
    readonly wallClockMs: number
    readonly maxAttempts: number
    readonly reward?: CreditReward | undefined
  }
  readonly deadline?: string | undefined
  readonly riskClass: 'low' | 'medium' | 'high'
  readonly createdBy: string
  readonly visibility: 'private' | 'fleet' | 'network'
  state: TaskState
  lease?: TaskLease | undefined
  result?: TaskResult | undefined
  readonly createdAt: string
  updatedAt: string
}

/**
 * Credit account (non-fiat internal credits/quota).
 */
export interface CreditAccount {
  readonly accountId: string
  readonly balance: number
  readonly locked: number
  readonly currency: 'credit'
}

/**
 * One escrow credit lock for a task bounty.
 */
export interface CreditLock {
  readonly lockId: string
  readonly taskId: string
  readonly payer: string
  readonly amount: number
  readonly state: 'locked' | 'frozen' | 'settled' | 'released'
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Verifiable settlement receipt shared with both parties.
 */
export interface CreditReceipt {
  readonly receiptId: string
  readonly lockId: string
  readonly taskId: string
  readonly payer: string
  readonly payee: string
  readonly amount: number
  readonly unit: 'credit'
  readonly settledAt: string
  readonly digest: string
}

/**
 * One immutable credit ledger entry.
 */
export interface CreditLedgerEntry {
  readonly entryId: string
  readonly kind: 'grant' | 'lock' | 'settle' | 'unlock' | 'freeze' | 'unfreeze'
  readonly fromAccount: string
  readonly toAccount: string
  readonly amount: number
  readonly taskId: string
  readonly operationId: string
  readonly createdAt: string
}

/**
 * Dispute record with fixed jury and freeze semantics.
 */
export interface DisputeRecord {
  readonly taskId: string
  readonly raisedBy: string
  readonly reason: string
  readonly payer: string
  readonly payee: string
  readonly amount: number
  readonly panelSize: number
  readonly publisherVerdict: 'payee' | 'payer' | undefined
  readonly votes: { jurorId: string; vote: 'payee' | 'payer'; weight: 1 }[]
  readonly arbiters: string[]
  readonly arbitratorVerdict?: 'payee' | 'payer' | undefined
  readonly state: 'open' | 'resolved-payee' | 'resolved-payer' | 'frozen'
  readonly resolutionReason: string | undefined
  readonly deadlineMs: number
  readonly createdAt: string
}

/**
 * Notification emitted when a dispute cannot be decided and credits are frozen.
 */
export interface FrozenNotification {
  readonly taskId: string
  readonly recipient: string
  readonly role: 'payer' | 'payee'
  readonly frozenAmount: number
  readonly reason: string
  readonly createdAt: string
}
