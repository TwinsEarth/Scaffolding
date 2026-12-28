/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-misused-spread, typescript/no-unnecessary-boolean-literal-compare -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unnecessary-type-assertion -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DSH mode transaction contract — v2.1.0.
//
// This module is the single source of truth for:
//   * the three user-visible modes and the six transaction phases;
//   * which phase transitions are legal (and which are not);
//   * the stable error-code catalogue exposed to the UI;
//   * the intent schema accepted from the renderer.
//
// It is deliberately free of Electron, fs and child_process imports so the
// contract can be executed by plain Node tests and reused by main-process code
// without dragging runtime dependencies in.
//
// Design rules (see docs/DSH-MODE-V2.0.0-WHITEPAPER.md):
//   1. The renderer may only send a mode enum plus a request id. It may never
//      send a PID, an executable path or an arbitrary helper command.
//   2. `accepted` means "legally received and queued", never "already applied".
//   3. A phase may only move along the declared edges; everything else is an
//      `illegal-transition` and must be rejected before any side effect.

export const MODE_CONTRACT_VERSION = '2.1.0'

export const MODE_IDS = Object.freeze(['standard', 'performance', 'hibernate'] as const)
export type ModeId = (typeof MODE_IDS)[number]

export const MODE_PHASES = Object.freeze([
  'idle',
  'accepted',
  'applying',
  'active',
  'rolling_back',
  'degraded',
] as const)
export type ModePhase = (typeof MODE_PHASES)[number]

export const MODE_EVENTS = Object.freeze([
  'accept',
  'start',
  'commit',
  'fail',
  'cancel',
  'compensated',
  'residual',
  'recover',
  'reset',
] as const)
export type ModeEvent = (typeof MODE_EVENTS)[number]

/**
 * Legal phase edges. An absent edge is illegal by construction, so adding a
 * new transition requires editing this table (and its tests) explicitly.
 */
const TRANSITIONS: Record<ModePhase, Partial<Record<ModeEvent, ModePhase>>> = Object.freeze({
  idle: Object.freeze({ accept: 'accepted' }),
  accepted: Object.freeze({ start: 'applying', cancel: 'idle' }),
  applying: Object.freeze({ commit: 'active', fail: 'rolling_back', cancel: 'rolling_back' }),
  active: Object.freeze({ fail: 'rolling_back', cancel: 'rolling_back' }),
  rolling_back: Object.freeze({ compensated: 'idle', residual: 'degraded' }),
  degraded: Object.freeze({ recover: 'idle', reset: 'idle' }),
})

export type TransitionResult =
  | { readonly ok: true; readonly from: ModePhase; readonly event: ModeEvent; readonly phase: ModePhase }
  | { readonly ok: false; readonly code: 'illegal-transition'; readonly from: ModePhase; readonly event: ModeEvent }

/** Pure transition reducer. Never mutates its input, never performs I/O. */
export function advancePhase(phase: ModePhase, event: ModeEvent): TransitionResult {
  const row = TRANSITIONS[phase]
  const next = row ? row[event] : undefined
  if (!next) return { ok: false, code: 'illegal-transition', from: phase, event }
  return { ok: true, from: phase, event, phase: next }
}

export function isModeId(value: unknown): value is ModeId {
  return typeof value === 'string' && (MODE_IDS as readonly string[]).includes(value)
}

export function isModePhase(value: unknown): value is ModePhase {
  return typeof value === 'string' && (MODE_PHASES as readonly string[]).includes(value)
}

/** A transaction is only settled in these phases. */
export function isSettledPhase(phase: ModePhase): boolean {
  return phase === 'idle' || phase === 'active' || phase === 'degraded'
}

/**
 * Phase names persisted by the schema-1 state file in v1.5.x. New phases are
 * mapped down so an older reader cannot misread `active` as "still applying".
 */
export function toLegacyPhase(phase: ModePhase): 'idle' | 'applying' | 'degraded' {
  switch (phase) {
    case 'idle':
    case 'active':
      return 'idle'
    case 'accepted':
    case 'applying':
    case 'rolling_back':
      return 'applying'
    case 'degraded':
      return 'degraded'
  }
}

export type ModeErrorCategory =
  | 'validation'
  | 'capability'
  | 'conflict'
  | 'authorization'
  | 'security'
  | 'policy'
  | 'recovery'
  | 'execution'
  | 'internal'

export interface ModeErrorSpec {
  readonly category: ModeErrorCategory
  /** True only when the same request may succeed on a plain retry. */
  readonly retryable: boolean
  readonly message: string
}

/**
 * Stable error codes. The UI maps codes, never free-form text, and the same
 * code must mean the same thing on Windows and macOS.
 */
