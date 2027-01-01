/**
 * Normalized LayerFS doctor diagnostics: core home health is separated from
 * optional provider availability. A missing Docker engine is a provider
 * warning (host mode remains usable), not a core health error.
 *
 * @module @deepseek-ai/dsh-agentos/layerfs/doctor
 */

import { isRecord } from '@deepseek-ai/dsh-agentos-core'

/** One normalized provider warning. */
export interface LayerFsDoctorWarning {
  readonly code: string
  readonly provider: string
  readonly message: string
}

/** One normalized core error. */
export interface LayerFsDoctorError {
  readonly code: string
  readonly message: string
}

/** Normalized doctor output attached to `layerfs_status`. */
export interface NormalizedLayerFsDoctor extends Record<string, unknown> {
  readonly ok: boolean
  readonly status: 'ok' | 'degraded' | 'error'
  readonly degraded: boolean
  readonly core: {
    readonly ok: boolean
    readonly status: 'ok' | 'error'
    readonly message: string
  }
  readonly warnings: readonly LayerFsDoctorWarning[]
  readonly errors: readonly LayerFsDoctorError[]
  readonly providers: {
    readonly host: { readonly available: boolean; readonly mode: 'local' }
    readonly docker: {
      readonly available: boolean
      readonly required: false
      readonly status: 'ok' | 'warning'
      readonly message?: string
    }
  }
  readonly message: string
}

const DOCKER_HINT = /docker(?:[ ._-]?(?:engine|daemon|socket|provider|machine))?|\/var\/run\/docker\.sock/iu

function stringOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isRecord(value)) {
    for (const key of ['message', 'reason', 'error', 'detail', 'text']) {
      if (typeof value[key] === 'string' && value[key] !== '') return value[key]
    }
  }
  return ''
}

function entryStatus(entry: Record<string, unknown>): 'ok' | 'warning' | 'error' | 'unknown' {
  let level: string | undefined
  for (const key of ['status', 'level', 'severity']) {
    const candidate = entry[key]
    if (typeof candidate === 'string') { level = candidate; break }
  }
  if (level !== undefined) {
    const lower = level.toLowerCase()
    if (['ok', 'pass', 'passed', 'ready', 'healthy', 'warn', 'warning', 'degraded'].includes(lower)) {
      return lower === 'warn' || lower === 'warning' || lower === 'degraded' ? 'warning' : 'ok'
    }
    if (['error', 'failed', 'fail', 'unhealthy', 'unavailable', 'missing'].includes(lower)) return 'error'
  }
  if (entry['ok'] === false) return 'error'
  return 'unknown'
}

function entryLabel(entry: Record<string, unknown>): string {
  const parts: string[] = []
  for (const key of ['id', 'name', 'check', 'provider', 'machine', 'kind', 'scope']) {
    const value = entry[key]
    if (typeof value === 'string' && value !== '') parts.push(value)
  }
  const message = stringOf(entry['message'] ?? entry['reason'] ?? entry['detail'] ?? entry['error'])
  if (message !== '') parts.push(message)
  return parts.join(' ')
}

function collectEntries(value: unknown, out: Record<string, unknown>[], seen: Set<unknown>): void {
  if (seen.has(value)) return
  if (Array.isArray(value)) {
    for (const item of value) collectEntries(item, out, seen)
    return
  }
  if (!isRecord(value)) return
  seen.add(value)
  const looksLikeCheck = entryStatus(value) !== 'unknown'
    || ['id', 'check', 'provider', 'machine'].some(key => typeof value[key] === 'string')
  if (looksLikeCheck && entryLabel(value) !== '') out.push(value)
  for (const [key, child] of Object.entries(value)) {
    if (key === 'id' || key === 'name' || key === 'status' || key === 'level' || key === 'severity'
      || key === 'ok' || key === 'message' || key === 'reason' || key === 'detail' || key === 'error') continue
    if (Array.isArray(child) || isRecord(child)) collectEntries(child, out, seen)
  }
}

function warningCode(message: string): string {
  if (/sock|connect|answer|unreachable|no such file|daemon/iu.test(message)) return 'docker-provider-unavailable'
  return 'docker-provider-degraded'
}

