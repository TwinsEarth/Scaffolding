/**
 * Model router 2.0 and all-session cost ledger (v3.4.8 Beta P1-3).
 *
 * Wraps existing LLM adapters without replacing them. User-explicit routes always win.
 * Fallback/circuit breaking happens only on provider error, rate limit, quota exhaustion,
 * or failed health checks. Every route decision and every successful call's usage is
 * recorded in an explainable event stream and a durable ledger covering all sessions.
 * @module @deepseek-ai/dsh-model-router
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'

/**
 * Provider and model identifiers naming one route.
 */
export interface RouteRef {
  /** Provider adapter identifier, e.g. `deepseek`. */
  readonly provider: string
  /** Provider-specific model identifier. */
  readonly model: string
}

/**
 * Routable model candidate with capability, cost, and latency limits.
 */
export interface ModelCandidate extends RouteRef {
  /** Advertised capabilities, e.g. `vision`, `tools`, `reasoning`, `long-context`. */
  capabilities: string[]
  /** Model context window in tokens. */
  contextWindow: number
  /** Input price in USD per million tokens. */
  inputUsdPerMillion: number
  /** Output price in USD per million tokens. */
  outputUsdPerMillion: number
  /** Expected latency in milliseconds. */
  latencyMs: number
  /** Optional tags such as `cheap`, `auxiliary`, `safe`. */
  tags?: readonly string[]
}

/**
 * Constraints used to filter candidate routes.
 */
export interface RouteConstraints {
  readonly capabilities?: readonly string[]
  readonly minContextTokens?: number
  readonly maxInputUsdPerMillion?: number
  readonly maxOutputUsdPerMillion?: number
  readonly maxLatencyMs?: number
  readonly auxiliary?: boolean
  readonly exclude?: readonly RouteRef[]
}

/**
 * Configuration for the model router service.
 */
export interface ModelRouterConfig {
  /** Directory for decision and cost ledger JSONL files; defaults under `.scaffold/model-router`. */
  dataDir?: string
  /** Candidate routes used when no user-explicit route is supplied. */
  routes?: ModelCandidate[]
  /** Ordered fallback routes used after a retryable provider failure. */
  fallbacks?: RouteRef[]
  /** Consecutive retryable failures that open a route circuit (default 3). */
  failureThreshold?: number
  /** Milliseconds an open circuit rejects a route before allowing recovery (default 60000). */
  cooldownMs?: number
  /** Fallback failure codes in addition to the built-in rate-limit/quota/5xx set. */
  fallbackCodes?: string[]
}

interface ResolvedModelRouterConfig {
  dataDir: string
  routes: ModelCandidate[]
  fallbacks: RouteRef[]
  failureThreshold: number
  cooldownMs: number
  fallbackCodes: string[]
}

/**
 * Explainable routing decision recorded for one request.
 */
export interface RouteDecision {
  readonly id: string
  readonly at: string
  readonly sessionId?: string
  readonly purpose?: string
  readonly kind: 'selection' | 'fallback' | 'circuit-open'
  readonly explicit: boolean
  readonly primary: RouteRef
  readonly chosen: RouteRef
  readonly reason: string
  readonly failedRoute?: RouteRef
  readonly failureCode?: string
  readonly constraints?: RouteConstraints
  readonly candidates?: readonly RouteRef[]
}

/**
 * Priced token-usage entry for one model call.
 */
export interface CostLedgerEntry {
  readonly id: string
  readonly at: string
  readonly decisionId?: string
  readonly sessionId?: string
  readonly purpose?: string
  readonly provider: string
  readonly model: string
  readonly usage: TokenUsage
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
  readonly costUsd: number
  readonly outcome: 'success' | 'error'
  readonly failureCode?: string
}

/**
 * Error raised when model routing fails closed.
 */
export class ModelRoutingError extends HarnessError {
  constructor(message: string, code = 'NO_ROUTE') { super(message, code); this.name = 'ModelRoutingError' }
}

interface CircuitState { failures: number; openUntil: number }

