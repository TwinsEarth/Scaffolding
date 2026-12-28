/**
 * Proactive environment-observation engine for the Personal Agent Mesh.
 *
 * Incoming desktop/build/filesystem/mobile events are deduplicated and evaluated
 * against deterministic rules. Triggering produces a `ProactiveIntent`; it never
 * executes an action or grants tool authority. Quiet hours, cooldown, daily trigger
 * caps and token budgets suppress noisy or expensive triggers.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/proactive
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AgentOsError,
  isRecord,
  randomId,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import type {
  MeshEvent,
  MeshQuietHours,
  ProactiveDecision,
  ProactiveEngineOptions,
  ProactiveEngineState,
  ProactiveIntent,
  ProactiveRule,
} from './types.ts'

const DEFAULT_MAX_TRIGGERS_PER_DAY = 32
const MAX_SEEN_EVENT_IDS = 2000

interface RuleRuntimeState {
  lastTriggeredAtMs: number | null
  dayKey: string | null
  triggersToday: number
  tokensToday: number
}

function validateQuietHours(value: MeshQuietHours | null | undefined, label: string): MeshQuietHours | null {
  if (value === null || value === undefined) return null
  const valid = Number.isInteger(value.startHour)
    && Number.isInteger(value.endHour)
    && value.startHour >= 0
    && value.startHour <= 23
    && value.endHour >= 0
    && value.endHour <= 23
  if (!valid) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `${label} 静默时段必须是 0..23 的整数小时`, {
      startHour: value.startHour,
      endHour: value.endHour,
    })
  }
  return { startHour: value.startHour, endHour: value.endHour }
}

function validateRule(rule: ProactiveRule): void {
  if (rule.ruleId.trim() === '') {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '主动规则缺少 ruleId')
  }
  if (rule.eventTypes.length === 0 || rule.eventTypes.some(item => item.trim() === '')) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 ${rule.ruleId} 的 eventTypes 非法`)
  }
  if (rule.action.trim() === '') {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 ${rule.ruleId} 缺少 action`)
  }
  if (rule.cooldownMs !== undefined && (!Number.isFinite(rule.cooldownMs) || rule.cooldownMs < 0)) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 ${rule.ruleId} 的 cooldownMs 必须为非负数`)
  }
  if (rule.maxTriggersPerDay !== undefined && (!Number.isInteger(rule.maxTriggersPerDay) || rule.maxTriggersPerDay < 1)) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 ${rule.ruleId} 的 maxTriggersPerDay 必须为正整数`)
  }
  if (rule.tokenBudgetPerTrigger !== undefined && (!Number.isFinite(rule.tokenBudgetPerTrigger) || rule.tokenBudgetPerTrigger < 0)) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 ${rule.ruleId} 的 tokenBudgetPerTrigger 必须为非负数`)
  }
  validateQuietHours(rule.quietHours, `主动规则 ${rule.ruleId}`)
}

function matchEventType(pattern: string, eventType: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) {
    return eventType.startsWith(pattern.slice(0, -1))
  }
  return pattern === eventType
}

/**
 * Proactive rule evaluator that converts environment events into reviewed intents.
 */
export class ProactiveEngine {
  private readonly rules: Map<string, ProactiveRule>
  private readonly quietHours: MeshQuietHours | null
  private readonly utcOffsetMinutes: number
  private readonly dailyTokenBudget: number | null
  private readonly stateFilePath: string | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly seenEventIds = new Set<string>()
  private readonly ruleState = new Map<string, RuleRuntimeState>()

