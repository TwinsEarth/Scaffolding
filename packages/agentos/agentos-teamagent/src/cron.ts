/**
 * Minimal deterministic 5-field cron parser/matcher used by TeamAgent schedules.
 * Fields: minute hour day-of-month month day-of-week (0-7, Sunday=0 or 7).
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/cron
 */

import { failTeam, requireText } from './errors.ts'

/** Parsed cron field set. */
export interface TeamCronFields {
  /** Original expression. */
  readonly expression: string
  /** Allowed minutes (0-59). */
  readonly minute: ReadonlySet<number>
  /** Allowed hours (0-23). */
  readonly hour: ReadonlySet<number>
  /** Allowed days of month (1-31). */
  readonly dayOfMonth: ReadonlySet<number>
  /** Allowed months (1-12). */
  readonly month: ReadonlySet<number>
  /** Allowed weekdays (0-6, Sunday=0). */
  readonly dayOfWeek: ReadonlySet<number>
  /** Whether day-of-month was explicitly restricted (not `*`). */
  readonly domRestricted: boolean
  /** Whether day-of-week was explicitly restricted (not `*`). */
  readonly dowRestricted: boolean
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
}
const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
}

function parseValue(raw: string, min: number, max: number, label: string, names?: Readonly<Record<string, number>>): number {
  const upper = raw.trim().toUpperCase()
  if (names !== undefined && names[upper] !== undefined) return names[upper]
  if (!/^\d+$/u.test(upper)) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段值无效：${raw}`)
  const value = Number.parseInt(upper, 10)
  if (!Number.isInteger(value) || value < min || value > max) {
    failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段超出范围 ${min}-${max}：${raw}`)
  }
  return value
}

function parseField(raw: string, min: number, max: number, label: string, names?: Readonly<Record<string, number>>): Set<number> {
  const field = raw.trim()
  if (field.length === 0) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段为空`)
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const token = part.trim()
    if (token.length === 0) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段包含空项`)
    const [rangePart, stepPart] = token.split('/')
    if (rangePart === undefined || rangePart.length === 0) {
      failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段无效：${token}`)
    }
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/u.test(stepPart)) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 步长无效：${token}`)
      step = Number.parseInt(stepPart, 10)
      if (!Number.isInteger(step) || step < 1) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 步长必须为正整数：${token}`)
    }
    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2 || bounds[0] === undefined || bounds[1] === undefined) {
        failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 范围无效：${token}`)
      }
      start = parseValue(bounds[0], min, max, label, names)
      end = parseValue(bounds[1], min, max, label, names)
      if (end < start) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 范围结束小于开始：${token}`)
    } else {
      start = parseValue(rangePart, min, max, label, names)
      end = stepPart === undefined ? start : max
    }
    for (let value = start; value <= end; value += step) {
      values.add(value)
    }
  }
  if (values.size === 0) failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron ${label} 字段没有有效取值：${field}`)
  return values
}

/**
 * Parse and validate a 5-field cron expression.
 * @param expression - cron expression (`minute hour day month weekday`).
 * @returns parsed fields.
 */
export function parseTeamCron(expression: string): TeamCronFields {
  const text = requireText(expression, 'schedule.cron', 'AGENTOS_TEAMAGENT_SCHEDULE_INVALID').trim()
  const parts = text.split(/\s+/u)
  if (parts.length !== 5) {
    failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron 表达式必须为 5 个字段：${text}`)
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts
  if (minuteRaw === undefined || hourRaw === undefined || domRaw === undefined || monthRaw === undefined || dowRaw === undefined) {
    failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron 表达式字段不足：${text}`)
  }
  const minute = parseField(minuteRaw, 0, 59, 'minute')
  const hour = parseField(hourRaw, 0, 23, 'hour')
  const dayOfMonth = parseField(domRaw, 1, 31, 'day-of-month')
  const month = parseField(monthRaw, 1, 12, 'month', MONTH_NAMES)
  const parsedDow = parseField(dowRaw, 0, 7, 'day-of-week', DOW_NAMES)
  const dayOfWeek = new Set<number>()
  for (const value of parsedDow) dayOfWeek.add(value === 7 ? 0 : value)
  return {
    expression: text,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domRestricted: domRaw.trim() !== '*',
    dowRestricted: dowRaw.trim() !== '*',
  }
}

/**
 * Test whether a timestamp matches a cron expression in a fixed UTC offset.
 * @param cron - parsed fields or expression.
 * @param timestampMs - epoch milliseconds.
 * @param offsetMinutes - fixed offset minutes from UTC (e.g. +480 for Asia/Shanghai).
 * @returns true when the local wall-clock minute matches.
 */
export function matchesTeamCron(cron: TeamCronFields | string, timestampMs: number, offsetMinutes = 0): boolean {
  const fields = typeof cron === 'string' ? parseTeamCron(cron) : cron
  const local = new Date(timestampMs + offsetMinutes * 60_000)
  if (!fields.minute.has(local.getUTCMinutes())) return false
  if (!fields.hour.has(local.getUTCHours())) return false
  if (!fields.month.has(local.getUTCMonth() + 1)) return false
  const domMatch = fields.dayOfMonth.has(local.getUTCDate())
  const dowMatch = fields.dayOfWeek.has(local.getUTCDay())
  if (fields.domRestricted && fields.dowRestricted) return domMatch || dowMatch
  if (fields.domRestricted) return domMatch
  if (fields.dowRestricted) return dowMatch
  return true
}

/**
 * Compute the next matching minute boundary at or after `fromMs + 1 minute`.
 * @param cron - parsed fields or expression.
 * @param fromMs - starting epoch milliseconds.
 * @param offsetMinutes - fixed offset minutes from UTC.
 * @returns next matching epoch milliseconds.
 */
export function nextTeamCronMatch(cron: TeamCronFields | string, fromMs: number, offsetMinutes = 0): number {
  const fields = typeof cron === 'string' ? parseTeamCron(cron) : cron
  const maxMinutes = 366 * 24 * 60
  let cursor = Math.floor(fromMs / 60_000) * 60_000 + 60_000
  for (let index = 0; index < maxMinutes; index += 1) {
    if (matchesTeamCron(fields, cursor, offsetMinutes)) return cursor
    cursor += 60_000
  }
  failTeam('AGENTOS_TEAMAGENT_SCHEDULE_INVALID', `cron 表达式在一年内没有匹配时间：${fields.expression}`)
}
