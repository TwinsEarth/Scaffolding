import { AgentOsError, canonicalJson, isRecord, randomId, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import type { CreditAccount, CreditLedgerEntry, CreditLock, CreditReceipt } from './types.ts'
import type { SqliteStore } from './db.ts'

function isSafePositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
  * Internal credits/quota ledger backed by SQLite transactions. Never supports fiat payment, cash-out, or currency conversion
  * (Decision 3). Escrow locks move funds from payer balance into `locked`, and only deterministic task verification + `settle`
  * transfer them to the payee.
 */
export class CreditLedger {
  private readonly store: SqliteStore
  private readonly now: () => number

  /**
   * Construct a CreditLedger over an existing `SqliteStore` (shares its transaction boundary).
   * @param store - SQLite store instance.
   * @param now - clock override for deterministic tests.
   */
  constructor(store: SqliteStore, now?: () => number) {
    this.store = store
    this.now = now ?? (() => Date.now())
    this.store.exec(`
      CREATE TABLE IF NOT EXISTS credit_accounts (
        account_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL CHECK (balance >= 0),
        locked INTEGER NOT NULL CHECK (locked >= 0),
        currency TEXT NOT NULL DEFAULT 'credit'
      );
      CREATE TABLE IF NOT EXISTS credit_locks (
        lock_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        payer TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_credit_locks_task ON credit_locks(task_id);
      CREATE TABLE IF NOT EXISTS credit_ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT UNIQUE NOT NULL,
        kind TEXT NOT NULL,
        from_account TEXT NOT NULL,
        to_account TEXT NOT NULL,
        amount INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_receipts (
        lock_id TEXT PRIMARY KEY,
        receipt_json TEXT NOT NULL
      );
    `)
  }

  /**
   * Create an account with an initial non-fiat credit grant (default 0).
   * @param accountId - owner account identifier.
   * @param initialCredits - initial grant amount in credits (>= 0).
   * @returns created account.
   */
  createAccount(accountId: string, initialCredits = 0): CreditAccount {
    if (!Number.isSafeInteger(initialCredits) || initialCredits < 0) {
      throw new AgentOsError('AGENTOS_CREDITS_INVALID', '初始积分必须是非负整数')
    }
    return this.store.transaction(() => {
      this.store.db.prepare('INSERT OR IGNORE INTO credit_accounts (account_id, balance, locked, currency) VALUES (?, 0, 0, ?)').run(accountId, 'credit')
      if (initialCredits > 0) {
        const acc = this.getAccount(accountId)
        this.store.db.prepare('UPDATE credit_accounts SET balance = balance + ? WHERE account_id = ?').run(initialCredits, accountId)
        this.insertEntry('grant', accountId, accountId, initialCredits, 'bootstrap', `grant-${accountId}-${randomId('g').slice(0, 8)}`)
        return { ...acc, balance: acc.balance + initialCredits }
      }
      return this.getAccount(accountId)
    })
  }

  /**
   * Read an account (returns a zero-balance view when the account has no rows yet).
   * @param accountId - account identifier.
   * @returns account snapshot.
   */
  getAccount(accountId: string): CreditAccount {
    const row: unknown = this.store.db.prepare('SELECT account_id, balance, locked, currency FROM credit_accounts WHERE account_id = ?').get(accountId)
    if (!isRecord(row)) {
      return { accountId, balance: 0, locked: 0, currency: 'credit' }
    }
    return { accountId, balance: Number(row['balance'] ?? 0), locked: Number(row['locked'] ?? 0), currency: 'credit' }
  }

  /**
   * Lock escrow credits from payer's available balance for a task bounty. Fails without mutation when balance is insufficient.
   * @param taskId - task receiving the escrow lock.
   * @param payer - payer account id (normally task creator).
   * @param amount - positive integer credits to lock.
   * @param operationId - idempotency key for the lock.
   * @returns created or existing lock for this task/operation.
   */
  lockCredits(taskId: string, payer: string, amount: number, operationId: string): CreditLock {
    if (!isSafePositiveInt(amount)) {
      throw new AgentOsError('AGENTOS_CREDITS_INVALID', '悬赏积分必须为正整数')
    }
    const existingByOp = this.store.db.prepare('SELECT task_id FROM credit_locks WHERE lock_id = ?').get(operationId)
    if (existingByOp !== undefined) {
      return this.getLockByTask(taskId)
    }
    return this.store.transaction(() => {
      this.createAccountIfMissing(payer)
      const payerAcc = this.getAccount(payer)
      if (payerAcc.balance - payerAcc.locked < amount) {
        throw new AgentOsError('AGENTOS_CREDITS_INSUFFICIENT', `积分余额不足：可发布余额 ${String(payerAcc.balance - payerAcc.locked)}，需要锁定 ${String(amount)}`, {
          accountId: payer, required: amount, available: payerAcc.balance - payerAcc.locked,
        })
      }
      const nowIso = toIso(this.now())
      const lockId = operationId
      this.store.db.prepare('UPDATE credit_accounts SET locked = locked + ? WHERE account_id = ?').run(amount, payer)
      this.store.db.prepare('INSERT INTO credit_locks (lock_id, task_id, payer, amount, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(lockId, taskId, payer, amount, 'locked', nowIso, nowIso)
      this.insertEntry('lock', payer, payer, amount, taskId, operationId)
      return { lockId, taskId, payer, amount, state: 'locked', createdAt: nowIso, updatedAt: nowIso }
    })
  }

  /**
   * Read a task's credit lock, if present.
   * @param taskId - task id.
   * @returns lock record or undefined.
   */
  getLockByTask(taskId: string): CreditLock {
    const row: unknown = this.store.db.prepare('SELECT lock_id, task_id, payer, amount, state, created_at, updated_at FROM credit_locks WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(taskId)
    if (row === undefined || row === null || typeof row !== 'object') {
      throw new AgentOsError('AGENTOS_CREDITS_INVALID', `任务 ${taskId} 没有积分锁`, { taskId })
    }
    const r = row as { lock_id: string; task_id: string; payer: string; amount: number; state: CreditLock['state']; created_at: string; updated_at: string }
    return {
      lockId: r.lock_id,
      taskId: r.task_id,
      payer: r.payer,
      amount: r.amount,
      state: r.state,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  /**
   * Find a task's lock or return undefined when the task has no reward lock.
   * @param taskId - task id.
   * @returns lock or undefined.
   */
  findLockByTask(taskId: string): CreditLock | undefined {
    const row: unknown = this.store.db.prepare('SELECT lock_id FROM credit_locks WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(taskId)
    if (row === undefined || row === null || typeof row !== 'object') return undefined
    return this.getLockByTask(taskId)
  }

  /**
    * Settle a locked/frozen escrow to the payee after verification. Idempotent: settling an already-settled lock returns the existing
    * verifiable receipt without paying twice.
   * @param lockId - escrow lock id.
   * @param payee - recipient account id (claimant).
   * @param operationId - operation id for ledger idempotency.
   * @returns signed/digested settlement receipt verifiable by both parties.
   */
  settleLock(lockId: string, payee: string, operationId: string): CreditReceipt {
    return this.store.transaction(() => {
      const existingReceipt = this.getReceiptForLock(lockId)
      if (existingReceipt !== undefined) return existingReceipt
      const lock = this.getLockByLockId(lockId)
      if (lock.state !== 'locked') {
        throw new AgentOsError('AGENTOS_CREDITS_FROZEN', `锁 ${lockId} 状态为 ${lock.state}，冻结或未解锁状态不可结算`)
      }
      this.createAccountIfMissing(payee)
      const nowIso = toIso(this.now())
      this.store.db.prepare('UPDATE credit_accounts SET balance = balance - ?, locked = locked - ? WHERE account_id = ?').run(lock.amount, lock.amount, lock.payer)
      this.store.db.prepare('UPDATE credit_accounts SET balance = balance + ? WHERE account_id = ?').run(lock.amount, payee)
      this.store.db.prepare('UPDATE credit_locks SET state = ?, updated_at = ? WHERE lock_id = ?').run('settled', nowIso, lockId)
      this.insertEntry('settle', lock.payer, payee, lock.amount, lock.taskId, operationId)
      const base = {
        receiptId: `rcpt_${randomId('r').slice(0, 16)}`,
        lockId,
        taskId: lock.taskId,
        payer: lock.payer,
        payee,
        amount: lock.amount,
        unit: 'credit' as const,
        settledAt: nowIso,
      }
      const receipt: CreditReceipt = { ...base, digest: sha256Hex(canonicalJson(base)) }
      this.store.db.prepare('INSERT INTO credit_receipts (lock_id, receipt_json) VALUES (?, ?)').run(lockId, JSON.stringify(receipt))
      return receipt
    })
  }

  /**
   * Release an escrow lock back to payer's available balance (rejected permanently, cancelled, or expired).
   * @param lockId - lock id.
   * @param reason - release reason for audit.
   * @param operationId - operation id.
   * @returns updated lock state (`released`, or unchanged if already settled).
   */
  unlockLock(lockId: string, reason: string, operationId: string): CreditLock {
    void reason
    return this.store.transaction(() => {
      const lock = this.getLockByLockId(lockId)
      if (lock.state === 'released') return lock
      if (lock.state === 'settled') return lock
      const nowIso = toIso(this.now())
      this.store.db.prepare('UPDATE credit_accounts SET locked = MAX(0, locked - ?) WHERE account_id = ?').run(lock.amount, lock.payer)
      this.store.db.prepare('UPDATE credit_locks SET state = ?, updated_at = ? WHERE lock_id = ?').run('released', nowIso, lockId)
      this.insertEntry('unlock', lock.payer, lock.payer, lock.amount, lock.taskId, operationId)
      return { ...lock, state: 'released', updatedAt: nowIso }
    })
  }

  /**
    * Freeze a lock's credits during dispute so neither party can withdraw or spend the contested amount until adjudication or freeze
    * timeout. In disputed state the funds remain locked to the payer until a `unfreeze`+`settle`/`unlock` or direct `settleLock` of
    * the frozen lock (explicit frozen settlement allowed).
   * @param lockId - lock id to freeze.
   * @param operationId - operation id.
   * @returns frozen lock.
   */
  freezeLock(lockId: string, operationId: string): CreditLock {
    return this.store.transaction(() => {
      const lock = this.getLockByLockId(lockId)
      if (lock.state !== 'locked' && lock.state !== 'frozen') return lock
      const nowIso = toIso(this.now())
      this.store.db.prepare('UPDATE credit_locks SET state = ?, updated_at = ? WHERE lock_id = ?').run('frozen', nowIso, lockId)
      this.insertEntry('freeze', lock.payer, lock.payer, lock.amount, lock.taskId, operationId)
      return { ...lock, state: 'frozen', updatedAt: nowIso }
    })
  }

  /**
   * Unfreeze a disputed lock back to normal `locked` escrow ONLY after a valid adjudication decision. Does not itself move funds.
   * @param lockId - frozen lock id.
   * @param operationId - operation id.
   * @returns updated lock (`locked`).
   */
  unfreezeLock(lockId: string, operationId: string): CreditLock {
    return this.store.transaction(() => {
      const lock = this.getLockByLockId(lockId)
      if (lock.state === 'locked') return lock
      if (lock.state !== 'frozen') {
        throw new AgentOsError('AGENTOS_CREDITS_FROZEN', `锁 ${lockId} 非冻结状态（${lock.state}）`)
      }
      const nowIso = toIso(this.now())
      this.store.db.prepare('UPDATE credit_locks SET state = ?, updated_at = ? WHERE lock_id = ?').run('locked', nowIso, lockId)
      this.insertEntry('unfreeze', lock.payer, lock.payer, lock.amount, lock.taskId, operationId)
      return { ...lock, state: 'locked', updatedAt: nowIso }
    })
  }

  /**
   * Verify a receipt's self-consistency digest and presence in the persisted receipt table.
   * @param receipt - candidate receipt.
   * @returns true iff digest and database record both match.
   */
  verifyReceipt(receipt: CreditReceipt): boolean {
    const base = {
      receiptId: receipt.receiptId,
      lockId: receipt.lockId,
      taskId: receipt.taskId,
      payer: receipt.payer,
      payee: receipt.payee,
      amount: receipt.amount,
      unit: receipt.unit,
      settledAt: receipt.settledAt,
    }
    if (sha256Hex(canonicalJson(base)) !== receipt.digest) return false
    const row: unknown = this.store.db.prepare('SELECT receipt_json FROM credit_receipts WHERE lock_id = ?').get(receipt.lockId)
    if (row === undefined || row === null || typeof row !== 'object') return false
    const json = (row as { receipt_json: string }).receipt_json
    return json === JSON.stringify(receipt)
  }

  /**
   * Retrieve the settlement receipt of a lock if it was settled.
   * @param lockId - lock id.
   * @returns receipt or undefined.
   */
  getReceiptForLock(lockId: string): CreditReceipt | undefined {
    const row: unknown = this.store.db.prepare('SELECT receipt_json FROM credit_receipts WHERE lock_id = ?').get(lockId)
    if (row === undefined || row === null || typeof row !== 'object') return undefined
    return JSON.parse((row as { receipt_json: string }).receipt_json) as CreditReceipt
  }

  /**
   * List append-only credit ledger entries for audit (optionally for one account).
   * @param accountId - optional account filter.
   * @returns ledger entries in insertion order.
   */
  listEntries(accountId?: string): CreditLedgerEntry[] {
    const rows: unknown = accountId === undefined
      ? this.store.db.prepare('SELECT entry_id, kind, from_account, to_account, amount, task_id, operation_id, created_at FROM credit_ledger ORDER BY seq ASC').all()
      : this.store.db.prepare('SELECT entry_id, kind, from_account, to_account, amount, task_id, operation_id, created_at FROM credit_ledger WHERE from_account = ? OR to_account = ? ORDER BY seq ASC').all(accountId, accountId)
    if (!Array.isArray(rows)) return []
    return rows.map((item) => {
      const r = item as Record<string, string | number>
      return {
        entryId: String(r['entry_id']),
        kind: r['kind'] as CreditLedgerEntry['kind'],
        fromAccount: String(r['from_account']),
        toAccount: String(r['to_account']),
        amount: Number(r['amount']),
        taskId: String(r['task_id']),
        operationId: String(r['operation_id']),
        createdAt: String(r['created_at']),
      }
    })
  }

  /**
   * Decision 3 guard: fiat redemption/cash-out is never implemented and always fails closed.
   * @returns the credit ledger.assert no fiat conversion result.
   * @throws `AgentOsError` with code `AGENTOS_FIAT_PAYMENT_FORBIDDEN`.
   */
  assertNoFiatConversion(): never {
    throw new AgentOsError('AGENTOS_FIAT_PAYMENT_FORBIDDEN', 'credits/quota 仅为内部积分，禁止兑换法币或提现（Decision 3）')
  }

  private getLockByLockId(lockId: string): CreditLock {
    const row: unknown = this.store.db.prepare('SELECT lock_id, task_id, payer, amount, state, created_at, updated_at FROM credit_locks WHERE lock_id = ?').get(lockId)
    if (row === undefined || row === null || typeof row !== 'object') {
      throw new AgentOsError('AGENTOS_CREDITS_INVALID', `积分锁 ${lockId} 不存在`)
    }
    const r = row as { lock_id: string; task_id: string; payer: string; amount: number; state: CreditLock['state']; created_at: string; updated_at: string }
    return {
      lockId: r.lock_id,
      taskId: r.task_id,
      payer: r.payer,
      amount: r.amount,
      state: r.state,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  private createAccountIfMissing(accountId: string): void {
    this.store.db.prepare('INSERT OR IGNORE INTO credit_accounts (account_id, balance, locked, currency) VALUES (?, 0, 0, ?)').run(accountId, 'credit')
  }

  private insertEntry(kind: CreditLedgerEntry['kind'], fromAccount: string, toAccount: string, amount: number, taskId: string, operationId: string): void {
    this.store.db.prepare('INSERT INTO credit_ledger (entry_id, kind, from_account, to_account, amount, task_id, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`cle_${randomId('e').slice(0, 16)}`, kind, fromAccount, toAccount, amount, taskId, operationId, toIso(this.now()))
  }
}