declare module '@deepseek-ai/cordis' {
  interface Context { modelRouter: ModelRouterService }
  interface Events {
    /** Emitted for every route selection, fallback, or circuit-open decision. @mode emit
     * @param decision - The recorded routing decision.
     */
    'model-router/decision'(decision: RouteDecision): void
    /** Emitted after every model call's usage is priced; covers every session. @mode emit
     * @param entry - The priced cost ledger entry.
     */
    'model-router/cost'(entry: CostLedgerEntry): void
  }
}

function routeKey(route: RouteRef): string { return `${route.provider}/${route.model}` }
function routeOf(options: GenerateOptions): RouteRef { return { provider: options.provider, model: options.model } }
function sameRoute(left: RouteRef | undefined, right: RouteRef): boolean {
  return left !== undefined && left.provider === right.provider && left.model === right.model
}
function normalizeUsage(usage: TokenUsage): TokenUsage { return { ...usage } }

const FALLBACK_CODES = new Set([
  'RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'AUTH', 'SERVER', 'TIMEOUT',
  'TRANSPORT', 'STREAM_CLOSED', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'DISCOVERY_FAILED', 'DISCOVERY_UNSUPPORTED',
])

/**
 * ModelRouterService service (see package README for the full contract).
 */
export class ModelRouterService extends Service {
  static inject = ['llm']

  static Config: z<ModelRouterConfig, ResolvedModelRouterConfig> = z.object({
    dataDir: z.string().default(''),
    routes: z.array(z.object({
      provider: z.string(), model: z.string(), capabilities: z.array(z.string()).default([]),
      contextWindow: z.number(), inputUsdPerMillion: z.number().default(0),
      outputUsdPerMillion: z.number().default(0), latencyMs: z.number().default(0),
    })).default([]),
    fallbacks: z.array(z.object({ provider: z.string(), model: z.string() })).default([]),
    failureThreshold: z.number().default(3),
    cooldownMs: z.number().default(60_000),
    fallbackCodes: z.array(z.string()).default([]),
  })

  /**
   * Directory holding decision events and the cost ledger.
   */
  readonly dataDir: string
  private readonly config: ModelRouterConfig
  private readonly circuits = new Map<string, CircuitState>()
  private readonly health = new Map<string, boolean>()
  private readonly rerouted = new WeakSet<GenerateOptions>()
  private readonly decisionLog: RouteDecision[] = []
  private readonly costLog: CostLedgerEntry[] = []
  private seq = 0

  constructor(ctx: Context, config: ModelRouterConfig = {}) {
    super(ctx, 'modelRouter')
    this.config = config
    this.dataDir = resolve(config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : join(process.cwd(), '.scaffold', 'model-router'))
    mkdirSync(this.dataDir, { recursive: true })
    this.loadExisting()
    ctx.on('llm/stream', (options, next) => this.wrapStream(options, next), { prepend: true })
  }

  private loadExisting(): void {
    for (const [file, list] of [['decisions.jsonl', this.decisionLog], ['costs.jsonl', this.costLog]] as const) {
      const path = join(this.dataDir, file)
      if (!existsSync(path)) continue
      try {
        for (const line of readFileSync(path, 'utf8').split('\n')) {
          if (line.trim() === '') continue
          ;(list as unknown[]).push(JSON.parse(line))
        }
      } catch (_invalidExistingLog) { /* Keep valid in-memory entries; malformed lines only drop their own log data. */ }
    }
    this.seq = this.decisionLog.length + this.costLog.length
  }

  private append(file: string, value: unknown): void {
    try { appendFileSync(join(this.dataDir, file), `${JSON.stringify(value)}\n`, 'utf8') } catch (_telemetryAppendFailed) { /* Telemetry must not break model calls. */ }
  }

  /**
   * Mark or clear an external health check for one route.
   * @param route - route parameter.
   * @param healthy - healthy parameter.
   */
  setRouteHealth(route: RouteRef, healthy: boolean): void {
    this.health.set(routeKey(route), healthy)
    if (healthy) this.circuits.delete(routeKey(route))
  }

  /**
   * Whether a route may be called now (not explicitly unhealthy, circuit closed or cooled down).
   * @param route - route parameter.
   * @returns The method result.
   */
  isHealthy(route: RouteRef): boolean {
    if (this.health.get(routeKey(route)) === false) return false
    const circuit = this.circuits.get(routeKey(route))
    if (circuit === undefined || circuit.openUntil === 0) return true
    if (Date.now() >= circuit.openUntil) { this.circuits.delete(routeKey(route)); return true }
    return false
  }

