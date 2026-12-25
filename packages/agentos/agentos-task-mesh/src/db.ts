import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRecord } from '@deepseek-ai/dsh-agentos-core'

/**
  * Thin synchronous SQLite helper using `node:sqlite` with WAL mode and transactional execution. Throws only on SQL execution errors
  * (rethrowing inside transactions after ROLLBACK).
 */
export class SqliteStore {
  /**
   * SqliteStore.db contract.
   */
  readonly db: DatabaseSync
  private txDepth = 0

  /**
   * Open a SQLite database (file path or `:memory:`) and enable WAL journaling.
   * @param path - database file path or `:memory:`.
   */
  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true })
    }
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
  }

  /**
   * Read the active journal mode (test evidence for WAL).
   * @returns journal mode string, e.g. `wal` or `memory`.
   */
  journalMode(): string {
    const row: unknown = this.db.prepare('PRAGMA journal_mode').get()
    if (isRecord(row)) {
      const value = row['journal_mode']
      if (typeof value === 'string') return value.toLowerCase()
    }
    return 'unknown'
  }

  /**
   * Execute SQL statements that do not return rows.
   * @param sql - SQL script or statement.
   */
  exec(sql: string): void {
    this.db.exec(sql)
  }

  /**
   * Run a function inside a BEGIN IMMEDIATE transaction (supports nesting via savepoint-free depth guard).
   * @param fn - transactional work.
   * @returns return value of `fn`.
   */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1
      try {
        return fn()
      } finally {
        this.txDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      this.txDepth = 0
      return result
    } catch (error) {
      this.txDepth = 0
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Close the underlying database handle.
   */
  close(): void {
    this.db.close()
  }
}