/**
 * Normalize raw `layerfs home doctor` output.
 *
 * @param raw - raw doctor JSON object (possibly returned alongside a non-zero exit).
 * @param options - home state and optional CLI invocation error.
 * @returns normalized diagnostics with core health separated from provider warnings.
 */
export function normalizeLayerFsDoctor(
  raw: Record<string, unknown>,
  options: { readonly homeReady?: boolean; readonly commandError?: { readonly message?: string } } = {},
): NormalizedLayerFsDoctor {
  const entries: Record<string, unknown>[] = []
  // The root object is an aggregate summary; its `ok` reflects failures already
  // reported by nested checks/machines/providers, so evaluate the children instead.
  const hasNestedDiagnostics = ['checks', 'machines', 'providers'].some((key) => {
    const value = raw[key]
    return Array.isArray(value) || isRecord(value)
  })
  if (hasNestedDiagnostics) {
    for (const [key, value] of Object.entries(raw)) {
      if (['id', 'name', 'ok', 'status', 'message', 'reason', 'error'].includes(key)) continue
      if (Array.isArray(value) || isRecord(value)) collectEntries(value, entries, new Set())
    }
  } else {
    collectEntries(raw, entries, new Set())
  }
  const warnings: LayerFsDoctorWarning[] = []
  const errors: LayerFsDoctorError[] = []
  const seenWarnings = new Set<string>()
  const seenErrors = new Set<string>()
  let dockerHealthy = false

  for (const entry of entries) {
    const status = entryStatus(entry)
    const label = entryLabel(entry)
    if (status === 'ok') {
      if (DOCKER_HINT.test(label)) dockerHealthy = true
      continue
    }
    if (status === 'unknown') continue
    const message = stringOf(entry['message'] ?? entry['reason'] ?? entry['detail'] ?? entry['error']) || label
    const isDocker = DOCKER_HINT.test(label)
    if (isDocker) {
      if (seenWarnings.has(message)) continue
      seenWarnings.add(message)
      warnings.push({ code: warningCode(message), provider: 'docker', message })
      continue
    }
    if (seenErrors.has(message)) continue
    seenErrors.add(message)
    errors.push({ code: typeof entry['code'] === 'string' ? entry['code'] : 'layerfs-core-error', message })
  }

  if (options.commandError !== undefined && errors.length === 0) {
    const message = options.commandError.message ?? 'layerfs home doctor failed'
    if (DOCKER_HINT.test(message)) {
      if (!warnings.some(item => item.provider === 'docker')) {
        warnings.push({ code: warningCode(message), provider: 'docker', message })
      }
    } else if (Object.keys(raw).length === 0) {
      errors.push({ code: 'layerfs-doctor-failed', message })
    }
  }

  const homeReady = options.homeReady !== false
  const coreOk = homeReady && errors.length === 0
  const dockerWarning = warnings.find(item => item.provider === 'docker')
  const dockerAvailable = dockerHealthy && dockerWarning === undefined
  let status: NormalizedLayerFsDoctor['status']
  if (!coreOk) status = 'error'
  else if (warnings.length > 0) status = 'degraded'
  else status = 'ok'
  let message: string
  if (status === 'ok') {
    message = 'host 模式与可选 provider 均可用'
  } else if (status === 'degraded') {
    const detail = dockerWarning === undefined ? '' : `：${dockerWarning.message}`
    message = `host 模式可用，容器/瓮城不可用${detail}`
  } else {
    const detail = errors[0] === undefined ? '' : `：${errors[0].message}`
    message = `核心 home/health 不可用${detail}`
  }

  return {
    ...raw,
    ok: coreOk,
    status,
    degraded: status === 'degraded',
    core: {
      ok: coreOk,
      status: coreOk ? 'ok' : 'error',
      message: coreOk ? 'home/health 正常' : message,
    },
    warnings,
    errors,
    providers: {
      host: { available: coreOk, mode: 'local' },
      docker: {
        available: dockerAvailable,
        required: false,
        status: dockerWarning === undefined ? 'ok' : 'warning',
        ...(dockerWarning === undefined ? {} : { message: dockerWarning.message }),
      },
    },
    message,
  }
}
