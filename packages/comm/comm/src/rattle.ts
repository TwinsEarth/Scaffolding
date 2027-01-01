/**
 * Real Rattle / AnTT / x86-model toolchain provider.
 *
 * This module executes the external research-preview toolchain as real child
 * processes. It never fabricates a successful proof: a missing binary,
 * non-zero exit, timeout, cancellation, or `--unproved` build is reported as
 * such and cannot satisfy {@link evaluateProofGate}. Rattle supports only
 * x86-64 Linux without glibc, so the worker environment must be declared
 * explicitly by configuration and is pinned into every proof bundle.
 *
 * @module @deepseek-ai/dsh-comm/rattle
 */
/* oxlint-disable typescript/no-unnecessary-condition -- Rattle config, cache and requests are runtime-validated. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from './audit.ts'
import { COMM_ERROR_CODES, CommError } from './errors.ts'
import {
  evaluateProofGate,
  hashProofBundle,
  type ProofGateResult,
  type ProofObligation,
  type RattleEnvironment,
  type RattleProofBundle,
} from './proof-gate.ts'
import { PROOF_PROTOCOL_ID, type CommJsonObject } from './types.ts'

/** One executable command used by the Rattle toolchain. */
export interface RattleCommandSpec {
  /** Executable name or absolute path. Missing executables fail closed. */
  bin: string
  /** Fixed arguments inserted before per-call arguments (for wrappers/scripts). */
  prefixArgs?: string[]
  /** Arguments used to probe the toolchain version; default `['--version']`. */
  versionArgs?: string[]
  /** Explicit pinned version; when set, no `--version` probe runs. */
  version?: string
}

/** Configuration for {@link RattleVerifier}. */
export interface RattleConfig {
  /** Command override for the Rattle compiler/prover executable. */
  rattle?: RattleCommandSpec
  /** Command override for the AnTT obligation checker executable. */
  antt?: RattleCommandSpec
  /** Command override for the x86-model analyzer executable. */
  x86Model?: RattleCommandSpec
  /** Explicit x86-64 Linux worker assumptions; required for proof bundles. */
  environment?: RattleEnvironment
  /** Per-command timeout in ms; default 300000. */
  timeoutMs?: number
  /** Upper bound for captured combined output in characters; default 65536. */
  maxOutputBytes?: number
  /** Shared proof-cache directory; exported to AnTT via `ANTT_CACHE_DIR`. */
  cacheDir?: string
  /** When set, every referenced source/target/binary path must resolve under one root. */
  allowedRoots?: string[]
  /** Whether promotion requires x86-model verification; default true. */
  requireX86Model?: boolean
  /** Extra environment variables for toolchain processes. */
  env?: Record<string, string>
}

/** One declared proof obligation before the compiler discharges it. */
export interface RattleObligationInput {
  id: string
  statement: string
}

/** Request accepted by {@link RattleVerifier.compile}. */
export interface RattleCompileRequest {
  contractId: string
  sourcePath: string
  mode?: 'proved' | 'unproved'
  obligations?: RattleObligationInput[]
  args?: string[]
  signal?: AbortSignal
}

/** Result of one Rattle compiler invocation. */
export interface RattleCompileResult {
  ok: boolean
  mode: 'proved' | 'unproved'
  status: 'proved' | 'unproved' | 'failed'
  contractId: string
  sourceHash: string
  toolVersion: string
  exitCode: number | null
  timedOut: boolean
  output: string
  obligations: ProofObligation[]
  cacheHit: boolean
}

/** Request accepted by {@link RattleVerifier.checkAntt}. */
export interface RattleAnttRequest {
  targetPath: string
  contractId?: string
  args?: string[]
  signal?: AbortSignal
}

/** Result of one AnTT proof-check invocation. */
export interface RattleAnttResult {
  ok: boolean
  status: 'proved' | 'failed'
  targetPath: string
  toolVersion: string
  exitCode: number | null
  timedOut: boolean
  output: string
}

