import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  AgentOsError,
  DEFAULT_FEATURE_FLAGS,
  MAIN_SESSION_MARKER,
  isRecord,
  normalizeLoopLimits,
  randomId,
  sha256Hex,
  stageEnabled,
  toIso,
} from '@deepseek-ai/dsh-agentos-core'
import type { AuditLedger, FeatureFlags, LoopLimits } from '@deepseek-ai/dsh-agentos-core'
import type { TokenIntelligence } from '@deepseek-ai/dsh-agentos-token'
import { normalizeAction } from '@deepseek-ai/dsh-agentos-policy'
import type { PolicyActionRequest, UniversePolicyGate } from '@deepseek-ai/dsh-agentos-policy'
import type { SandboxHandle, SandboxManager, SandboxProvisionInput } from '@deepseek-ai/dsh-agentos-sandbox'
import type { TaskMesh } from '@deepseek-ai/dsh-agentos-task-mesh'
import type { AgentNet } from '@deepseek-ai/dsh-agentos-network'
import { AdoptionRegistry } from './registry.ts'
import { MissionService, type RecordMissionStepInput } from './mission.ts'
import { W2mAdapter } from './w2m.ts'
import { jsonObject } from './json.ts'
import { toUniverseView } from './projection.ts'
import type {
  AdoptionRecord,
  MissionState,
  PreStepRoute,
  UniverseControllerOptions,
  UniverseHostBridge,
  UniverseState,
  UniverseStatus,
  UniverseView,
} from './types.ts'

interface PendingEnterEntry {
  readonly controller: AbortController
  cancelledByLeave: boolean
  timedOut: boolean
}

function sourceKindOf(message: unknown): string {
  if (!isRecord(message)) return 'user'
  const source = message['source']
  if (isRecord(source) && typeof source['kind'] === 'string') return source['kind']
  return 'user'
}

function extractTextBlocks(value: unknown): string {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return ''
  const content = value['content']
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') parts.push(block['text'])
  }
  return parts.join('\n')
}

/**
 * Narrow a feature flag value to strict boolean true.
 */
function flagOn(value: unknown): boolean {
  return value === true
}

/**
 * Universe domain controller implementing:
 *
 * - Adoption state machine (`unadopted -> pending_adopt -> active -> leaving -> unadopted`) with cancellable `agent.whenIdle()`
 *   gating and synchronous pre-permission `admit`;
 * - Restart `active -> resuming -> active`, with failures holding `resume_failed` (non-active blocking state) and never silently
 *   reverting preset to `workspace-write`;
 * - Hidden main Agent triple identity (`origin: 'side'` + `agentos/main` marker event + SQLite `mainSessionId`), fresh `adoptionId`
 *   per entry, fork `parentSessionId` lineage;
 * - Cross-session read ACL (Decision 6): main session itself, active Universe sessions, and user-explicitly-referenced sessions only;
 * - Pure pre-step input router for child adoption sessions;
 * - Authority immutability: main Agent cannot change own preset/policy/token limits, disable audit, or clear the emergency stop.
 */
export class UniverseController {
  /**
   * UniverseController.registry contract.
   */
  readonly registry: AdoptionRegistry
  /**
   * UniverseController.mission contract.
   */
  readonly mission: MissionService
  /**
   * UniverseController.w2m contract.
   */
  readonly w2m: W2mAdapter
  /**
   * UniverseController.audit contract.
   */
  readonly audit: AuditLedger
  /**
   * UniverseController.tokens contract.
   */
  readonly tokens: TokenIntelligence
  /**
   * UniverseController.policy contract.
   */
  readonly policy: UniversePolicyGate
  /**
   * UniverseController.sandbox contract.
   */
  readonly sandbox: SandboxManager
  /**
   * UniverseController.mesh contract.
   */
  readonly mesh: TaskMesh
  /**
   * UniverseController.network contract.
   */
  readonly network: AgentNet
  /**
   * UniverseController.limits contract.
   */
  readonly limits: LoopLimits
  /**
   * UniverseController.flags contract.
   */
  readonly flags: FeatureFlags
  /**
   * UniverseController.cwd contract.
   */
  readonly cwd: string
  /**
   * UniverseController.dataDir contract.
   */
  readonly dataDir: string

  private readonly health: () => { ok: boolean; detail?: string }
  private readonly now: () => number
  private readonly host: UniverseHostBridge | undefined
  private readonly adoptionTimeoutMs: number
  private readonly activeIds = new Set<string>()
  private readonly pendingEnters = new Map<string, PendingEnterEntry>()
  private readonly revisions = new Map<string, number>()
  private readonly sandboxHandles = new Map<string, SandboxHandle>()
  private readonly sandboxExternalUntrusted = new Map<string, boolean>()
  private readonly promoteG2Tokens = new Map<string, ReturnType<typeof normalizeAction>>()
  private readonly checkRunners = new Map<string, (check: string) => boolean | Promise<boolean>>()

  /**
   * Construct the Universe domain controller.
   * @param options - service collaborators, host bridge, and optional flags/limits.
   */
  constructor(options: UniverseControllerOptions) {
    this.dataDir = options.dataDir
    this.cwd = options.cwd
    mkdirSync(this.dataDir, { recursive: true })
    this.audit = options.audit
    this.tokens = options.tokens
    this.policy = options.policy
    this.sandbox = options.sandbox
    this.mesh = options.mesh
    this.network = options.network
    this.flags = options.flags ?? DEFAULT_FEATURE_FLAGS
    this.health = options.health ?? (() => ({ ok: true }))
    this.now = options.now ?? (() => Date.now())
    this.host = options.host
    this.adoptionTimeoutMs = options.adoptionTimeoutMs ?? 15_000
    this.limits = normalizeLoopLimits(options.limits)
    this.registry = new AdoptionRegistry({ path: join(this.dataDir, 'universe-adoptions.sqlite'), now: this.now })
    this.mission = new MissionService({ registry: this.registry, tokens: this.tokens, audit: this.audit, now: this.now })
    this.w2m = new W2mAdapter({
      ...options.w2m,
      audit: this.audit,
      now: this.now,
      isSessionId: value => this.isKnownSessionId(value),
    })
  }

  private isKnownSessionId(value: string): boolean {
    if (this.registry.getMainSessionId() === value) return true
    return this.registry.getAdoption(value) !== undefined
  }

  /**
   * Whether a feature rollout stage is currently enabled (cumulative + master).
   * @param stage - stage value.
   * @returns the universe controller.is stage enabled result.
   */
  isStageEnabled(stage: 'G0' | 'G1' | 'G2' | 'G3'): boolean {
    return stageEnabled(this.flags, stage)
  }

