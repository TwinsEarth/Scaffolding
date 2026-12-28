import { SqliteStore } from '@deepseek-ai/dsh-agentos-task-mesh'
import { isRecord, toIso } from '@deepseek-ai/dsh-agentos-core'
import type {
  AdoptionRecord,
  MissionRecord,
  MissionRetrospective,
  MissionState,
  MissionStepAudit,
  UniverseStatus,
  UniverseTokenBudget,
} from './types.ts'

const VALID_STATUSES: readonly UniverseStatus[] = [
  'unadopted', 'pending_adopt', 'active', 'paused', 'leaving', 'resuming', 'resume_failed',
]

function str(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  return typeof value === 'string' ? value : ''
}

function strOpt(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

function num(row: Record<string, unknown>, key: string): number {
  const value = row[key]
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function statusOf(raw: string): UniverseStatus {
  return VALID_STATUSES.find(s => s === raw) ?? 'unadopted'
}

function parseBudget(raw: string | undefined): UniverseTokenBudget | null {
  if (raw === undefined || raw === '') return null
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) return null
  const daily = parsed['dailyLimit']
  const task = parsed['taskLimit']
  if (typeof daily !== 'number' || typeof task !== 'number') return null
  return { dailyLimit: daily, taskLimit: task }
}

function rowToAdoption(row: Record<string, unknown>): AdoptionRecord {
  return {
    sessionId: str(row, 'session_id'),
    adoptionId: str(row, 'adoption_id'),
    role: str(row, 'role') === 'main' ? 'main' : 'child',
    status: statusOf(str(row, 'status')),
    mainSessionId: strOpt(row, 'main_session_id'),
    parentSessionId: strOpt(row, 'parent_session_id'),
    policyVersion: str(row, 'policy_version'),
    tokenBudget: parseBudget(strOpt(row, 'token_budget_json')),
    missionId: strOpt(row, 'mission_id'),
    revision: num(row, 'revision'),
    resumeError: strOpt(row, 'resume_error'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  }
}

function rowToMission(row: Record<string, unknown>): MissionRecord {
  const stepsRaw: unknown = JSON.parse(str(row, 'steps_json') || '[]')
  const retroRaw: unknown = strOpt(row, 'retrospective_json') !== undefined && str(row, 'retrospective_json') !== ''
    ? JSON.parse(str(row, 'retrospective_json'))
    : null
  return {
    missionId: str(row, 'mission_id'),
    sessionId: str(row, 'session_id'),
    state: str(row, 'state') as MissionState,
    title: str(row, 'title'),
    goal: str(row, 'goal'),
    tokenPlan: JSON.parse(str(row, 'token_plan_json')) as MissionRecord['tokenPlan'],
    steps: Array.isArray(stepsRaw) ? stepsRaw as MissionStepAudit[] : [],
    retrospective: retroRaw as MissionRetrospective | null,
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  }
}

/**
  * Durable SQLite registry for Universe adoptions, the main-Agent session identity (third marker), emergency-stop latch, and Mission
  * state history.
 */
export class AdoptionRegistry {
  private readonly store: SqliteStore
  private readonly now: () => number

  /**
   * Open or create the registry database.
   * @param options - sqlite path (`:memory:` supported) and optional clock.
   */
  constructor(options: { path: string; now?: () => number }) {
    this.store = new SqliteStore(options.path)
    this.now = options.now ?? (() => Date.now())
    this.store.exec(`
      CREATE TABLE IF NOT EXISTS agentos_adoptions (
        session_id TEXT PRIMARY KEY,
        adoption_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        main_session_id TEXT,
        parent_session_id TEXT,
        policy_version TEXT NOT NULL,
        token_budget_json TEXT,
        mission_id TEXT,
        revision INTEGER NOT NULL,
        resume_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agentos_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agentos_missions (
        mission_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        token_plan_json TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        retrospective_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agentos_missions_session ON agentos_missions(session_id);
    `)
  }

  /**
   * Read an adoption record by session id.
   * @param sessionId - session identifier.
   * @returns record or undefined when never adopted.
   */
  getAdoption(sessionId: string): AdoptionRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM agentos_adoptions WHERE session_id = ?').get(sessionId)
    if (!isRecord(row)) return undefined
    return rowToAdoption(row)
  }

  /**
   * List adoption records with a specific persisted status.
   * @param status - optional status filter (omit to list all).
   * @returns matching records.
   */
  listAdoptions(status?: UniverseStatus): AdoptionRecord[] {
    const rows = status === undefined
      ? this.store.db.prepare('SELECT * FROM agentos_adoptions ORDER BY updated_at DESC').all()
      : this.store.db.prepare('SELECT * FROM agentos_adoptions WHERE status = ? ORDER BY updated_at DESC').all(status)
    return rows.filter(isRecord).map(rowToAdoption)
  }

  /**
   * Insert or update an adoption record atomically.
   * @param record - complete adoption record.
   * @returns void.
   */
  putAdoption(record: AdoptionRecord): void {
    this.store.db.prepare(`
      INSERT INTO agentos_adoptions (
        session_id, adoption_id, role, status, main_session_id, parent_session_id,
        policy_version, token_budget_json, mission_id, revision, resume_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        adoption_id = excluded.adoption_id,
        role = excluded.role,
        status = excluded.status,
        main_session_id = excluded.main_session_id,
        parent_session_id = excluded.parent_session_id,
        policy_version = excluded.policy_version,
        token_budget_json = excluded.token_budget_json,
        mission_id = excluded.mission_id,
        revision = excluded.revision,
        resume_error = excluded.resume_error,
        updated_at = excluded.updated_at
    `).run(
      record.sessionId,
      record.adoptionId,
      record.role,
      record.status,
      record.mainSessionId ?? null,
      record.parentSessionId ?? null,
      record.policyVersion,
      record.tokenBudget === null ? null : JSON.stringify(record.tokenBudget),
      record.missionId ?? null,
      record.revision,
      record.resumeError ?? null,
      record.createdAt,
      toIso(this.now()),
    )
  }

  /**
   * Persist the hidden main Agent session id (third identity marker).
   * @param sessionId - main Agent session id.
   * @returns void.
   */
  setMainSessionId(sessionId: string): void {
    this.store.db.prepare('INSERT INTO agentos_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('mainSessionId', sessionId)
  }

  /**
   * Clear the persisted main Agent session id (called when the bound main session leaves the Universe).
   * @returns void.
   */
  clearMainSessionId(): void {
    this.store.db.prepare('DELETE FROM agentos_kv WHERE key = ?').run('mainSessionId')
  }

  /**
   * Read the persisted main Agent session id.
   * @returns main session id or undefined.
   */
  getMainSessionId(): string | undefined {
    const row = this.store.db.prepare('SELECT value FROM agentos_kv WHERE key = ?').get('mainSessionId')
    if (!isRecord(row)) return undefined
    return strOpt(row, 'value')
  }

  /**
   * Set or clear the emergency-stop latch (only explicit user commands call this).
   * @param active - true to engage emergency stop.
   * @returns void.
   */
  setEmergencyStop(active: boolean): void {
    this.store.db.prepare('INSERT INTO agentos_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('emergencyStop', active ? '1' : '0')
  }

  /**
   * Read emergency-stop latch.
   * @returns true when emergency stop is active.
   */
  isEmergencyStop(): boolean {
    const row = this.store.db.prepare('SELECT value FROM agentos_kv WHERE key = ?').get('emergencyStop')
    return isRecord(row) && str(row, 'value') === '1'
  }

  /**
   * Insert or update a Mission record.
   * @param mission - complete mission record.
   * @returns void.
   */
  putMission(mission: MissionRecord): void {
    this.store.db.prepare(`
      INSERT INTO agentos_missions (
        mission_id, session_id, state, title, goal, token_plan_json, steps_json, retrospective_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mission_id) DO UPDATE SET
        state = excluded.state,
        token_plan_json = excluded.token_plan_json,
        steps_json = excluded.steps_json,
        retrospective_json = excluded.retrospective_json,
        updated_at = excluded.updated_at
    `).run(
      mission.missionId,
      mission.sessionId,
      mission.state,
      mission.title,
      mission.goal,
      JSON.stringify(mission.tokenPlan),
      JSON.stringify(mission.steps),
      mission.retrospective === null ? null : JSON.stringify(mission.retrospective),
      mission.createdAt,
      toIso(this.now()),
    )
  }

  /**
   * Load a Mission record by id.
   * @param missionId - mission identifier.
   * @returns mission record or undefined.
   */
  getMission(missionId: string): MissionRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM agentos_missions WHERE mission_id = ?').get(missionId)
    if (!isRecord(row)) return undefined
    return rowToMission(row)
  }

  /**
   * List Missions, optionally filtered by owning session id.
   * @param sessionId - optional owning session filter.
   * @returns mission records.
   */
  listMissions(sessionId?: string): MissionRecord[] {
    const rows = sessionId === undefined
      ? this.store.db.prepare('SELECT * FROM agentos_missions ORDER BY created_at DESC').all()
      : this.store.db.prepare('SELECT * FROM agentos_missions WHERE session_id = ? ORDER BY created_at DESC').all(sessionId)
    return rows.filter(isRecord).map(rowToMission)
  }

  /**
   * Close the underlying SQLite database.
   */
  close(): void {
    this.store.close()
  }
}