  /**
   * Construct a proactive engine, restoring dedupe and trigger counters when configured.
   * @param options - rules, quiet hours, timezone offset, budgets, persistence, audit.
   */
  constructor(options: ProactiveEngineOptions = {}) {
    this.rules = new Map<string, ProactiveRule>()
    for (const rule of options.rules ?? []) {
      validateRule(rule)
      if (this.rules.has(rule.ruleId)) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动规则 id 重复：${rule.ruleId}`, { ruleId: rule.ruleId })
      }
      this.rules.set(rule.ruleId, { ...rule })
      this.ruleState.set(rule.ruleId, {
        lastTriggeredAtMs: null,
        dayKey: null,
        triggersToday: 0,
        tokensToday: 0,
      })
    }
    this.quietHours = validateQuietHours(options.quietHours, '网格')
    const offset = options.utcOffsetMinutes ?? 0
    if (!Number.isFinite(offset) || offset < -840 || offset > 840) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'utcOffsetMinutes 必须在 -840..840 之间')
    }
    this.utcOffsetMinutes = offset
    if (options.dailyTokenBudget !== undefined) {
      if (!Number.isFinite(options.dailyTokenBudget) || options.dailyTokenBudget < 0) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'dailyTokenBudget 必须为非负数')
      }
      this.dailyTokenBudget = options.dailyTokenBudget
    } else {
      this.dailyTokenBudget = null
    }
    this.stateFilePath = options.stateFilePath
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
    if (this.stateFilePath !== undefined && existsSync(this.stateFilePath)) {
      this.load()
    }
  }

  /**
   * Ingest one environment event and return the deterministic decision without executing actions.
   * @param event - environment event from desktop/build/filesystem/mobile source.
   * @returns trigger/suppressed/duplicate decision and any proactive intents.
   */
  ingest(event: MeshEvent): ProactiveDecision {
    if (event.eventId.trim() === '' || event.type.trim() === '' || event.nodeId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '环境事件必须提供非空 eventId/type/nodeId')
    }
    if (event.budgetTokens !== undefined && (!Number.isFinite(event.budgetTokens) || event.budgetTokens < 0)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '环境事件 budgetTokens 必须为非负数')
    }
    if (this.seenEventIds.has(event.eventId)) {
      return { status: 'duplicate', ruleIds: [], reasons: ['duplicate_event'], intents: [] }
    }
    this.rememberEvent(event.eventId)
    const nowMs = this.now()
    const createdAt = toIso(nowMs)
    const currentDayKey = this.dayKey(nowMs)
    const intents: ProactiveIntent[] = []
    const triggeredRuleIds: string[] = []
    const suppressionReasons: string[] = []

    for (const rule of this.rules.values()) {
      if (rule.enabled === false) continue
      if (rule.sources !== undefined && !rule.sources.includes(event.source)) continue
      if (!rule.eventTypes.some(pattern => matchEventType(pattern, event.type))) continue
      if (rule.predicate !== undefined) {
        let matched = false
        try {
          matched = rule.predicate(event)
        } catch (_error) {
          suppressionReasons.push(`${rule.ruleId}:predicate_error`)
          continue
        }
        if (!matched) continue
      }

      const state = this.ruleState.get(rule.ruleId)
      if (state === undefined) continue
      if (state.dayKey !== currentDayKey) {
        state.dayKey = currentDayKey
        state.triggersToday = 0
        state.tokensToday = 0
      }
      const activeQuietHours = rule.quietHours === undefined ? this.quietHours : rule.quietHours
      if (activeQuietHours !== null && !rule.allowDuringQuietHours && this.isQuiet(activeQuietHours, nowMs)) {
        suppressionReasons.push(`${rule.ruleId}:quiet-hours`)
        continue
      }
      const cooldownMs = rule.cooldownMs ?? 0
      if (cooldownMs > 0 && state.lastTriggeredAtMs !== null && nowMs - state.lastTriggeredAtMs < cooldownMs) {
        suppressionReasons.push(`${rule.ruleId}:cooldown`)
        continue
      }
      const maxTriggers = rule.maxTriggersPerDay ?? DEFAULT_MAX_TRIGGERS_PER_DAY
      if (state.triggersToday >= maxTriggers) {
        suppressionReasons.push(`${rule.ruleId}:daily-limit`)
        continue
      }
      const tokenBudget = Math.max(0, Math.floor(rule.tokenBudgetPerTrigger ?? event.budgetTokens ?? 0))
      if (this.dailyTokenBudget !== null && state.tokensToday + tokenBudget > this.dailyTokenBudget) {
        suppressionReasons.push(`${rule.ruleId}:token-budget`)
        continue
      }

      const intent: ProactiveIntent = {
        intentId: randomId('pint'),
        ruleId: rule.ruleId,
        eventId: event.eventId,
        action: rule.action,
        nodeId: event.nodeId,
        createdAt,
        requiresApproval: rule.requiresApproval ?? false,
        tokenBudget,
      }
      state.lastTriggeredAtMs = nowMs
      state.triggersToday += 1
      state.tokensToday += tokenBudget
      intents.push(intent)
      triggeredRuleIds.push(rule.ruleId)
    }

    this.persist()
    if (intents.length > 0) {
      this.audit?.append('mesh.proactive.triggered', {
        eventId: event.eventId,
        eventSource: event.source,
        eventType: event.type,
        nodeId: event.nodeId,
        ruleIds: triggeredRuleIds,
        intentIds: intents.map(intent => intent.intentId),
      }, 'host', nowMs)
      return { status: 'triggered', ruleIds: triggeredRuleIds, reasons: suppressionReasons, intents }
    }
    const reasons = suppressionReasons.length > 0 ? suppressionReasons : ['no_matching_rule']
    this.audit?.append('mesh.proactive.suppressed', {
      eventId: event.eventId,
      eventType: event.type,
      reasons,
    }, 'host', nowMs)
    return { status: 'suppressed', ruleIds: [], reasons, intents: [] }
  }

  /**
   * Return a serializable copy of dedupe history and per-rule counters.
   * @returns proactive engine state.
   */
  stateSnapshot(): ProactiveEngineState {
    const rules: Record<string, RuleRuntimeState> = {}
    for (const [ruleId, state] of this.ruleState) rules[ruleId] = { ...state }
    return { seenEventIds: [...this.seenEventIds], rules }
  }

  private rememberEvent(eventId: string): void {
    this.seenEventIds.add(eventId)
    while (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next()
      if (oldest.done === true) break
      this.seenEventIds.delete(oldest.value)
    }
  }

  private dayKey(nowMs: number): string {
    const shifted = new Date(nowMs + this.utcOffsetMinutes * 60_000)
    const year = shifted.getUTCFullYear()
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
    const day = String(shifted.getUTCDate()).padStart(2, '0')
    return `${String(year)}-${month}-${day}`
  }

  private isQuiet(hours: MeshQuietHours, nowMs: number): boolean {
    const hour = new Date(nowMs + this.utcOffsetMinutes * 60_000).getUTCHours()
    if (hours.startHour === hours.endHour) return false
    if (hours.startHour < hours.endHour) {
      return hour >= hours.startHour && hour < hours.endHour
    }
    return hour >= hours.startHour || hour < hours.endHour
  }

  private persist(): void {
    if (this.stateFilePath === undefined) return
    mkdirSync(dirname(this.stateFilePath), { recursive: true })
    const temp = `${this.stateFilePath}.${String(process.pid)}.tmp`
    writeFileSync(temp, JSON.stringify(this.stateSnapshot(), null, 2), 'utf8')
    renameSync(temp, this.stateFilePath)
  }

  private load(): void {
    if (this.stateFilePath === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8'))
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '主动感知状态文件无法解析', {}, { cause: error })
    }
    if (!isRecord(raw) || !Array.isArray(raw['seenEventIds']) || !isRecord(raw['rules'])) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '主动感知状态文件结构非法')
    }
    for (const value of raw['seenEventIds']) {
      if (typeof value !== 'string') {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '主动感知已见事件列表非法')
      }
      this.rememberEvent(value)
    }
    for (const [ruleId, entry] of Object.entries(raw['rules'])) {
      if (!isRecord(entry)) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动感知规则状态非法：${ruleId}`)
      }
      const lastTriggeredAtMs = entry['lastTriggeredAtMs']
      const dayKey = entry['dayKey']
      const triggersToday = entry['triggersToday']
      const tokensToday = entry['tokensToday']
      if (
        (lastTriggeredAtMs !== null && typeof lastTriggeredAtMs !== 'number')
        || (dayKey !== null && typeof dayKey !== 'string')
        || typeof triggersToday !== 'number'
        || typeof tokensToday !== 'number'
      ) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `主动感知规则状态字段非法：${ruleId}`)
      }
      if (this.ruleState.has(ruleId)) {
        this.ruleState.set(ruleId, {
          lastTriggeredAtMs,
          dayKey,
          triggersToday,
          tokensToday,
        })
      }
    }
  }
}
