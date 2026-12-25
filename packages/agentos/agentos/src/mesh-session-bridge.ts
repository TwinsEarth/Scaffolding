/**
 * Bridge from DSH Session Log events into the Personal Agent Mesh event log.
 * Observer callbacks are post-commit and must never throw into the DSH append path.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isRecord, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'

const SESSION_STREAM_PREFIX = 'session:'

/**
 * Options for constructing a {@link MeshSessionBridge}.
 */
export interface MeshSessionBridgeOptions {
  /** Cordis context carrying session lifecycle events and the live session store. */
  readonly ctx: Context
  /** Personal Agent Mesh control plane whose leader-fenced log receives session events. */
  readonly mesh: PersonalAgentMesh
  /** Shared audit ledger for bridge lifecycle and failure diagnostics. */
  readonly audit: AuditLedger
  /** Optional local node id recorded in diagnostics (leader identity still comes from the mesh lease). */
  readonly nodeId?: string
  /** Clock used for bridge audit timestamps. */
  readonly now?: () => number
}

/**
 * Read-only diagnostic snapshot of the session bridge.
 */
export interface MeshSessionBridgeSnapshot {
  /** Whether the bridge observers are currently installed. */
  readonly started: boolean
  /** Number of live sessions tracked in memory. */
  readonly sessionCount: number
  /** Highest DSH event sequence synced per session id. */
  readonly lastSyncedSeq: Readonly<Record<string, number>>
  /** Number of `session:` mesh streams scanned during start-up recovery. */
  readonly recoveredStreams: number
  /** Number of sessions whose last synced sequence was recovered from the log. */
  readonly recoveredSessions: number
  /** Optional configured node id, for diagnostics only. */
  readonly nodeId: string | null
}

interface SessionBridgeState {
  lastSyncedSeq: number
  forkAttempted: boolean
  hasUnsynced: boolean
  disposed: boolean
  queue: Promise<void>
}

function isDisposed(state: SessionBridgeState): boolean {
  return state.disposed
}

function sessionStreamId(sessionId: string): string {
  return `${SESSION_STREAM_PREFIX}${sessionId}`
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return 'UNKNOWN'
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return 'unknown error'
}

function toJsonSafeSnapshot(value: unknown): Record<string, unknown> | undefined {
  try {
    const serialized = JSON.stringify(value)
    const parsed: unknown = JSON.parse(serialized)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    // Cyclic, BigInt, or otherwise non-JSON event data is reported as a sync failure by the caller.
    return undefined
  }
}

/**
 * Mirrors DSH Session Log events into leader-fenced mesh streams named `session:<sessionId>`.
 * Dedupe is by `(sessionId, payload.seq)` rather than mesh event id or mesh sequence, so
 * restart recovery and fork prefix copies never produce duplicate application events.
 */
export class MeshSessionBridge {
  private readonly ctx: Context
  private readonly mesh: PersonalAgentMesh
  private readonly audit: AuditLedger
  private readonly now: () => number
  private readonly options: MeshSessionBridgeOptions
  private readonly states = new Map<string, SessionBridgeState>()
  private readonly recovered = new Map<string, number>()
  private listenerDisposers: Array<() => void> = []
  private recoveredStreams = 0
  private started = false