export const MODE_ERRORS: Readonly<Record<string, ModeErrorSpec>> = Object.freeze({
  'invalid-mode': { category: 'validation', retryable: false, message: '模式值无效' },
  'invalid-request': { category: 'validation', retryable: false, message: '请求格式无效' },
  'unsupported-platform': { category: 'capability', retryable: false, message: '当前平台不支持模式切换' },
  'mother-only': { category: 'capability', retryable: false, message: '仅母体实例可切换模式' },
  'helper-unavailable': { category: 'capability', retryable: false, message: '模式助手不可用' },
  'operation-in-progress': { category: 'conflict', retryable: true, message: '已有模式切换正在进行' },
  'administrator-required': { category: 'authorization', retryable: false, message: '该操作需要管理员授权' },
  'uac-cancelled': { category: 'authorization', retryable: true, message: '未获得授权，模式未改变' },
  'broker-unavailable': { category: 'capability', retryable: true, message: '权限代理未就绪' },
  'broker-protocol-rejected': { category: 'security', retryable: false, message: '权限代理拒绝了请求' },
  'policy-rejected': { category: 'policy', retryable: false, message: '目标应用不在允许范围内' },
  'journal-unreadable': { category: 'recovery', retryable: false, message: '恢复日志损坏，需人工处理' },
  'state-unreadable': { category: 'recovery', retryable: false, message: '状态文件损坏，已回到标准模式' },
  'accepted-timeout': { category: 'execution', retryable: true, message: '受理超时，请重试' },
  'execution-timeout': { category: 'execution', retryable: true, message: '执行超时，已尝试恢复' },
  cancelled: { category: 'execution', retryable: true, message: '操作已取消' },
  'compensation-incomplete': { category: 'recovery', retryable: false, message: '部分设置未能恢复' },
  'internal-error': { category: 'internal', retryable: false, message: '内部错误' },
  'illegal-transition': { category: 'internal', retryable: false, message: '状态迁移非法' },
  'request-conflict': { category: 'request', retryable: false, message: '同一请求编号已用于其他模式' },
  'queue-full': { category: 'request', retryable: true, message: '等待队列已满，请稍后再试' },
})

export function describeModeError(code: string): ModeErrorSpec | null {
  return Object.prototype.hasOwnProperty.call(MODE_ERRORS, code) ? MODE_ERRORS[code] : null
}

/** Fields that must never arrive from the renderer. Explicit for auditing. */
export const FORBIDDEN_INTENT_FIELDS = Object.freeze([
  'pid',
  'pids',
  'process',
  'processes',
  'path',
  'executable',
  'image',
  'command',
  'args',
  'api',
  'method',
  'startTicks',
])

export const MODE_INTENT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://weng.local/schema/mode-intent-2.1.0.json',
  title: 'WengModeIntent',
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'requestId'],
  properties: Object.freeze({
    mode: Object.freeze({ type: 'string', enum: Object.freeze([...MODE_IDS]) }),
    requestId: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9_-]+$',
    }),
  }),
})

export interface ModeIntent {
  readonly mode: ModeId
  readonly requestId: string
}

export interface ValidationIssue {
  readonly field: string
  readonly rule: string
}

export type SchemaValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

type JsonSchema = Record<string, unknown>

function schemaTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Minimal JSON-Schema evaluator covering exactly the keywords used by
 * MODE_INTENT_SCHEMA. Keeping the schema executable prevents documentation and
 * runtime validation from drifting apart.
 */
export function validateAgainstSchema(schema: JsonSchema, value: unknown, at = '$'): SchemaValidation {
  const issues: ValidationIssue[] = []
  const expected = schema.type
  if (typeof expected === 'string' && schemaTypeOf(value) !== expected) {
    return { ok: false, issues: [{ field: at, rule: `type:${expected}` }] }
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum as readonly unknown[]
    if (!allowed.includes(value)) issues.push({ field: at, rule: 'enum' })
  }

  if (typeof value === 'string') {
    const length = [...value].length
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      issues.push({ field: at, rule: 'minLength' })
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      issues.push({ field: at, rule: 'maxLength' })
    }
    if (typeof schema.pattern === 'string') {
      let matched = true
      try {
        matched = new RegExp(schema.pattern, 'u').test(value)
      } catch {
        matched = false
      }
      if (!matched) issues.push({ field: at, rule: 'pattern' })
    }
  }

  if (schemaTypeOf(value) === 'object') {
    const record = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>
    const required = Array.isArray(schema.required) ? (schema.required as readonly string[]) : []
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        issues.push({ field: `${at}.${key}`, rule: 'required' })
      }
    }
    for (const [key, item] of Object.entries(record)) {
      const childSchema = properties[key]
      if (!childSchema) {
        if (schema.additionalProperties === false) issues.push({ field: `${at}.${key}`, rule: 'additionalProperties' })
        continue
      }
      const nested = validateAgainstSchema(childSchema, item, `${at}.${key}`)
      if (!nested.ok) issues.push(...nested.issues)
    }
  }

  return issues.length ? { ok: false, issues } : { ok: true }
}