  private record(decision: Omit<RouteDecision, 'id' | 'at'>): RouteDecision {
    const full: RouteDecision = { ...decision, id: `mr-${++this.seq}`, at: new Date().toISOString() }
    this.decisionLog.push(full)
    if (this.decisionLog.length > 2000) this.decisionLog.splice(0, this.decisionLog.length - 2000)
    this.append('decisions.jsonl', full)
    this.ctx.emit('model-router/decision', full)
    return full
  }

  private priceOf(route: RouteRef): { input: number; output: number } {
    const candidate = this.config.routes?.find(item => sameRoute(item, route))
    return { input: candidate?.inputUsdPerMillion ?? 0, output: candidate?.outputUsdPerMillion ?? 0 }
  }

  private recordCost(entry: Omit<CostLedgerEntry, 'id' | 'at' | 'costUsd' | 'inputUsdPerMillion' | 'outputUsdPerMillion' | 'provider' | 'model'> & { route: RouteRef }): CostLedgerEntry {
    const price = this.priceOf(entry.route)
    const inputTokens = entry.usage.inputTokens + (entry.usage.cacheReadTokens ?? 0) + (entry.usage.cacheWriteTokens ?? 0)
    const input = inputTokens * price.input / 1_000_000
    const output = entry.usage.outputTokens * price.output / 1_000_000
    const { route, ...rest } = entry
    const full: CostLedgerEntry = {
      ...rest, id: `cost-${++this.seq}`, at: new Date().toISOString(), provider: route.provider, model: route.model,
      inputUsdPerMillion: price.input, outputUsdPerMillion: price.output, costUsd: Number((input + output).toFixed(9)),
    }
    this.costLog.push(full)
    this.append('costs.jsonl', full)
    this.ctx.emit('model-router/cost', full)
    return full
  }

  private meets(route: ModelCandidate, constraints: RouteConstraints): boolean {
    if ((constraints.exclude ?? []).some(ex => sameRoute(ex, route))) return false
    const caps = constraints.capabilities ?? []
    if (caps.length > 0 && !caps.every(cap => route.capabilities.includes(cap))) return false
    if (constraints.minContextTokens !== undefined && route.contextWindow < constraints.minContextTokens) return false
    if (constraints.maxInputUsdPerMillion !== undefined && route.inputUsdPerMillion > constraints.maxInputUsdPerMillion) return false
    if (constraints.maxOutputUsdPerMillion !== undefined && route.outputUsdPerMillion > constraints.maxOutputUsdPerMillion) return false
    if (constraints.maxLatencyMs !== undefined && route.latencyMs > constraints.maxLatencyMs) return false
    return true
  }