  /**
   * @param options - bridge context, mesh control plane, audit ledger, and optional diagnostics hooks.
   */
  constructor(options: MeshSessionBridgeOptions) {
    this.options = options
    this.ctx = options.ctx
    this.mesh = options.mesh
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Install session lifecycle observers and catch up currently live sessions.
   * Idempotent: repeated calls do not register duplicate listeners.
   * @returns a disposer that stops the bridge and removes its listeners.
   */
  start(): () => void {
    if (this.started) return () => { this.stop() }
    this.started = true
    this.recoverFromLog()

    const offCreated = this.ctx.on('session/created', (session) => {
      this.handleCreated(session)
    })
    const offEvent = this.ctx.on('session/event', (session, event) => {
      this.handleEvent(session, event)
    })
    const offDisposed = this.ctx.on('session/disposed', (session) => {
      this.handleDisposed(session)
    })
    this.listenerDisposers.push(offCreated, offEvent, offDisposed)
    this.audit.append('mesh.session.bridge_started', {
      recoveredStreams: this.recoveredStreams,
      recoveredSessions: this.recovered.size,
    }, 'host', this.now())

    try {
      for (const session of this.ctx.sessions.list()) {
        this.handleCreated(session)
      }
    } catch (error) {
      this.audit.append('mesh.session.sync_failed', {
        reason: 'session-store-unavailable',
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      }, 'host', this.now())
    }

    return () => { this.stop() }
  }

  /**
   * Stop observers and drop in-memory session tracking. Safe to call more than once.
   */
  stop(): void {
    if (!this.started && this.listenerDisposers.length === 0) return
    this.started = false
    for (const off of this.listenerDisposers.splice(0)) {
      try {
        off()
      } catch (error) {
        this.audit.append('mesh.session.sync_failed', {
          reason: 'listener-dispose-failed',
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host', this.now())
      }
    }
    for (const state of this.states.values()) {
      state.disposed = true
    }
    this.states.clear()
  }

  /**
   * Read the session log and append every missing own event to its mesh stream.
   * Never rejects; failures are audited and left for a later retry.
   * @param session - one live or recently disposed session; omitted means every live session.
   * @returns promise resolving after the requested catch-up pass completes.
   */
  async catchUp(session?: Session): Promise<void> {
    if (session !== undefined) {
      const state = this.ensureState(session)
      await this.enqueueCatchUp(session, state)
      return
    }
    let sessions: Session[]
    try {
      sessions = this.ctx.sessions.list()
    } catch (error) {
      this.audit.append('mesh.session.sync_failed', {
        reason: 'session-store-unavailable',
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      }, 'host', this.now())
      return
    }
    await Promise.all(sessions.map(async (live) => {
      const state = this.ensureState(live)
      await this.enqueueCatchUp(live, state)
    }))
  }

  /**
   * Return a diagnostic snapshot that never includes session payloads.
   * @returns current bridge state and per-session synced sequence watermarks.
   */
  snapshot(): MeshSessionBridgeSnapshot {
    const lastSyncedSeq: Record<string, number> = {}
    for (const [sessionId, state] of this.states) {
      lastSyncedSeq[sessionId] = state.lastSyncedSeq
    }
    return {
      started: this.started,
      sessionCount: this.states.size,
      lastSyncedSeq,
      recoveredStreams: this.recoveredStreams,
      recoveredSessions: this.recovered.size,
      nodeId: this.options.nodeId ?? null,
    }
  }

  private ensureState(session: Session): SessionBridgeState {
    const sessionId = String(session.id)
    let state = this.states.get(sessionId)
    if (state === undefined) {
      state = {
        lastSyncedSeq: this.recovered.get(sessionId) ?? -1,
        forkAttempted: false,
        hasUnsynced: false,
        disposed: false,
        queue: Promise.resolve(),
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  private recoverFromLog(): void {
    this.recovered.clear()
    this.recoveredStreams = 0
    for (const summary of this.mesh.log.streamSummaries()) {
      if (!summary.streamId.startsWith(SESSION_STREAM_PREFIX)) continue
      this.recoveredStreams += 1
      const streamSessionId = summary.streamId.slice(SESSION_STREAM_PREFIX.length)
      for (const event of this.mesh.log.replay(summary.streamId)) {
        const payload = event.payload
        const payloadSessionId = payload['sessionId']
        const payloadSeq = payload['seq']
        if (payloadSessionId !== streamSessionId) continue
        if (typeof payloadSeq !== 'number' || !Number.isSafeInteger(payloadSeq)) continue
        const previous = this.recovered.get(streamSessionId) ?? -1
        if (payloadSeq > previous) this.recovered.set(streamSessionId, payloadSeq)
      }
    }
  }

  private handleCreated(session: Session): void {
    try {
      const state = this.ensureState(session)
      if (isDisposed(state)) return
      if (Number(session.inheritedEventCount) > 0) {
        const linked = this.ensureForkLink(session, state)
        if (!linked) {
          state.hasUnsynced = true
          return
        }
      }
      void this.enqueueCatchUp(session, state)
    } catch (error) {
      this.recordFailure(String(session.id), undefined, error)
    }
  }

  private handleEvent(session: Session, event: SessionEvent): void {
    try {
      const state = this.ensureState(session)
      if (isDisposed(state)) return
      const inherited = Number(session.inheritedEventCount)
      if (Number(event.seq) < inherited) return
      if (Number(event.seq) <= state.lastSyncedSeq) return
      if (state.hasUnsynced) {
        void this.enqueueCatchUp(session, state)
        return
      }
      if (inherited > 0) {
        const linked = this.ensureForkLink(session, state)
        if (!linked) return
      }
      this.syncEvent(session, state, event)
    } catch (error) {
      this.recordFailure(String(session.id), Number(event.seq), error)
    }
  }

  private handleDisposed(session: Session): void {
    const sessionId = String(session.id)
    const state = this.states.get(sessionId)
    if (state === undefined) return
    void this.enqueueCatchUp(session, state).finally(() => {
      state.disposed = true
      this.states.delete(sessionId)
    })
  }

  private enqueueCatchUp(session: Session, state: SessionBridgeState): Promise<void> {
    const run = state.queue.then(async () => {
      await this.syncFromLog(session, state)
    })
    state.queue = run.catch(() => undefined)
    return run
  }

  private async syncFromLog(session: Session, state: SessionBridgeState): Promise<void> {
    if (isDisposed(state)) return
    let events: readonly SessionEvent[]
    try {
      events = await session.readEvents()
    } catch (error) {
      state.hasUnsynced = true
      this.recordFailure(String(session.id), undefined, error)
      return
    }
    if (isDisposed(state)) return
    const inherited = Number(session.inheritedEventCount)
    if (inherited > 0) {
      const linked = this.ensureForkLink(session, state)
      if (!linked) {
        state.hasUnsynced = true
        return
      }
    }
    let lastOwnSeq = -1
    for (const event of events) {
      const seq = Number(event.seq)
      if (seq < inherited) continue
      lastOwnSeq = seq
      if (isDisposed(state)) return
      if (seq <= state.lastSyncedSeq) continue
      this.syncEvent(session, state, event)
    }
    state.hasUnsynced = lastOwnSeq >= 0 && state.lastSyncedSeq < lastOwnSeq
  }

  private ensureForkLink(session: Session, state: SessionBridgeState): boolean {
    if (state.forkAttempted) return true
    const inherited = Number(session.inheritedEventCount)
    if (inherited <= 0) {
      state.forkAttempted = true
      return true
    }
    const sessionId = String(session.id)
    const childStream = sessionStreamId(sessionId)
    if (this.mesh.log.getCursor(childStream) !== null) {
      state.forkAttempted = true
      return true
    }
    const parentId = session.header.parentSession
    if (parentId === undefined) {
      state.forkAttempted = true
      this.audit.append('mesh.session.fork_unlinked', {
        sessionId,
        inheritedEventCount: inherited,
        reason: 'missing-parent-session',
      }, 'host', this.now())
      return true
    }
    const parentSessionId = String(parentId)
    const parentStream = sessionStreamId(parentSessionId)
    const parentEvents = this.mesh.log.replay(parentStream)
    if (parentEvents.length < inherited) {
      state.forkAttempted = true
      this.audit.append('mesh.session.fork_unlinked', {
        sessionId,
        parentSessionId,
        parentStream,
        inheritedEventCount: inherited,
        parentEventCount: parentEvents.length,
        reason: 'parent-stream-missing-or-short',
      }, 'host', this.now())
      return true
    }
    const leader = this.mesh.leader()
    if (leader === null) {
      this.recordFailure(sessionId, undefined, {
        code: 'AGENTOS_MESH_STATE_INVALID',
        message: 'fork link deferred because the mesh has no active leader',
      })
      return false
    }
    try {
      this.mesh.log.forkStream(parentStream, inherited, childStream, leader.nodeId, leader.epoch)
      state.forkAttempted = true
      this.audit.append('mesh.session.fork_linked', {
        sessionId,
        parentSessionId,
        parentStream,
        inheritedEventCount: inherited,
      }, 'host', this.now())
      return true
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'AGENTOS_MESH_LEADER_EPOCH_STALE') {
        this.recordFailure(sessionId, undefined, error)
        return false
      }
      state.forkAttempted = true
      this.audit.append('mesh.session.fork_unlinked', {
        sessionId,
        parentSessionId,
        parentStream,
        inheritedEventCount: inherited,
        reason: code,
        message: errorMessageOf(error),
      }, 'host', this.now())
      return true
    }
  }

  private syncEvent(session: Session, state: SessionBridgeState, event: SessionEvent): void {
    const sessionId = String(session.id)
    const seq = Number(event.seq)
    const snapshot = toJsonSafeSnapshot(event)
    if (snapshot === undefined) {
      state.hasUnsynced = true
      this.audit.append('mesh.session.sync_failed', {
        sessionId,
        seq,
        type: event.type,
        code: 'AGENTOS_MESH_LOG_INVALID',
        reason: 'event-not-json-safe',
      }, 'host', this.now())
      return
    }
    const streamId = sessionStreamId(sessionId)
    const payload: Record<string, unknown> = { sessionId, seq, event: snapshot }
    const time = event.time
    const input = Number.isFinite(time)
      ? { streamId, type: event.type, payload, occurredAt: new Date(time).toISOString() }
      : { streamId, type: event.type, payload }
    try {
      this.mesh.appendAsLeader(input)
      state.lastSyncedSeq = seq
      state.hasUnsynced = false
    } catch (error) {
      state.hasUnsynced = true
      this.recordFailure(sessionId, seq, error)
    }
  }

  private recordFailure(sessionId: string, seq: number | undefined, error: unknown): void {
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : errorCodeOf(error)
    this.audit.append('mesh.session.sync_failed', {
      sessionId,
      ...(seq === undefined ? {} : { seq }),
      code,
      message: errorMessageOf(error),
    }, 'host', this.now())
  }
}