  /**
   * Require a feature stage to be enabled, throwing `AGENTOS_FEATURE_DISABLED` otherwise.
   * @param stage - stage value.
   */
  requireStage(stage: 'G0' | 'G1' | 'G2' | 'G3'): void {
    if (!stageEnabled(this.flags, stage)) {
      throw new AgentOsError('AGENTOS_FEATURE_DISABLED', `AgentOS feature flag 未开启阶段 ${stage}（v3.2.0 分阶段收敛）`, { stage })
    }
  }

  /**
    * Effective runtime status of a session in this process. Persisted `active` records that have not yet passed in-process
    * `resumeAfterRestart` are treated as `resuming` (non-active blocking), never silently active.
   * @param sessionId - session id.
   * @returns current runtime Universe status.
   */
  statusOf(sessionId: string): UniverseStatus {
    if (this.activeIds.has(sessionId)) return 'active'
    const record = this.registry.getAdoption(sessionId)
    if (record === undefined) return 'unadopted'
    if (record.status === 'active') return 'resuming'
    return record.status
  }

  /**
   * Read adoption record (or undefined).
   * @param sessionId - session id value.
   * @returns the universe controller.get record result.
   */
  getRecord(sessionId: string): AdoptionRecord | undefined {
    return this.registry.getAdoption(sessionId)
  }

  /**
   * Return client projection-compatible view of the current runtime state.
   * @param sessionId - session id value.
   * @returns the universe controller.view of result.
   */
  viewOf(sessionId: string): UniverseView {
    const record = this.registry.getAdoption(sessionId)
    const view = toUniverseView({
      status: this.statusOf(sessionId),
      adoptionId: record !== undefined && record.adoptionId !== '' ? record.adoptionId : null,
      mainAgentId: record !== undefined && record.status === 'unadopted' ? null : (record?.mainSessionId ?? null),
      missionId: record?.missionId ?? null,
      tokenBudget: record?.tokenBudget ?? null,
      resumeError: this.statusOf(sessionId) === 'resume_failed' ? (record?.resumeError ?? null) : null,
      revision: record?.revision ?? 0,
    } satisfies UniverseState)
    return view
  }