  /**
   * Choose a route. An explicit provider/model always wins; otherwise candidates are filtered by
   * capability/context/cost/latency constraints, and auxiliary tasks prefer the cheapest route.
   * @param request - explicit route, constraints, and optional primary fallback route.
   * @returns the selected route and its explainable decision.
   */
  resolveRoute(request: {
    readonly provider?: string
    readonly model?: string
    readonly primary?: RouteRef
    readonly constraints?: RouteConstraints
    readonly purpose?: string
    readonly sessionId?: string
    readonly auxiliary?: boolean
  }): { readonly route: RouteRef; readonly decision: RouteDecision } {
    const primary = request.provider !== undefined && request.model !== undefined
      ? { provider: request.provider, model: request.model }
      : request.primary ?? this.config.routes?.[0]
    if (primary === undefined) throw new ModelRoutingError('No explicit or configured model route is available.', 'NO_ROUTE')
    const explicit = request.provider !== undefined && request.model !== undefined
    const constraints: RouteConstraints = { ...(request.constraints ?? {}), ...(request.auxiliary === true ? { auxiliary: true } : {}) }
    if (explicit) {
      const decision = this.record({ kind: 'selection', explicit: true, primary, chosen: primary, reason: 'explicit-user-selection', ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.purpose ? { purpose: request.purpose } : {}), ...(Object.keys(constraints).length ? { constraints } : {}) })
      return { route: primary, decision }
    }
    const candidates = (this.config.routes ?? []).filter(route => this.meets(route, constraints))
    if (candidates.length === 0) throw new ModelRoutingError('No configured route satisfies the requested constraints.', 'NO_ROUTE')
    const scored = [...candidates].sort((left, right) => {
      const lc = left.inputUsdPerMillion + left.outputUsdPerMillion
      const rc = right.inputUsdPerMillion + right.outputUsdPerMillion
      if (lc !== rc) return lc - rc
      return left.latencyMs - right.latencyMs
    })
    const chosen = scored[0]
    if (chosen === undefined) throw new ModelRoutingError('No configured route satisfies the requested constraints.', 'NO_ROUTE')
    const reason = constraints.auxiliary === true ? 'auxiliary-cheapest-eligible-route' : 'constraints-eligible-route'
    const decision = this.record({
      kind: 'selection', explicit: false, primary, chosen: { provider: chosen.provider, model: chosen.model }, reason,
      candidates: candidates.map(item => ({ provider: item.provider, model: item.model })),
      ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.purpose ? { purpose: request.purpose } : {}),
      constraints,
    })
    return { route: { provider: chosen.provider, model: chosen.model }, decision }
  }

  /**
   * Select the cheapest eligible route for auxiliary work (compaction, titles, memory extraction).
   * @param purpose - purpose parameter.
   * @param primary - primary parameter.
   * @param constraints - constraints parameter.
   * @returns The method result.
   */
  selectAuxiliary(purpose: string, primary?: RouteRef, constraints: RouteConstraints = {}): RouteRef {
    if ((this.config.routes ?? []).length === 0) {
      if (primary !== undefined) return primary
      throw new ModelRoutingError('No auxiliary route configured.', 'NO_ROUTE')
    }
    return this.resolveRoute({ ...(primary === undefined ? {} : { primary }), constraints, purpose, auxiliary: true }).route
  }

  private fallbackable(code: string): boolean {
    if (FALLBACK_CODES.has(code)) return true
    if ((this.config.fallbackCodes ?? []).includes(code)) return true
    if (/^HTTP_(?:429|5\d\d)$/u.test(code)) return true
    return false
  }

  private recordFailure(route: RouteRef): void {
    const key = routeKey(route)
    const state = this.circuits.get(key) ?? { failures: 0, openUntil: 0 }
    state.failures += 1
    if (state.failures >= Math.max(1, this.config.failureThreshold ?? 3)) {
      state.openUntil = Date.now() + Math.max(1, this.config.cooldownMs ?? 60_000)
    }
    this.circuits.set(key, state)
  }

  private recordSuccess(route: RouteRef): void {
    this.circuits.delete(routeKey(route))
    if (this.health.get(routeKey(route)) === false) this.health.set(routeKey(route), true)
  }

  private fallbackCandidates(exclude: readonly RouteRef[]): RouteRef[] {
    return (this.config.fallbacks ?? []).filter(candidate => !exclude.some(used => sameRoute(used, candidate)))
  }

  private async * wrapStream(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (this.rerouted.has(options)) { yield* next(); return }
    const primary = routeOf(options)
    const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    const purpose = options.purpose as string | undefined
    const baseDecision = (kind: RouteDecision['kind'], chosen: RouteRef, reason: string, extra: Partial<RouteDecision> = {}) =>
      this.record({
        kind, explicit: true, primary, chosen, reason,
        ...(sessionId ? { sessionId } : {}), ...(purpose ? { purpose } : {}), ...extra,
      })

    let current = primary
    let currentDecision = baseDecision('selection', primary, 'explicit-user-selection')
    let useNext = true
    if (!this.isHealthy(primary)) {
      const fallback = this.fallbackCandidates([primary]).find(route => this.isHealthy(route))
      if (fallback !== undefined) {
        current = fallback
        currentDecision = baseDecision('circuit-open', fallback, `primary ${routeKey(primary)} is unhealthy or circuit-open`, { failedRoute: primary, failureCode: 'CIRCUIT_OPEN' })
        useNext = false
      }
    }

    const tried: RouteRef[] = []
    let lastErrorFinish: StreamChunk | undefined
    while (true) {
      tried.push(current)
      const iterator = useNext ? next() : this.ctx.llm.stream(this.markRerouted(options, current))
      let visible = false
      let usage: TokenUsage | undefined
      let failure: { code: string; message: string } | undefined
      for await (const chunk of iterator) {
        if (chunk.type === 'usage') {
          usage = normalizeUsage(chunk.usage)
          yield chunk
          continue
        }
        if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          failure = { code: chunk.reason.failure.code, message: chunk.reason.failure.message }
          lastErrorFinish = chunk
          break
        }
        if (chunk.type === 'finish' && chunk.reason.kind === 'aborted') {
          yield chunk
          return
        }
        if (chunk.type !== 'finish') visible = true
        yield chunk
      }
      if (failure === undefined) {
        if (usage !== undefined) {
          this.recordCost({ decisionId: currentDecision.id, ...(sessionId ? { sessionId } : {}), ...(purpose ? { purpose } : {}), route: current, usage, outcome: 'success' })
        }
        this.recordSuccess(current)
        return
      }
      if (usage !== undefined) {
        this.recordCost({ decisionId: currentDecision.id, ...(sessionId ? { sessionId } : {}), ...(purpose ? { purpose } : {}), route: current, usage, outcome: 'error', failureCode: failure.code })
      }
      this.recordFailure(current)
      if (visible || !this.fallbackable(failure.code)) {
        if (lastErrorFinish !== undefined) yield lastErrorFinish
        return
      }
      const fallback = this.fallbackCandidates(tried).find(route => this.isHealthy(route))
      if (fallback === undefined) {
        if (lastErrorFinish !== undefined) yield lastErrorFinish
        return
      }
      current = fallback
      useNext = false
      currentDecision = baseDecision('fallback', fallback, `fallback after ${routeKey(primary)} failure ${failure.code}`, { failedRoute: primary, failureCode: failure.code })
    }
  }

  private markRerouted(options: GenerateOptions, route: RouteRef): GenerateOptions {
    const copies = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
      if (value === null || typeof value !== 'object') return value
      const existing = seen.get(value)
      if (existing !== undefined) return existing
      if (Array.isArray(value)) {
        const copy: unknown[] = []
        seen.set(value, copy)
        for (const item of value) copy.push(copies(item, seen))
        return copy
      }
      const proto: unknown = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) return value
      const copy: Record<string, unknown> = {}
      seen.set(value, copy)
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) copy[key] = copies(item, seen)
      return copy
    }
    const cloned = copies(options, new WeakMap()) as GenerateOptions
    cloned.provider = route.provider
    cloned.model = route.model
    this.rerouted.add(cloned)
    return cloned
  }

  /**
   * Every recorded route decision, oldest first.
   * @returns The method result.
   */
  decisions(): readonly RouteDecision[] { return this.decisionLog }

  /**
   * Cost ledger entries, optionally filtered by session.
   * @param sessionId - sessionId parameter.
   * @returns The method result.
   */
  ledger(sessionId?: string): readonly CostLedgerEntry[] {
    return sessionId === undefined ? this.costLog : this.costLog.filter(entry => entry.sessionId === sessionId)
  }

  /**
   * Aggregate cost/tokens across all sessions.
   * @returns The method result.
   */
  costSummary(): { calls: number; sessions: number; costUsd: number; inputTokens: number; outputTokens: number } {
    const sessions = new Set(this.costLog.map(entry => entry.sessionId ?? 'global'))
    return {
      calls: this.costLog.length,
      sessions: sessions.size,
      costUsd: Number(this.costLog.reduce((sum, entry) => sum + entry.costUsd, 0).toFixed(9)),
      inputTokens: this.costLog.reduce(
        (sum, entry) => sum + entry.usage.inputTokens + (entry.usage.cacheReadTokens ?? 0) + (entry.usage.cacheWriteTokens ?? 0),
        0,
      ),
      outputTokens: this.costLog.reduce((sum, entry) => sum + entry.usage.outputTokens, 0),
    }
  }
}

export default ModelRouterService