/** Request accepted by {@link RattleVerifier.checkX86Model}. */
export interface RattleX86Request {
  binaryPath: string
  runArgs?: string[]
  args?: string[]
  signal?: AbortSignal
}

/** Result of one x86-model execution. */
export interface RattleX86Result {
  ok: boolean
  status: 'verified' | 'failed'
  binaryPath: string
  toolVersion: string
  exitCode: number | null
  timedOut: boolean
  output: string
}

/** Full promotion-proof request: compile, check AnTT, run under x86-model, gate. */
export interface RattleProveRequest {
  contractId: string
  sourcePath: string
  obligations?: RattleObligationInput[]
  mode?: 'proved' | 'unproved'
  compileArgs?: string[]
  anttTargetPath?: string
  anttArgs?: string[]
  binaryPath?: string
  x86RunArgs?: string[]
  x86Args?: string[]
  signal?: AbortSignal
}

/** Per-stage results captured while {@link RattleVerifier.prove} runs the pipeline. */
export interface RattleProveStages {
  /** Real compiler result, including source hash, cache status, and obligations. */
  compile: RattleCompileResult
  /** AnTT result when an AnTT target path was supplied. */
  antt?: RattleAnttResult
  /** x86-model result when verification ran. */
  x86Model?: RattleX86Result
}

/** Complete promotion-proof outcome with the machine-checkable gate result. */
export interface RattleProveResult {
  allowed: boolean
  bundle: RattleProofBundle
  gate: ProofGateResult
  outputs: {
    compile: string
    antt?: string
    x86Model?: string
  }
  /** Raw stage results used by gate orchestration; present on prove() results. */
  stages?: RattleProveStages
}

interface CommandOutcome {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  output: string
  truncated: boolean
}

/** Callback receiving JSON-safe audit records. */
export type RattleAuditSink = (record: CommJsonObject) => void

const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_MAX_OUTPUT = 65_536
const VERSION_PROBE_TIMEOUT_CAP = 15_000

function invalidConfig(message: string): CommError {
  return new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, message)
}

function validateCommandSpec(name: string, spec: RattleCommandSpec | undefined): RattleCommandSpec {
  const resolved = spec ?? { bin: name }
  if (typeof resolved.bin !== 'string' || resolved.bin.trim().length === 0) {
    throw invalidConfig(`${name}.bin must be a non-empty string`)
  }
  for (const key of ['prefixArgs', 'versionArgs'] as const) {
    const value = resolved[key]
    if (value !== undefined && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) {
      throw invalidConfig(`${name}.${key} must be an array of strings`)
    }
  }
  if (resolved.version !== undefined && (typeof resolved.version !== 'string' || resolved.version.trim().length === 0)) {
    throw invalidConfig(`${name}.version must be a non-empty string when set`)
  }
  return { ...resolved }
}

function validateEnvironment(environment: RattleEnvironment | undefined): RattleEnvironment | undefined {
  if (environment === undefined) return undefined
  if (typeof environment !== 'object' || environment === null) throw invalidConfig('environment must be an object')
  if (environment.arch !== 'x86_64') throw invalidConfig('environment.arch must be x86_64 for Rattle')
  if (environment.abi !== 'none') throw invalidConfig('environment.abi must be none (Rattle rejects glibc targets)')
  if (typeof environment.kernelVersion !== 'string' || environment.kernelVersion.length === 0) {
    throw invalidConfig('environment.kernelVersion must be a non-empty string')
  }
  if (!Array.isArray(environment.cpuFeatures) || environment.cpuFeatures.length === 0
    || environment.cpuFeatures.some(feature => typeof feature !== 'string' || feature.length === 0)) {
    throw invalidConfig('environment.cpuFeatures must be a non-empty array of non-empty strings')
  }
  return {
    arch: 'x86_64',
    abi: 'none',
    kernelVersion: environment.kernelVersion,
    cpuFeatures: [...new Set(environment.cpuFeatures)].sort(),
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false
  return !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel)
}

function pathCaseKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function assertString(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${name} must be a non-empty string`)
  }
}

function normalizeObligations(input: RattleObligationInput[] | undefined, contractId: string): RattleObligationInput[] {
  const source = input === undefined
    ? [{ id: contractId, statement: `Rattle compiler accepts contract ${contractId}` }]
    : input
  if (!Array.isArray(source) || source.length === 0) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'obligations must be a non-empty array')
  }
  const seen = new Set<string>()
  return source.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `obligations[${index}] must be an object`)
    }
    const id = (item as { id?: unknown }).id
    const statement = (item as { statement?: unknown }).statement
    if (typeof id !== 'string' || id.length === 0 || typeof statement !== 'string' || statement.length === 0) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `obligations[${index}] needs non-empty id and statement`)
    }
    if (seen.has(id)) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `duplicate obligation id ${JSON.stringify(id)}`)
    }
    seen.add(id)
    return { id, statement }
  })
}

function withStatus(obligations: RattleObligationInput[], status: ProofObligation['status']): ProofObligation[] {
  return obligations.map(item => ({ id: item.id, statement: item.statement, status }))
}

/** Real subprocess-backed Rattle / AnTT / x86-model provider. */
export class RattleVerifier {
  /**
   * Verifier configuration.
   */
  readonly config: RattleConfig
  /**
   * Execution environment the verifier inspects.
   */
  readonly environment: RattleEnvironment | undefined
  private readonly commands: { rattle: RattleCommandSpec; antt: RattleCommandSpec; x86Model: RattleCommandSpec }
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly cacheDir: string | undefined
  private readonly allowedRoots: string[]
  private readonly audit: RattleAuditSink | undefined
  private readonly versions = new Map<string, Promise<string>>()

  constructor(config: RattleConfig = {}, options: { onAudit?: RattleAuditSink } = {}) {
    if (typeof config !== 'object' || config === null) throw invalidConfig('rattle config must be an object')
    this.config = { ...config }
    this.commands = {
      rattle: validateCommandSpec('rattle', config.rattle),
      antt: validateCommandSpec('antt', config.antt),
      x86Model: validateCommandSpec('x86-run', config.x86Model),
    }
    this.environment = validateEnvironment(config.environment)
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw invalidConfig('timeoutMs must be a positive safe integer')
    this.timeoutMs = timeoutMs
    const maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 256) {
      throw invalidConfig('maxOutputBytes must be a safe integer of at least 256')
    }
    this.maxOutputBytes = maxOutputBytes
    if (config.cacheDir !== undefined) {
      if (typeof config.cacheDir !== 'string' || config.cacheDir.trim().length === 0) {
        throw invalidConfig('cacheDir must be a non-empty string when set')
      }
      this.cacheDir = resolve(config.cacheDir)
      mkdirSync(join(this.cacheDir, 'rattle-compile'), { recursive: true })
      mkdirSync(join(this.cacheDir, 'antt'), { recursive: true })
    }
    if (config.allowedRoots !== undefined) {
      if (!Array.isArray(config.allowedRoots) || config.allowedRoots.some(root => typeof root !== 'string' || root.length === 0)) {
        throw invalidConfig('allowedRoots must be an array of non-empty strings')
      }
    }
    this.allowedRoots = (config.allowedRoots ?? []).map((root) => {
      const absolute = resolve(root)
      try {
        return realpathSync(absolute)
      } catch {
        return absolute
      }
    })
    if (config.env !== undefined && (typeof config.env !== 'object' || config.env === null
      || Object.values(config.env).some(value => typeof value !== 'string'))) {
      throw invalidConfig('env must be a map of strings')
    }
    this.audit = options.onAudit
  }

  /** Shared cache directory exported to AnTT as `ANTT_CACHE_DIR`. */
  get sharedCacheDir(): string | undefined {
    return this.cacheDir
  }

  /** Whether promotion requires x86-model verification. */
  get requireX86Model(): boolean {
    return this.config.requireX86Model !== false
  }

  /**
   * Resolve one filesystem path against configured allowed roots and return
   * the absolute path. Without `allowedRoots` every path is accepted.
   * @param input - Input payload.
   * @param label - Human-readable label.
   * @returns The resulting string.
   */
  authorizePath(input: string, label: string): string {
    assertString(input, label)
    const absolute = resolve(input)
    if (this.allowedRoots.length === 0) return absolute
    let canonical = absolute
    try {
      canonical = realpathSync(absolute)
    } catch (_realpathFailed) {
      // Non-existent targets still need a lexical containment check.
    }
    const allowed = this.allowedRoots.some(root => isWithin(pathCaseKey(root), pathCaseKey(canonical)))
    if (!allowed) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_PATH_DENIED, `${label} is outside the configured Rattle allowed roots`, {
        path: input,
        allowedRoots: [...this.allowedRoots],
      })
    }
    return canonical
  }

  /**
   * Return normalized command specs for readiness diagnostics without mutating
   * the verifier's live configuration.
   * @returns Cloned command specs for Rattle, AnTT, and the x86-model runner.
   */
  describeToolchain(): { rattle: RattleCommandSpec; antt: RattleCommandSpec; x86Model: RattleCommandSpec } {
    const clone = (spec: RattleCommandSpec): RattleCommandSpec => ({
      bin: spec.bin,
      ...(spec.prefixArgs === undefined ? {} : { prefixArgs: [...spec.prefixArgs] }),
      ...(spec.versionArgs === undefined ? {} : { versionArgs: [...spec.versionArgs] }),
      ...(spec.version === undefined ? {} : { version: spec.version }),
    })
    return {
      rattle: clone(this.commands.rattle),
      antt: clone(this.commands.antt),
      x86Model: clone(this.commands.x86Model),
    }
  }

  /**
   * Check one toolchain version, probing `--version` when not pinned in config.
   * @param kind - Message kind.
   * @param signal - Abort signal that cancels the operation.
   * @returns The resulting value.
   */
  async probeVersion(kind: 'rattle' | 'antt' | 'x86Model', signal?: AbortSignal): Promise<string> {
    const spec = this.commands[kind]
    if (spec.version !== undefined) return spec.version
    const key = `${kind}\u0000${spec.bin}\u0000${(spec.prefixArgs ?? []).join('\u0000')}\u0000${(spec.versionArgs ?? ['--version']).join('\u0000')}`
    let pending = this.versions.get(key)
    if (pending === undefined) {
      pending = this.run(kind, spec.versionArgs ?? ['--version'], {
        timeoutMs: Math.min(this.timeoutMs, VERSION_PROBE_TIMEOUT_CAP),
        signal,
      }).then((outcome) => {
        if (outcome.exitCode !== 0 || outcome.timedOut || outcome.aborted) {
          const detail = outcome.output.trim().split(/\r?\n/).filter(item => item.length > 0).slice(-3).join(' | ')
          let reason: string
          if (outcome.timedOut) reason = 'timed out'
          else if (outcome.aborted) reason = 'aborted'
          else if (detail === '') reason = 'no probe output'
          else reason = detail
          throw new CommError(COMM_ERROR_CODES.RATTLE_TOOLCHAIN_UNAVAILABLE,
            `${spec.bin} version probe failed (exit=${String(outcome.exitCode)}): ${reason}. Check comm.rattle.commands.${kind}.bin/version or install ${spec.bin} on PATH.`,
            { tool: kind, output: outcome.output.slice(-2048) })
        }
        const line = outcome.output.split(/\r?\n/).map(item => item.trim()).find(item => item.length > 0)
        if (line === undefined) {
          throw new CommError(COMM_ERROR_CODES.RATTLE_TOOLCHAIN_UNAVAILABLE, `${spec.bin} version probe returned no output`, { tool: kind })
        }
        return line.slice(0, 256)
      })
      // Do not cache transient failures forever.
      pending.catch(() => { if (this.versions.get(key) === pending) this.versions.delete(key) })
      this.versions.set(key, pending)
    }
    return await pending
  }

  /**
   * Run the Rattle compiler. In `unproved` mode the result is always
   * `unproved` (never `proved`) even when the compiler exits 0.
   * @param request - Request to handle.
   * @returns The resulting value.
   */
  async compile(request: RattleCompileRequest): Promise<RattleCompileResult> {
    if (typeof request !== 'object' || request === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'compile request must be an object')
    }
    assertString(request.contractId, 'contractId')
    const sourcePath = this.authorizePath(request.sourcePath, 'sourcePath')
    const mode = request.mode ?? 'proved'
    if (mode !== 'proved' && mode !== 'unproved') {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, "mode must be 'proved' or 'unproved'")
    }
    if (request.args !== undefined && (!Array.isArray(request.args) || request.args.some(arg => typeof arg !== 'string'))) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'args must be an array of strings')
    }
    const obligations = normalizeObligations(request.obligations, request.contractId)
    const sourceHash = this.hashSourceTree(sourcePath)
    const toolVersion = await this.probeVersion('rattle', request.signal)
    const spill = this.cacheDir === undefined ? undefined : join(this.cacheDir, 'rattle-compile')

    if (mode === 'proved' && spill !== undefined) {
      const cached = this.readCompileCache(spill, {
        contractId: request.contractId, sourceHash, mode, obligations, toolVersion,
      })
      if (cached !== undefined) return { ...cached, cacheHit: true }
    }

    const args = request.args !== undefined ? [...request.args] : ['build', sourcePath]
    if (mode === 'unproved' && !args.includes('--unproved')) {
      if (args.length > 0 && args[0] === 'build') args.splice(1, 0, '--unproved')
      else args.push('--unproved')
    }
    const outcome = await this.run('rattle', args, { signal: request.signal })
    const isAborted = outcome.aborted
    const ok = !isAborted && !outcome.timedOut && outcome.exitCode === 0
    let status: RattleCompileResult['status'] = 'proved'
    if (!ok) status = 'failed'
    else if (mode === 'unproved') status = 'unproved'
    let obligationStatus: ProofObligation['status'] = 'failed'
    if (status === 'proved') obligationStatus = 'proved'
    else if (status === 'unproved') obligationStatus = 'open'
    const result: RattleCompileResult = {
      ok,
      mode,
      status,
      contractId: request.contractId,
      sourceHash,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      output: outcome.output,
      obligations: withStatus(obligations, obligationStatus),
      cacheHit: false,
    }
    this.audit?.({
      type: 'rattle.compile',
      outcome: status,
      contractId: request.contractId,
      mode,
      sourceHash,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      aborted: isAborted,
    })
    if (result.status === 'proved' && spill !== undefined) this.writeCompileCache(spill, result)
    if (outcome.aborted) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_ABORTED, 'Rattle compilation was aborted')
    }
    if (outcome.timedOut) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_TIMEOUT, `Rattle compilation timed out after ${this.timeoutMs}ms`)
    }
    if (outcome.exitCode === null && outcome.signal === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_EXECUTION_FAILED, 'Rattle compiler terminated without an exit code')
    }
    return result
  }

  /**
   * Run `antt check <targetPath>` with the shared AnTT cache directory.
   * @param request - Request to handle.
   * @returns The resulting value.
   */
  async checkAntt(request: RattleAnttRequest): Promise<RattleAnttResult> {
    if (typeof request !== 'object' || request === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'antt request must be an object')
    }
    const targetPath = this.authorizePath(request.targetPath, 'targetPath')
    if (request.args !== undefined && (!Array.isArray(request.args) || request.args.some(arg => typeof arg !== 'string'))) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'args must be an array of strings')
    }
    const toolVersion = await this.probeVersion('antt', request.signal)
    const args = ['check', targetPath, ...(request.args ?? [])]
    const outcome = await this.run('antt', args, { signal: request.signal })
    const ok = !outcome.aborted && !outcome.timedOut && outcome.exitCode === 0
    const result: RattleAnttResult = {
      ok,
      status: ok ? 'proved' : 'failed',
      targetPath,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      output: outcome.output,
    }
    this.audit?.({
      type: 'rattle.antt',
      outcome: result.status,
      ...(request.contractId === undefined ? {} : { contractId: request.contractId }),
      targetPath,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      aborted: outcome.aborted,
    })
    if (outcome.aborted) throw new CommError(COMM_ERROR_CODES.RATTLE_ABORTED, 'AnTT check was aborted')
    if (outcome.timedOut) throw new CommError(COMM_ERROR_CODES.RATTLE_TIMEOUT, `AnTT check timed out after ${this.timeoutMs}ms`)
    return result
  }

  /**
   * Run a lowered binary under the x86-model runner (`x86-run`).
   * @param request - Request to handle.
   * @returns The resulting value.
   */
  async checkX86Model(request: RattleX86Request): Promise<RattleX86Result> {
    if (typeof request !== 'object' || request === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'x86-model request must be an object')
    }
    const binaryPath = this.authorizePath(request.binaryPath, 'binaryPath')
    for (const key of ['runArgs', 'args'] as const) {
      const value = request[key]
      if (value !== undefined && (!Array.isArray(value) || value.some(arg => typeof arg !== 'string'))) {
        throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${key} must be an array of strings`)
      }
    }
    const toolVersion = await this.probeVersion('x86Model', request.signal)
    const args = request.args !== undefined ? [...request.args] : [binaryPath, ...(request.runArgs ?? [])]
    const outcome = await this.run('x86Model', args, { signal: request.signal })
    const ok = !outcome.aborted && !outcome.timedOut && outcome.exitCode === 0
    const result: RattleX86Result = {
      ok,
      status: ok ? 'verified' : 'failed',
      binaryPath,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      output: outcome.output,
    }
    this.audit?.({
      type: 'rattle.x86_model',
      outcome: result.status,
      binaryPath,
      toolVersion,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      aborted: outcome.aborted,
    })
    if (outcome.aborted) throw new CommError(COMM_ERROR_CODES.RATTLE_ABORTED, 'x86-model run was aborted')
    if (outcome.timedOut) throw new CommError(COMM_ERROR_CODES.RATTLE_TIMEOUT, `x86-model run timed out after ${this.timeoutMs}ms`)
    return result
  }

  /**
   * Run the full promotion pipeline: Rattle compile, AnTT check, x86-model
   * verification, bundle construction and proof-gate evaluation. Missing
   * stages are recorded honestly (`unproved`/`skipped`) and fail the gate.
   * @param request - Request to handle.
   * @returns The resulting value.
   */
  async prove(request: RattleProveRequest): Promise<RattleProveResult> {
    if (typeof request !== 'object' || request === null) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'prove request must be an object')
    }
    assertString(request.contractId, 'contractId')
    const environment = this.environment
    if (environment === undefined) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_ENVIRONMENT_UNCONFIGURED,
        'rattle.environment must be configured with the real x86-64 Linux worker assumptions before producing a proof bundle')
    }
    const mode = request.mode ?? 'proved'
    if (mode !== 'proved' && mode !== 'unproved') {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, "mode must be 'proved' or 'unproved'")
    }
    if (mode === 'unproved') {
      // Explicitly reject unproved mode for promotion: proof bundles cannot be built from it.
      throw new CommError(COMM_ERROR_CODES.RATTLE_PROOF_FAILED,
        'unproved builds cannot produce a promotion proof bundle; use rattle_compile with mode=unproved for development only')
    }
    const obligations = normalizeObligations(request.obligations, request.contractId)
    const compile = await this.compile({
      contractId: request.contractId,
      sourcePath: request.sourcePath,
      mode: 'proved',
      obligations,
      ...(request.compileArgs === undefined ? {} : { args: request.compileArgs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    let anttStatus: RattleProofBundle['antt'] = 'unproved'
    let anttOutput: string | undefined
    let anttResult: RattleAnttResult | undefined
    if (compile.ok && request.anttTargetPath !== undefined) {
      anttResult = await this.checkAntt({
        targetPath: request.anttTargetPath,
        contractId: request.contractId,
        ...(request.anttArgs === undefined ? {} : { args: request.anttArgs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      anttStatus = anttResult.status
      anttOutput = anttResult.output
    }
    let x86Status: RattleProofBundle['x86Model'] = 'skipped'
    let x86Output: string | undefined
    let x86Result: RattleX86Result | undefined
    if (compile.ok && this.requireX86Model && request.binaryPath !== undefined) {
      x86Result = await this.checkX86Model({
        binaryPath: request.binaryPath,
        ...(request.x86RunArgs === undefined ? {} : { runArgs: request.x86RunArgs }),
        ...(request.x86Args === undefined ? {} : { args: request.x86Args }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      x86Status = x86Result.status
      x86Output = x86Result.output
    }
    const finalObligations: ProofObligation[] = compile.status === 'proved' && anttStatus === 'proved'
      ? compile.obligations
      : compile.obligations.map(item => ({ ...item, status: 'failed' as const }))
    const bundle: RattleProofBundle = {
      protocol: PROOF_PROTOCOL_ID,
      contractId: request.contractId,
      sourceHash: compile.sourceHash,
      toolchain: {
        rattle: compile.toolVersion,
        antt: compile.ok && request.anttTargetPath !== undefined
          ? await this.probeVersion('antt', request.signal)
          : this.commands.antt.version ?? 'unconfigured',
        x86Model: compile.ok && this.requireX86Model && request.binaryPath !== undefined
          ? await this.probeVersion('x86Model', request.signal)
          : this.commands.x86Model.version ?? 'unconfigured',
      },
      environment,
      obligations: finalObligations,
      antt: anttStatus,
      x86Model: x86Status,
    }
    const gate = evaluateProofGate(bundle, {
      requireX86Model: this.requireX86Model,
      expectedEnvironment: environment,
    })
    const bundleHash = hashProofBundle(bundle)
    this.audit?.({
      type: 'rattle.gate',
      outcome: gate.allowed ? 'passed' : 'failed',
      contractId: request.contractId,
      bundleHash,
      violations: gate.violations.map(item => item.code),
    })
    return {
      allowed: gate.allowed,
      bundle,
      gate,
      outputs: {
        compile: compile.output,
        ...(anttOutput === undefined ? {} : { antt: anttOutput }),
        ...(x86Output === undefined ? {} : { x86Model: x86Output }),
      },
      stages: {
        compile,
        ...(anttResult === undefined ? {} : { antt: anttResult }),
        ...(x86Result === undefined ? {} : { x86Model: x86Result }),
      },
    }
  }

  /**
   * Hash a file or directory tree deterministically (relative paths included).
   * @param targetPath - Target path.
   * @returns The resulting string.
   */
  hashSourceTree(targetPath: string): string {
    const hash = createHash('sha256')
    const stats = this.statOrThrow(targetPath)
    if (stats === undefined) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_PATH_DENIED, `path does not exist: ${targetPath}`)
    }
    if (stats.isDirectory()) {
      const files: string[] = []
      const walk = (dir: string): void => {
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          const full = join(dir, entry.name)
          if (entry.isSymbolicLink()) continue
          if (entry.isDirectory()) walk(full)
          else if (entry.isFile()) files.push(full)
        }
      }
      walk(targetPath)
      for (const file of files) {
        hash.update(relative(targetPath, file).split(sep).join('/'))
        hash.update('\u0000')
        hash.update(readFileSync(file))
        hash.update('\u0000')
      }
    } else {
      hash.update(readFileSync(targetPath))
    }
    return hash.digest('hex')
  }

  private statOrThrow(targetPath: string): ReturnType<typeof statSync> {
    try {
      return statSync(targetPath)
    } catch {
      throw new CommError(COMM_ERROR_CODES.RATTLE_PATH_DENIED, `path does not exist: ${targetPath}`)
    }
  }

  private run(kind: 'rattle' | 'antt' | 'x86Model', args: string[], options: { signal?: AbortSignal | undefined; timeoutMs?: number }): Promise<CommandOutcome> {
    const spec = this.commands[kind]
    const fullArgs = [...(spec.prefixArgs ?? []), ...args]
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const signal = options.signal
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.config.env ?? {}),
    }
    if (this.cacheDir !== undefined) env.ANTT_CACHE_DIR = this.cacheDir
    if (signal?.aborted === true) {
      return Promise.resolve({ exitCode: null, signal: null, timedOut: false, aborted: true, output: '', truncated: false })
    }
    return new Promise<CommandOutcome>((resolvePromise) => {
      let output = ''
      let truncated = false
      let timedOut = false
      let aborted = false
      let settled = false
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(spec.bin, fullArgs, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (error: unknown) {
        resolvePromise({
          exitCode: null, signal: null, timedOut: false, aborted: false,
          output: `failed to spawn ${spec.bin}: ${error instanceof Error ? error.message : String(error)}`,
          truncated: false,
        })
        return
      }
      const append = (chunk: Buffer | string): void => {
        if (truncated) return
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const remaining = this.maxOutputBytes - output.length
        if (text.length > remaining) {
          output += text.slice(0, Math.max(0, remaining))
          truncated = true
        } else {
          output += text
        }
      }
      child.stdout?.on('data', append)
      child.stderr?.on('data', append)
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
      const unref = (timer as { unref?: () => void }).unref
      if (typeof unref === 'function') unref.call(timer)
      const onAbort = (): void => {
        aborted = true
        child.kill('SIGKILL')
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolvePromise({ exitCode, signal: exitSignal, timedOut, aborted, output, truncated })
      }
      child.on('error', (error) => {
        append(`${output.length === 0 ? '' : '\n'}failed to spawn ${spec.bin}: ${error.message}`)
        finish(null, null)
      })
      child.on('close', (code, exitSignal) => { finish(code, exitSignal) })
    })
  }

  private readCompileCache(dir: string, key: {
    contractId: string
    sourceHash: string
    mode: 'proved' | 'unproved'
    obligations: RattleObligationInput[]
    toolVersion: string
  }): RattleCompileResult | undefined {
    if (key.mode !== 'proved') return undefined
    const file = join(dir, `${sha256Hex(canonicalJson(key))}.json`)
    if (!existsSync(file)) return undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const record = parsed as Partial<RattleCompileResult>
      if (record.contractId !== key.contractId || record.sourceHash !== key.sourceHash
        || record.mode !== key.mode || record.toolVersion !== key.toolVersion
        || record.status !== 'proved' || record.ok !== true) {
        return undefined
      }
      if (!Array.isArray(record.obligations) || record.obligations.length !== key.obligations.length) return undefined
      for (let index = 0; index < key.obligations.length; index += 1) {
        const cached = record.obligations[index]
        const expected = key.obligations[index]
        if (cached === undefined || expected === undefined || cached.id !== expected.id || cached.statement !== expected.statement || cached.status !== 'proved') return undefined
      }
      return {
        ...(record as RattleCompileResult),
        cacheHit: false,
      }
    } catch {
      return undefined
    }
  }

  private writeCompileCache(dir: string, result: RattleCompileResult): void {
    const key = {
      contractId: result.contractId,
      sourceHash: result.sourceHash,
      mode: result.mode,
      obligations: result.obligations.map(item => ({ id: item.id, statement: item.statement })),
      toolVersion: result.toolVersion,
    }
    const file = join(dir, `${sha256Hex(canonicalJson(key))}.json`)
    try {
      writeFileSync(file, JSON.stringify({ ...result, output: result.output.slice(-4096), cacheHit: false }), 'utf8')
    } catch (_cacheWriteFailed) {
      // Cache write failure is non-fatal; the verified result is still returned.
    }
  }
}