  /**
    * Synchronous admission gate (runs BEFORE any permission event is written by `permission-presets` when wired as
    * `LivePresetContribution.admit`). Refuses unconfirmed Token policy, unhealthy bundle, active emergency stop, disabled flags, or
    * `resume_failed`/`leaving` states without writing anything.
   * @param sessionId - target session id.
   * @returns void on success; throws typed AgentOsError on refusal.
   */
  assertAdmission(sessionId: string): void {
    if (!flagOn(this.flags.master)) {
      throw new AgentOsError('AGENTOS_FEATURE_DISABLED', 'AgentOS 主开关已关闭', { stage: 'master' })
    }
    if (!stageEnabled(this.flags, 'G1')) {
      throw new AgentOsError('AGENTOS_FEATURE_DISABLED', '第五权限预设 feature flag（G1）未开启', { stage: 'G1' })
    }
    if (!stageEnabled(this.flags, 'G2')) {
      throw new AgentOsError('AGENTOS_FEATURE_DISABLED', '会话接管与主 Agent 运行时 feature flag（G2）未开启', { stage: 'G2' })
    }
    this.tokens.requireConfirmed()
    const health = this.health()
    if (!health.ok) {
      throw new AgentOsError('AGENTOS_BUNDLE_UNHEALTHY', `AgentOS bundle/依赖插件健康检查未通过：${health.detail ?? 'degraded'}`, {
        detail: health.detail ?? null,
      })
    }
    if (this.registry.isEmergencyStop()) {
      throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停已激活，拒绝进入智能体宇宙（仅用户显式解除）')
    }
    const status = this.statusOf(sessionId)
    if (status === 'leaving' || status === 'resume_failed') {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `当前状态 ${status} 拒绝进入宇宙；请先显式退出宇宙（保留日志）`, { status })
    }
  }

  private nextRevision(sessionId: string): number {
    const persisted = this.registry.getAdoption(sessionId)?.revision ?? 0
    const next = Math.max(persisted, this.revisions.get(sessionId) ?? 0) + 1
    this.revisions.set(sessionId, next)
    return next
  }

  private emitStatus(sessionId: string, record: AdoptionRecord, status: UniverseStatus, extra: { resumeError?: string } = {}): void {
    const revision = record.revision
    const budget = record.tokenBudget ?? this.currentBudgetSummary()
    this.emitAppend(sessionId, 'universe/status', {
      adoptionId: record.adoptionId,
      status,
      revision,
      ...(record.mainSessionId !== undefined && status !== 'unadopted' ? { mainAgentId: record.mainSessionId } : {}),
      ...(record.missionId !== undefined ? { missionId: record.missionId } : {}),
      tokenBudget: budget,
      ...(extra.resumeError !== undefined ? { resumeError: extra.resumeError } : {}),
    })
  }

  private emitAppend(sessionId: string, type: string, data: Record<string, unknown>): void {
    this.host?.appendEvent?.(sessionId, type, data)
  }

  private currentBudgetSummary(): { dailyLimit: number; taskLimit: number } {
    const config = this.tokens.policyStore.snapshot.config
    return { dailyLimit: config.dailyLimit, taskLimit: config.taskLimit }
  }

  private persistStatus(sessionId: string, record: AdoptionRecord, status: UniverseStatus, resumeError?: string): AdoptionRecord {
    const updated: AdoptionRecord = {
      ...record,
      status,
      resumeError: status === 'resume_failed' ? (resumeError ?? record.resumeError) : undefined,
      revision: this.nextRevision(sessionId),
      updatedAt: toIso(this.now()),
    }
    this.registry.putAdoption(updated)
    if (status === 'active') this.activeIds.add(sessionId)
    else this.activeIds.delete(sessionId)
    return updated
  }

  private ensureMainSessionId(existingRecord: AdoptionRecord, role: 'child' | 'main'): Promise<string> {
    const known = this.registry.getMainSessionId()
    if (role === 'main') {
      this.registry.setMainSessionId(existingRecord.sessionId)
      return Promise.resolve(existingRecord.sessionId)
    }
    if (known !== undefined) return Promise.resolve(known)
    if (this.host?.createMainAgent !== undefined) {
      const mainAdoptId = randomId('uad')
      let markerWritten = false
      const writeMarker = (mainSid: string): void => {
        this.registry.setMainSessionId(mainSid)
        if (markerWritten) return
        markerWritten = true
        this.emitAppend(mainSid, 'agentos/main', { marker: MAIN_SESSION_MARKER, adoptionId: mainAdoptId, revision: 1 })
      }
      return this.host.createMainAgent({
        marker: MAIN_SESSION_MARKER,
        cwd: this.host.getSessionCwd?.(existingRecord.sessionId) ?? this.cwd,
        setupMarker: writeMarker,
      }).then((created) => {
        if (!markerWritten) writeMarker(created.sessionId)
        this.emitAppend(created.sessionId, 'universe/adopt', {
          adoptionId: mainAdoptId,
          mainAgentId: created.sessionId,
          role: 'main',
          policyVersion: this.policy.policyVersion,
          revision: 2,
        })
        this.emitAppend(created.sessionId, 'universe/status', {
          adoptionId: mainAdoptId,
          status: 'active',
          mainAgentId: created.sessionId,
          tokenBudget: this.currentBudgetSummary(),
          revision: 3,
        })
        this.revisions.set(created.sessionId, 3)
        this.registry.putAdoption({
          sessionId: created.sessionId,
          adoptionId: mainAdoptId,
          role: 'main',
          status: 'active',
          mainSessionId: created.sessionId,
          parentSessionId: undefined,
          policyVersion: this.policy.policyVersion,
          tokenBudget: this.currentBudgetSummary(),
          missionId: undefined,
          revision: 3,
          resumeError: undefined,
          createdAt: toIso(this.now()),
          updatedAt: toIso(this.now()),
        })
        this.activeIds.add(created.sessionId)
        return created.sessionId
      })
    }
    const fallback = `main_${randomId('sess').slice(-10)}`
    this.registry.setMainSessionId(fallback)
    return Promise.resolve(fallback)
  }

  /**
    * Enter the Agent Universe for a session (`unadopted -> pending_adopt -> active`). Admission runs synchronously before any event;
    * `whenIdle` runs with abort and timeout protection. On cancel/timeout the session returns to `unadopted` and zero permission or
    * `universe/adopt` events were written by this method.
   * @param sessionId - target session id.
   * @param options - role, parent lineage, mission id, and timeout override.
   * @returns active adoption record.
   */
  async enter(
    sessionId: string,
    options: { role?: 'child' | 'main'; parentSessionId?: string; missionId?: string; timeoutMs?: number } = {},
  ): Promise<AdoptionRecord> {
    this.assertAdmission(sessionId)
    const role = options.role ?? 'child'
    if (this.activeIds.has(sessionId)) {
      const existing = this.registry.getAdoption(sessionId)
      if (existing !== undefined && existing.role === role) return existing
    }
    const prior = this.registry.getAdoption(sessionId)
    const parentSessionId = role === 'main' ? undefined : (options.parentSessionId ?? prior?.parentSessionId)
    const entryRevision = Math.max(prior?.revision ?? 0, this.revisions.get(sessionId) ?? 0)
    const newAdoptionId = randomId('uad')
    const tokenBudget = this.currentBudgetSummary()

    const baseRecord: AdoptionRecord = {
      sessionId,
      adoptionId: newAdoptionId,
      role,
      status: 'pending_adopt',
      mainSessionId: prior?.mainSessionId,
      parentSessionId,
      policyVersion: this.policy.policyVersion,
      tokenBudget,
      missionId: options.missionId ?? prior?.missionId,
      revision: entryRevision + 1,
      resumeError: undefined,
      createdAt: prior?.createdAt ?? toIso(this.now()),
      updatedAt: toIso(this.now()),
    }
    this.revisions.set(sessionId, entryRevision)
    const pendingRecord = this.persistStatus(sessionId, baseRecord, 'pending_adopt')
    this.emitStatus(sessionId, pendingRecord, 'pending_adopt')
    this.audit.append('universe.pending-adopt', { sessionId, adoptionId: newAdoptionId, role }, 'main-agent', this.now())

    const pending: PendingEnterEntry = { controller: new AbortController(), cancelledByLeave: false, timedOut: false }
    this.pendingEnters.set(sessionId, pending)
    const timeoutMs = options.timeoutMs ?? this.adoptionTimeoutMs
    const timer = setTimeout(() => {
      pending.timedOut = true
      pending.controller.abort()
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref()

    try {
      if (this.host?.whenAgentIdle !== undefined) {
        const signal = pending.controller.signal
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new AgentOsError(
              pending.timedOut ? 'AGENTOS_ADOPTION_TIMEOUT' : 'AGENTOS_ADOPTION_CANCELLED',
              pending.timedOut ? '等待 Agent 空闲超时，已回到 unadopted（未写权限事件）' : '接管已被取消（未写权限事件）',
            ))
            return
          }
          signal.addEventListener('abort', () => {
            reject(new AgentOsError(
              pending.timedOut ? 'AGENTOS_ADOPTION_TIMEOUT' : 'AGENTOS_ADOPTION_CANCELLED',
              pending.timedOut ? '等待 Agent 空闲超时，已回到 unadopted（未写权限事件）' : '接管已被取消（未写权限事件）',
            ))
          }, { once: true })
          this.host?.whenAgentIdle?.(sessionId, signal).then(
            () => {
              if (!signal.aborted) resolve()
            },
            (error: unknown) => {
              if (!signal.aborted) reject(error instanceof Error ? error : new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', String(error)))
            },
          )
        })
      }
    } catch (error) {
      if (pending.cancelledByLeave) throw error
      const unadopted = this.persistStatus(sessionId, baseRecord, 'unadopted')
      this.emitStatus(sessionId, unadopted, 'unadopted')
      this.audit.append('universe.adopt-aborted', {
        sessionId,
        adoptionId: newAdoptionId,
        code: error instanceof AgentOsError ? error.code : 'AGENTOS_ADOPTION_STATE_INVALID',
        permissionEventsWritten: 0,
      }, 'main-agent', this.now())
      throw error
    } finally {
      clearTimeout(timer)
      if (this.pendingEnters.get(sessionId) === pending) this.pendingEnters.delete(sessionId)
    }

    const mainSessionId = await this.ensureMainSessionId(baseRecord, role)
    const activeRev = this.nextRevision(sessionId)
    this.emitAppend(sessionId, 'universe/adopt', {
      adoptionId: newAdoptionId,
      mainAgentId: mainSessionId,
      role,
      policyVersion: this.policy.policyVersion,
      revision: activeRev,
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    })
    const activeRecord = this.persistStatus(sessionId, { ...baseRecord, mainSessionId, revision: activeRev }, 'active')
    this.emitStatus(sessionId, activeRecord, 'active')
    this.audit.append('universe.adopt', {
      sessionId,
      adoptionId: newAdoptionId,
      role,
      mainSessionId,
      parentSessionId: parentSessionId ?? null,
    }, 'main-agent', this.now())
    return activeRecord
  }

  /**
    * Leave the Agent Universe (`退出智能体宇宙（保留日志）`). Aborts pending entry and writes `universe/leave` + `unadopted` status without
    * deleting any history.
   * @param sessionId - target session id.
   * @param reason - exit reason.
   * @param explicitUserAction - when true (user `/universe leave`), notifies host to restore permission preset.
   * @returns resulting `unadopted` record.
   */
  leave(sessionId: string, reason = 'user-leave', explicitUserAction = false): AdoptionRecord {
    const pending = this.pendingEnters.get(sessionId)
    if (pending !== undefined) {
      pending.cancelledByLeave = true
      pending.controller.abort()
      this.pendingEnters.delete(sessionId)
    }
    const prior = this.registry.getAdoption(sessionId)
    const adoptionId = prior !== undefined && prior.adoptionId !== '' ? prior.adoptionId : randomId('uad')
    const base: AdoptionRecord = prior ?? {
      sessionId,
      adoptionId,
      role: 'child',
      status: 'unadopted',
      mainSessionId: this.registry.getMainSessionId(),
      parentSessionId: undefined,
      policyVersion: this.policy.policyVersion,
      tokenBudget: this.currentBudgetSummary(),
      missionId: undefined,
      revision: 0,
      resumeError: undefined,
      createdAt: toIso(this.now()),
      updatedAt: toIso(this.now()),
    }
    const leaving: AdoptionRecord = this.persistStatus(sessionId, base, 'leaving')
    this.emitStatus(sessionId, leaving, 'leaving')
    const leaveRev = this.nextRevision(sessionId)
    this.emitAppend(sessionId, 'universe/leave', { adoptionId, reason, revision: leaveRev })
    const unadopted = this.persistStatus(sessionId, { ...base, missionId: undefined, resumeError: undefined }, 'unadopted')
    // Leaving the globally bound main session must release the hidden main-session marker; otherwise the old session stays
    // classified as governed forever and every later confirm-classified tool keeps asking for G2 even after switching back to
    // workspace-write. Leaving a child session keeps the main binding for other active children.
    if (this.registry.getMainSessionId() === sessionId) this.registry.clearMainSessionId()
    this.emitStatus(sessionId, unadopted, 'unadopted')
    this.audit.append('universe.leave', { sessionId, adoptionId, reason, preservedLogs: true }, 'main-agent', this.now())
    if (explicitUserAction) this.host?.onExplicitLeave?.(sessionId)
    return unadopted
  }

  /**
   * Pause an active Universe session (`active -> paused`). Paused sessions reject autonomous model steps and remain governed.
   * @param sessionId - target session id.
   * @returns updated record.
   */
  pause(sessionId: string): AdoptionRecord {
    const record = this.registry.getAdoption(sessionId)
    if (record === undefined || !this.activeIds.has(sessionId)) {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `会话 ${sessionId} 不在 active 状态，无法暂停`)
    }
    const updated = this.persistStatus(sessionId, record, 'paused')
    this.emitStatus(sessionId, updated, 'paused')
    this.audit.append('universe.pause', { sessionId, adoptionId: record.adoptionId }, 'main-agent', this.now())
    return updated
  }

  /**
   * Resume a paused session after re-running admission and `agent.whenIdle`.
   * @param sessionId - target session id.
   * @returns active record.
   */
  async resume(sessionId: string): Promise<AdoptionRecord> {
    const record = this.registry.getAdoption(sessionId)
    if (record === undefined || record.status !== 'paused') {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `会话 ${sessionId} 状态 ${this.statusOf(sessionId)} 不可直接 resume（仅 paused 可 resume）`)
    }
    return this.runResumeGate(sessionId, record, 'resume')
  }

  /**
    * Restore a persisted `active` session after process restart: `active (persisted) -> resuming -> active`. On any
    * admission/whenIdle failure the session stays in `resume_failed` (non-active blocking state) and never silently reverts
    * permission preset to `workspace-write`.
   * @param sessionId - target session id.
   * @returns active record on success; throws typed error on failure.
   */
  async resumeAfterRestart(sessionId: string): Promise<AdoptionRecord> {
    const record = this.registry.getAdoption(sessionId)
    if (record === undefined) {
      throw new AgentOsError('AGENTOS_ADOPTION_NOT_FOUND', `会话 ${sessionId} 无持久化接管记录`)
    }
    const resuming = this.persistStatus(sessionId, record, 'resuming')
    this.emitStatus(sessionId, resuming, 'resuming')
    return this.runResumeGate(sessionId, resuming, 'resumeAfterRestart')
  }

  /**
    * Non-blocking starter used by `LivePresetContribution.onRestore` during synchronous `agent/created` handling: runs admission
    * synchronously, marks `resuming` or `pending_adopt`, and finishes asynchronously (never awaits inside).
   * @param sessionId - session id being created/restored with stored preset `agent-universe`.
   * @param parentSessionId - optional parent session id for fork lineage.
   * @returns void.
   */
  startRestoreFromPreset(sessionId: string, parentSessionId?: string): void {
    const existing = this.registry.getAdoption(sessionId)
    const lineageParent = parentSessionId ?? existing?.parentSessionId
    const spawnedChild = lineageParent !== undefined
    let promise: Promise<AdoptionRecord>
    if (existing !== undefined && existing.status !== 'unadopted' && parentSessionId === undefined) {
      if (spawnedChild) promise = this.resumeAfterRestart(sessionId)
      else promise = this.enter(sessionId, { role: 'main' })
    } else if (spawnedChild) {
      promise = this.enter(sessionId, { role: 'child', parentSessionId: lineageParent })
    } else {
      promise = this.enter(sessionId, { role: 'main' })
    }
    void promise.catch((error: unknown) => {
      let message = 'unknown error'
      if (error instanceof Error) message = error.message
      else if (typeof error === 'string') message = error
      const current = this.registry.getAdoption(sessionId)
      if (current !== undefined && current.status !== 'unadopted') {
        const failed = this.persistStatus(sessionId, current, 'resume_failed', message)
        this.emitStatus(sessionId, failed, 'resume_failed', { resumeError: message })
      }
      this.audit.append('universe.restore-failed', { sessionId, message, presetDowngraded: false }, 'main-agent', this.now())
    })
  }

  private async runResumeGate(sessionId: string, record: AdoptionRecord, kind: 'resume' | 'resumeAfterRestart'): Promise<AdoptionRecord> {
    try {
      this.tokens.requireConfirmed()
      const health = this.health()
      if (!health.ok) throw new AgentOsError('AGENTOS_BUNDLE_UNHEALTHY', `恢复宇宙时健康检查失败：${health.detail ?? 'degraded'}`)
      if (this.registry.isEmergencyStop()) throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停激活期间拒绝恢复宇宙')
      if (this.host?.whenAgentIdle !== undefined) {
        const ac = new AbortController()
        await this.host.whenAgentIdle(sessionId, ac.signal)
      }
      const updated = this.persistStatus(sessionId, record, 'active')
      this.emitStatus(sessionId, updated, 'active')
      this.audit.append(kind === 'resume' ? 'universe.resume' : 'universe.resume-after-restart', {
        sessionId,
        adoptionId: record.adoptionId,
      }, 'main-agent', this.now())
      return updated
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failed = this.persistStatus(sessionId, record, kind === 'resume' ? record.status : 'resume_failed', message)
      if (kind === 'resumeAfterRestart') {
        this.persistStatus(sessionId, failed, 'resume_failed', message)
        this.emitStatus(sessionId, failed, 'resume_failed', { resumeError: message })
      } else {
        const paused = this.persistStatus(sessionId, record, 'paused', message)
        this.emitStatus(sessionId, paused, 'paused')
      }
      this.audit.append('universe.resume-failed', {
        sessionId,
        kind,
        message,
        presetDowngraded: false,
      }, 'main-agent', this.now())
      throw new AgentOsError('AGENTOS_ADOPTION_RESUME_FAILED', `智能体宇宙恢复失败（保持阻断，不静默降级）：${message}`, {
        sessionId,
        status: this.statusOf(sessionId),
      }, { cause: error })
    }
  }

  /**
   * Whether this session is currently active in the Agent Universe (in-process).
   * @param sessionId - session id.
   * @returns true only for active in-process sessions.
   */
  isActive(sessionId: string): boolean {
    return this.activeIds.has(sessionId) && this.statusOf(sessionId) === 'active'
  }

  /** Whether this session is the registered hidden main Agent session. */
  /**
   * Return the bound main Agent session id when one exists.
   * @returns main session id, or undefined before Universe main binding exists.
   */
  getMainSessionId(): string | undefined {
    return this.registry.getMainSessionId()
  }

  /**
   * UniverseController.isMainSession contract.
   * @param sessionId - session id value.
   * @returns the universe controller.is main session result.
   */
  isMainSession(sessionId: string): boolean {
    const mainSid = this.registry.getMainSessionId()
    return mainSid !== undefined && mainSid === sessionId
  }

  /**
   * Whether the session is a Universe child spawned by the main Agent (has persisted parent lineage). A standalone user session
   * that merely selected or restored the preset is not a spawned child and must run as the visible main Agent instead of a child
   * whose user input is forwarded to a hidden main session.
   * @param sessionId - session id value.
   * @returns true when the persisted adoption is a child with parent lineage.
   */
  isSpawnedChildSession(sessionId: string): boolean {
    const record = this.registry.getAdoption(sessionId)
    return record?.role === 'child' && record.parentSessionId !== undefined
  }

  /**
    * Whether session is governed by AgentOS runtime gates (`tools/pre-execute`, `llm/stream`, `agent/pre-step`): main session or
    * active/pending/blocking Universe sessions. Ordinary `unadopted` chat sessions return false.
   * @param sessionId - session id value.
   * @returns the universe controller.is governed session result.
   */
  isGovernedSession(sessionId: string): boolean {
    if (this.isMainSession(sessionId) || this.isActive(sessionId)) return true
    const status = this.statusOf(sessionId)
    return status !== 'unadopted'
  }

  /**
   * Engage emergency stop (user command path only).
   * @param actor - actor value.
   */
  engageEmergencyStop(actor: string): void {
    this.registry.setEmergencyStop(true)
    for (const sessionId of [...this.activeIds]) {
      const pending = this.pendingEnters.get(sessionId)
      if (pending !== undefined) pending.controller.abort()
    }
    this.audit.append('universe.emergency-stop', { actor, active: true }, actor, this.now())
  }

  /**
    * Clear emergency stop. Requires explicit user command caller identity (`actor === 'user:/universe'`) so main-Agent tools cannot
    * clear it.
   * @param actor - actor value.
   */
  clearEmergencyStop(actor: string): void {
    if (actor !== 'user:/universe') {
      throw new AgentOsError('AGENTOS_AUTHORITY_FORBIDDEN', '只有用户通过 `/universe` 命令可以解除急停')
    }
    this.registry.setEmergencyStop(false)
    this.audit.append('universe.emergency-stop', { actor, active: false }, actor, this.now())
  }

  /**
   * Defense invariant: main Agent can never modify its own permission preset, PolicyGate, Token ceiling, audit switch, or emergency stop.
   * @param action - requested authority mutation kind.
   * @returns the universe controller.assert authority immutable result.
   */
  assertAuthorityImmutable(action: 'permission-preset' | 'policy-gate' | 'token-limit' | 'audit' | 'emergency-stop'): never {
    throw new AgentOsError('AGENTOS_AUTHORITY_FORBIDDEN', `主 Agent 禁止修改自身权限/策略/Token 上限/审计/急停：${action}`)
  }

  /**
   * Main-only tool caller assertion (executed inside every main tool body).
   * @param callerSessionId - session id from ToolRunContext (`exec.agent.session.id`).
   */
  assertMainToolCaller(callerSessionId: string | undefined): void {
    const mainSid = this.registry.getMainSessionId()
    if (callerSessionId === undefined || mainSid === undefined || callerSessionId !== mainSid) {
      throw new AgentOsError('AGENTOS_TOOL_SCOPE_FORBIDDEN', `工具仅限智能体宇宙主 Agent 会话调用（caller=${String(callerSessionId)}）`)
    }
  }

  /**
    * Decision 6 cross-session ACL: main Agent may read only its own main session, currently active Universe sessions, and
    * user-explicitly-referenced sessions.
   * @param targetSessionId - target session id value.
   * @param userExplicitRefs - user explicit refs value.
   * @returns the universe controller.can main agent read result.
   */
  canMainAgentRead(targetSessionId: string, userExplicitRefs: readonly string[] = []): boolean {
    if (this.isMainSession(targetSessionId)) return true
    if (this.isActive(targetSessionId)) return true
    return userExplicitRefs.includes(targetSessionId)
  }

  /**
    * Read a session's log events on behalf of the main Agent after ACL enforcement. Forbidden targets throw BEFORE touching
    * `host.readSessionEvents`.
   * @param targetSessionId - session to read.
   * @param userExplicitRefs - session ids explicitly referenced by the user this turn.
   * @param limit - optional max events.
   * @returns the universe controller.read session for main result.
   */
  async readSessionForMain(
    targetSessionId: string,
    userExplicitRefs: readonly string[] = [],
    limit?: number,
  ): Promise<Record<string, unknown>> {
    if (!this.canMainAgentRead(targetSessionId, userExplicitRefs)) {
      this.audit.append('universe.acl-deny', { targetSessionId }, 'policy', this.now())
      throw new AgentOsError('AGENTOS_CROSS_SESSION_FORBIDDEN', `主 Agent 无权访问未进入宇宙且未被用户显式引用的会话：${targetSessionId}`, {
        targetSessionId,
      })
    }
    const events = this.host?.readSessionEvents !== undefined
      ? await this.host.readSessionEvents(targetSessionId, limit)
      : []
    return { sessionId: targetSessionId, events: events.map(e => jsonObject(e)) }
  }

  /**
   * Pure pre-step input routing for Universe sessions.
   *
   * - Main session and `unadopted` sessions: `{ action: 'next' }` (ordinary chat untouched).
    * - Any non-active governed status (`pending_adopt`, `leaving`, `paused`, `resuming`, `resume_failed`): `{ action: 'reject' }`
    * (never silent direct).
    * - Active child sessions: messages with `source.kind === 'agentos.main'` AND matching current `adoptionId` pass to child; all
    * other messages are forwarded up to main Agent and child step is rejected when no main directive is present.
   * @param sessionId - session id value.
   * @param messages - messages value.
   * @param isMainSessionHint - is main session hint value.
   * @returns the universe controller.route pre step result.
   */
  routePreStep<T>(sessionId: string, messages: readonly T[], isMainSessionHint = false): PreStepRoute<T> {
    if (isMainSessionHint || this.isMainSession(sessionId)) return { action: 'next' }
    const status = this.statusOf(sessionId)
    if (status === 'unadopted') return { action: 'next' }
    if (status !== 'active') {
      return { action: 'reject', reason: `智能体宇宙状态 ${status} 非 active，禁止静默直连执行` }
    }
    const record = this.registry.getAdoption(sessionId)
    if (record === undefined) return { action: 'next' }
    if (record.role === 'main') return { action: 'next' }

    const enterMessages: T[] = []
    const forwardTexts: string[] = []
    for (const msg of messages) {
      if (sourceKindOf(msg) === 'agentos.main') {
        const source = isRecord(msg) ? msg['source'] : undefined
        if (isRecord(source) && source['adoptionId'] === record.adoptionId) {
          enterMessages.push(msg)
        }
      } else {
        const text = extractTextBlocks(msg)
        if (text.trim() !== '') forwardTexts.push(text)
      }
    }
    return { action: 'route', enterMessages, forwardTexts }
  }

  /**
   * Flush forwarded child texts to the main Agent session (host callback). Returns true when delivered or no texts needed forwarding.
   * @param fromSessionId - from session id value.
   * @param texts - texts value.
   * @returns the universe controller.flush child forward result.
   */
  flushChildForward(fromSessionId: string, texts: readonly string[]): boolean {
    if (texts.length === 0) return true
    const mainSid = this.registry.getMainSessionId()
    const record = this.registry.getAdoption(fromSessionId)
    if (mainSid === undefined || record === undefined) return false
    if (this.host?.forwardChildInputToMain !== undefined) {
      this.host.forwardChildInputToMain({
        mainSessionId: mainSid,
        fromSessionId,
        adoptionId: record.adoptionId,
        texts: [...texts],
      })
      return true
    }
    return false
  }

  /**
   * Check the global emergency-stop latch.
   * @returns the universe controller.is emergency stop result.
   */
  isEmergencyStop(): boolean {
    return this.registry.isEmergencyStop()
  }

  /**
    * Run `authorizeExecution` on a PolicyGate action; on G2 `confirm` route through host user-confirmation callback and consume a
    * single-use bound token. Never returns `allowed` on denial or unconfirmed G2.
   * @param request - request value.
   * @param confirmKind - confirm kind value.
   */
  async authorizeWithUserConfirm(request: PolicyActionRequest, confirmKind: string): Promise<void> {
    const initial = this.policy.authorizeExecution(request)
    if (initial.allowed) return
    if (initial.needsConfirmation !== true) {
      throw new AgentOsError(initial.code === 'AGENTOS_FIAT_PAYMENT_FORBIDDEN' ? 'AGENTOS_FIAT_PAYMENT_FORBIDDEN' : 'AGENTOS_POLICY_DENIED', initial.reason, {
        policyCode: initial.code,
      })
    }
    if (this.host?.requestUserConfirmation === undefined) {
      throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', initial.reason)
    }
    const answer = await this.host.requestUserConfirmation({
      kind: confirmKind,
      summary: initial.reason,
      details: { toolName: request.toolName, policyCode: initial.code },
    })
    if (!answer.approved) {
      throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', `用户未批准操作：${initial.reason}`)
    }
    const verified = this.policy.authorizeExecution(request, initial.approvalToken)
    if (!verified.allowed) {
      throw new AgentOsError('AGENTOS_APPROVAL_PARAMS_MISMATCH', '审批 token 核验未通过，拒绝执行')
    }
  }

  /**
   * Register a deterministic verification runner for non-builtin task checks.
   * @param prefix - prefix value.
   * @param runner - runner value.
   */
  registerCheckRunner(prefix: string, runner: (check: string) => boolean | Promise<boolean>): void {
    this.checkRunners.set(prefix, runner)
  }

  /**
   * Resolve deterministic task check runner (unregistered custom checks fail closed to false).
   * @param check - check value.
   * @returns the universe controller.run task check result.
   */
  async runTaskCheck(check: string): Promise<boolean> {
    for (const [prefix, runner] of this.checkRunners) {
      if (check.startsWith(prefix)) return runner(check)
    }
    return false
  }

  /**
   * Provision a sandbox lease and track its handle by sandboxId. External untrusted tasks fail closed without container (Decision 5).
   * @param input - sandbox spawn options (`isolation`, `networkPolicy`, `baseTemplate`, `taskId`, `externalUntrusted`, etc.).
   * @returns provisioned sandbox summary with accurate isolation label.
   */
  async spawnSandbox(input: {
    taskId: string
    baseTemplate?: string
    isolation?: 'process' | 'container'
    networkPolicy?: 'none' | 'allowlist' | 'egress-proxy'
    budgetId?: string
    ttlMs?: number
    externalUntrusted?: boolean
    aggressive?: boolean
    preference?: 'auto' | 'wengcheng' | 'process' | 'directory'
  }): Promise<Record<string, unknown>> {
    if (this.isEmergencyStop()) {
      throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停激活中，禁止开通新沙箱')
    }
    const provisionInput: SandboxProvisionInput = {
      taskId: input.taskId,
      baseTemplate: input.baseTemplate ?? 'default',
      isolation: input.externalUntrusted === true ? 'container' : (input.isolation ?? 'process'),
      networkPolicy: input.networkPolicy ?? 'none',
      budgetId: input.budgetId ?? `task:${input.taskId}`,
      ttlMs: input.ttlMs ?? 3_600_000,
      externalUntrusted: input.externalUntrusted === true,
    }
    const preference = input.preference ?? (input.aggressive === true ? 'wengcheng' : 'auto')
    const handle = await this.sandbox.provision(provisionInput, preference)
    this.sandboxHandles.set(handle.sandboxId, handle)
    this.sandboxExternalUntrusted.set(handle.sandboxId, input.externalUntrusted === true)
    return jsonObject({
      sandboxId: handle.sandboxId,
      taskId: handle.taskId,
      providerId: handle.providerId,
      isolation: handle.isolation,
      isolationLabel: handle.label,
      state: handle.state,
      workspaceDir: handle.workspaceDir,
      aggressive: input.aggressive === true,
    })
  }

  /**
   * Get tracked sandbox handle by id (typed error when unknown).
   * @param sandboxId - sandbox id value.
   * @returns the universe controller.get sandbox handle result.
   */
  getSandboxHandle(sandboxId: string): SandboxHandle {
    const handle = this.sandboxHandles.get(sandboxId)
    if (handle === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', `未知沙箱：${sandboxId}`, { sandboxId })
    return handle
  }

  /**
    * Execute a command inside a tracked sandbox under PolicyGate (`inSandbox: true`) and G2 user confirmation where required.
    * External untrusted handles are never allowed to run on non-container leases.
   * @param sandboxId - sandbox id value.
   * @param command - command value.
   * @param timeoutMs - timeout ms value.
   * @param callerSessionId - caller session id value.
   * @returns the universe controller.exec sandbox result.
   */
  async execSandbox(sandboxId: string, command: string, timeoutMs = 60_000, callerSessionId?: string): Promise<Record<string, unknown>> {
    const handle = this.getSandboxHandle(sandboxId)
    if (this.isEmergencyStop()) {
      throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停激活中，禁止沙箱命令执行')
    }
    if (this.sandboxExternalUntrusted.get(sandboxId) === true && handle.isolation !== 'container') {
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '外部不可信任务仅允许在容器沙箱内执行（Decision 5）')
    }
    const externalUntrusted = this.sandboxExternalUntrusted.get(sandboxId) === true
    const req: PolicyActionRequest = {
      sessionId: callerSessionId ?? this.registry.getMainSessionId() ?? 'main',
      cwd: handle.workspaceDir,
      toolName: 'sandbox_exec',
      params: { command, sandboxId },
      invocationId: `sbexec-${sha256Hex(command).slice(0, 24)}-${String(handle.lastActiveMs)}`,
      inSandbox: true,
      externalUntrusted,
    }
    await this.authorizeWithUserConfirm(req, 'sandbox-exec')
    const provider = this.sandbox.providerFor(handle)
    const result = await provider.exec(handle, command, { timeoutMs })
    return jsonObject({ ...result, label: handle.label, isolationLabel: handle.label })
  }

  /**
    * Take a redacted snapshot of a tracked sandbox (non-destructive; sandbox moves to `snapshot` state). Use `sandbox_exec` before
    * `sandbox_snapshot` for runs.
   * @param sandboxId - sandbox id value.
   * @param label - label value.
   * @returns the universe controller.snapshot sandbox result.
   */
  async snapshotSandbox(sandboxId: string, label: string): Promise<Record<string, unknown>> {
    const handle = this.getSandboxHandle(sandboxId)
    const provider = this.sandbox.providerFor(handle)
    const snap = await provider.snapshot(handle, label)
    return jsonObject({
      sandboxId: handle.sandboxId,
      snapshotRef: snap.snapshotRef,
      diffRef: snap.snapshotRef,
      label: snap.label,
      isolationLabel: handle.label,
      fileCount: snap.fileCount,
      manifestDigest: snap.manifestDigest,
      state: handle.state,
    })
  }

  /**
    * Verify a single-use G2 token for `LocalSandboxProvider.promote` (injected as `verifyG2Token`). Tokens are minted ONLY inside
    * `promoteSandbox` AFTER explicit human user confirmation — never from model arguments.
   */
  verifyPromoteG2Token = (token: string): boolean => {
    const norm = this.promoteG2Tokens.get(token)
    this.promoteG2Tokens.delete(token)
    if (norm === undefined) return false
    return this.policy.approvals.verifyAndConsume(token, norm, this.policy.policyVersion).ok
  }

  /**
    * Promote a snapshot back to workspace. NEVER trusts `approvedByUser` from tool args: requires `host.requestUserConfirmation`
    * returning `{ approved: true }` from an explicit human UI decision, binds a single-use G2 token to the exact sandboxId +
    * snapshotRef, and verifies test evidence.
   * @param input - input value.
   * @param callerSessionId - caller session id value.
   * @returns the universe controller.promote sandbox result.
   */
  async promoteSandbox(input: {
    sandboxId: string
    snapshotRef: string
    testPassed: boolean
    testSummary: string
  }, callerSessionId: string): Promise<Record<string, unknown>> {
    const handle = this.getSandboxHandle(input.sandboxId)
    if (this.isEmergencyStop()) {
      throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停激活中，禁止 promote')
    }
    if (!input.testPassed || input.testSummary.trim() === '') {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', 'promote 前必须提供通过的测试证据（testPassed=true 且 testSummary 非空）')
    }
    const params = { sandboxId: input.sandboxId, snapshotRef: input.snapshotRef }
    const req: PolicyActionRequest = {
      sessionId: callerSessionId,
      cwd: this.cwd,
      toolName: 'sandbox/promote',
      params,
      invocationId: `promote-${sha256Hex(`${input.sandboxId}:${input.snapshotRef}:${input.testSummary}`).slice(0, 32)}`,
    }
    const decision = this.policy.evaluate(req)
    if (decision.kind === 'deny') {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', decision.reason, { policyCode: decision.code })
    }
    if (this.host?.requestUserConfirmation === undefined) {
      throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', 'promote 必须经真人用户确认（宿主确认通道不可用，fail-closed）')
    }
    const answer = await this.host.requestUserConfirmation({
      kind: 'sandbox-promote',
      summary: `批准将沙箱 ${input.sandboxId} 的快照 ${input.snapshotRef} 合并回工作区？测试摘要：${input.testSummary}`,
      details: { sandboxId: input.sandboxId, snapshotRef: input.snapshotRef, isolationLabel: handle.label, policyCode: decision.code },
    })
    if (!answer.approved) {
      this.audit.append('sandbox.promote-rejected', { sandboxId: input.sandboxId, snapshotRef: input.snapshotRef }, 'user', this.now())
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', '用户拒绝了 promote 审批，未修改工作区')
    }
    const normalized = normalizeAction(req, this.policy.policyVersion)
    const issued = this.policy.approvals.issue(normalized, decision)
    this.promoteG2Tokens.set(issued.token, normalized)
    const g2ApprovalToken: string = issued.token
    const provider = this.sandbox.providerFor(handle)
    const result = await provider.promote(handle, input.snapshotRef, {
      approvedByUser: true,
      testEvidence: { passed: true, summary: input.testSummary },
      touchesExistingFiles: true,
      g2ApprovalToken,
    })
    this.promoteG2Tokens.delete(g2ApprovalToken)
    return jsonObject({ ...result, isolationLabel: handle.label })
  }

  /**
   * Create a child session through the host bridge (used by `universe_spawn_session`).
   * @param title - child session title.
   * @param cwd - child session working directory.
   * @returns newly created session id.
   */
  async createChildSessionForMain(title: string, cwd: string): Promise<{ sessionId: string }> {
    if (this.host?.createChildSession === undefined) {
      throw new AgentOsError('AGENTOS_ADOPTION_PRECONDITION_FAILED', '宿主未提供子会话创建桥（createChildSession 未挂载）')
    }
    return this.host.createChildSession({ title, cwd })
  }

  /**
    * Deliver a main-Agent directive to an active Universe child session with `source: { kind: 'agentos.main', mainSessionId,
    * adoptionId }` so `routePreStep` passes it.
   * @param targetSessionId - target child session id (must be active in Universe).
   * @param text - directive text.
   * @returns true when delivered through host bridge, false when bridge absent.
   */
  deliverDirectiveToChild(targetSessionId: string, text: string): boolean {
    if (!this.isActive(targetSessionId)) return false
    const record = this.registry.getAdoption(targetSessionId)
    const mainSessionId = this.registry.getMainSessionId()
    if (record === undefined || mainSessionId === undefined) return false
    if (this.host?.deliverMainDirective === undefined) return false
    this.host.deliverMainDirective({ targetSessionId, text, adoptionId: record.adoptionId, mainSessionId })
    return true
  }

  /**
   * Archive a sandbox lease after final snapshot.
   * @param sandboxId - sandbox id value.
   * @param reason - reason value.
   * @returns the universe controller.archive sandbox result.
   */
  async archiveSandbox(sandboxId: string, reason: string): Promise<Record<string, unknown>> {
    const handle = this.getSandboxHandle(sandboxId)
    const provider = this.sandbox.providerFor(handle)
    const result = await provider.archive(handle, reason)
    this.sandboxHandles.delete(sandboxId)
    return jsonObject({ ...result, label: handle.label, sandboxId: handle.sandboxId })
  }

  /**
   * Current Universe + Token + Mesh + Network summary for `/universe` status.
   * @returns the universe controller.summary result.
   */
  summary(): Record<string, unknown> {
    return {
      tokenConfirmed: this.tokens.isConfirmed(),
      tokenStatus: jsonObject(this.tokens.status()),
      networkConsent: jsonObject(this.network.consent.getState()),
      emergencyStop: this.registry.isEmergencyStop(),
      flags: { ...this.flags },
      activeSessions: [...this.activeIds],
      mainSessionId: this.registry.getMainSessionId() ?? null,
      activeSandboxes: this.sandbox.activeCount(),
      audit: { size: this.audit.size, chain: this.audit.verifyChain() },
    }
  }

  /**
    * Compute tool policy evaluation result for one logical step (used to fill `policyDecision` and `budgetBefore`/`budgetAfter` on
    * mission steps).
   * @param input - input value.
   */
  recordMissionToolStep(input: Omit<RecordMissionStepInput, 'budgetBefore' | 'budgetAfter' | 'policyDecision'> & { policyDecision: string }): void {
    const mission = this.mission.get(input.missionId)
    const budgetId = `task:${mission.sessionId}`
    const account = this.tokens.ledger.getBudget(budgetId)
    const used = account !== undefined ? account.used + account.reserved : 0
    const last = mission.steps[mission.steps.length - 1]
    const before = last !== undefined ? last.budgetAfter : used
    this.mission.recordStep({
      ...input,
      budgetBefore: before,
      budgetAfter: used,
    })
  }

  /**
   * Close persistent resources held by controller.
   */
  close(): void {
    for (const pending of this.pendingEnters.values()) pending.controller.abort()
    this.pendingEnters.clear()
    this.registry.close()
  }

  /**
   * Join path helper scoped to data dir (internal use).
   * @param name - name value.
   * @returns the universe controller.data path result.
   */
  dataPath(name: string): string {
    return join(this.dataDir, name)
  }

  /**
   * Public health probe for tools/status.
   * @returns the universe controller.health status result.
   */
  healthStatus(): { ok: boolean; detail?: string } {
    return this.health()
  }

  /**
   * Mark Mission target state via domain service.
   * @param missionId - mission id value.
   * @param next - next value.
   * @param reason - reason value.
   * @returns the universe controller.transition mission result.
   */
  transitionMission(missionId: string, next: MissionState, reason?: string): Record<string, unknown> {
    return jsonObject(this.mission.transition(missionId, next, reason))
  }
}