export type IntentParseResult =
  | { readonly ok: true; readonly intent: ModeIntent }
  | { readonly ok: false; readonly code: 'invalid-mode' | 'invalid-request'; readonly issues: readonly ValidationIssue[] }

/**
 * Validate an untrusted renderer payload. Returns a frozen copy on success so
 * callers cannot smuggle extra fields past validation by mutating the object.
 */
export function parseModeIntent(payload: unknown): IntentParseResult {
  const validation = validateAgainstSchema(MODE_INTENT_SCHEMA as JsonSchema, payload)
  if (!validation.ok) {
    const modeIssue = validation.issues.some(issue => issue.field === '$.mode' && issue.rule === 'enum')
    return { ok: false, code: modeIssue ? 'invalid-mode' : 'invalid-request', issues: validation.issues }
  }
  const record = payload as Record<string, unknown>
  return { ok: true, intent: Object.freeze({ mode: record.mode as ModeId, requestId: String(record.requestId) }) }
}

/** Detect attempts to smuggle process identity through the intent channel. */
export function forbiddenIntentFields(payload: unknown): readonly string[] {
  if (schemaTypeOf(payload) !== 'object') return []
  const record = payload as Record<string, unknown>
  return FORBIDDEN_INTENT_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(record, field))
}

export interface AcceptedEnvelope {
  readonly ok: true
  readonly accepted: true
  readonly contractVersion: string
  readonly operationId: string
  readonly requestId: string
  readonly mode: ModeId
  readonly phase: 'applying'
  /** True when the operation was accepted into the batch queue (v2.1.2). */
  readonly queued?: boolean
  /** 1-based queue position when `queued` is true. */
  readonly position?: number
}

/** Build the ≤1s acknowledgement. `accepted` never implies the mode changed. */
export function acceptedEnvelope(input: {
  operationId: string
  requestId: string
  mode: ModeId
  queued?: boolean
  position?: number
}): AcceptedEnvelope {
  if (!input.operationId) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('operationId-required')
  if (!input.requestId) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('requestId-required')
  if (!isModeId(input.mode)) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('invalid-mode')
  const queued = input.queued === true
  return Object.freeze({
    ok: true,
    accepted: true,
    contractVersion: MODE_CONTRACT_VERSION,
    operationId: input.operationId,
    requestId: input.requestId,
    mode: input.mode,
    phase: 'applying',
    ...(queued ? { queued: true, position: Math.max(1, Math.floor(Number(input.position) || 1)) } : {}),
  })
}

export interface ProgressEnvelope {
  readonly contractVersion: string
  readonly operationId: string
  readonly phase: ModePhase
  readonly done: number
  readonly total: number
  readonly cancelled: boolean
}

/** Clamp progress so the UI can never render 120% or a negative count. */
export function progressEnvelope(input: {
  operationId: string
  phase: ModePhase
  done: number
  total: number
  cancelled?: boolean
}): ProgressEnvelope {
  const total = Number.isFinite(input.total) ? Math.max(0, Math.trunc(input.total)) : 0
  const rawDone = Number.isFinite(input.done) ? Math.trunc(input.done) : 0
  const done = Math.min(Math.max(0, rawDone), total)
  return Object.freeze({
    contractVersion: MODE_CONTRACT_VERSION,
    operationId: input.operationId,
    phase: input.phase,
    done,
    total,
    cancelled: input.cancelled === true,
  })
}

export interface ResultEnvelope {
  readonly contractVersion: string
  readonly operationId: string
  readonly ok: boolean
  readonly mode: ModeId
  readonly phase: ModePhase
  readonly code: string | null
  readonly message: string | null
  readonly retryable: boolean
}

/** Terminal result. Unknown codes are normalised to `internal-error`. */
export function resultEnvelope(input: {
  operationId: string
  ok: boolean
  mode: ModeId
  phase: ModePhase
  code?: string | null
}): ResultEnvelope {
  const code = input.code ?? null
  const spec = code ? describeModeError(code) : null
  const normalised = code && !spec ? 'internal-error' : code
  const finalSpec = normalised ? describeModeError(normalised) : null
  return Object.freeze({
    contractVersion: MODE_CONTRACT_VERSION,
    operationId: input.operationId,
    ok: input.ok === true && finalSpec === null,
    mode: input.mode,
    phase: input.phase,
    code: finalSpec ? normalised : null,
    message: finalSpec ? finalSpec.message : null,
    retryable: finalSpec ? finalSpec.retryable : false,
  })
}
