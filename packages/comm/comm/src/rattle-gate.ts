/**
 * End-to-end Rattle quality-gate orchestration and evidence artifacts.
 *
 * The deterministic gate covers G0 (toolchain/environment readiness),
 * G1 (real proved Rattle build), and G2 (AnTT + x86-model proof bundle with
 * an independent proof-gate re-evaluation). G3 performance contracts are
 * external benchmark evidence and are reported as `not-evaluated` rather than
 * fabricated. A red gate always produces a machine-readable report.
 *
 * @module @deepseek-ai/dsh-comm/rattle-gate
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { canonicalJson, sha256Hex } from './audit.ts'
import { COMM_ERROR_CODES, CommError } from './errors.ts'
import { isPlainObject } from './protocol.ts'
import {
  evaluateProofGate,
  hashProofBundle,
  PROOF_VIOLATIONS,
  type ProofGateResult,
  type ProofGateViolation,
  type RattleEnvironment,
  type RattleProofBundle,
} from './proof-gate.ts'
import {
  RattleVerifier,
  type RattleConfig,
  type RattleObligationInput,
  type RattleProveRequest,
  type RattleProveResult,
} from './rattle.ts'

/** Report protocol identifier written to every gate report. */
export const RATTLE_GATE_REPORT_PROTOCOL = 'scaffold.rattle-gate/1'

/** Manifest protocol identifier written beside every gate report. */
export const RATTLE_GATE_MANIFEST_PROTOCOL = 'scaffold.rattle-gate-manifest/1'

/** Stable gate levels reported by {@link runRattleGate}. */
export const RATTLE_GATE_STAGES = [
  'G0_TOOLCHAIN',
  'G1_COMPILE',
  'G2_PROOF',
  'G3_CONTRACT_PERFORMANCE',
] as const

/** One gate level identifier. */
export type RattleGateStageId = typeof RATTLE_GATE_STAGES[number]

/** Outcome of one gate level. */
export type RattleGateStageStatus = 'passed' | 'failed' | 'not-evaluated'

/** One gate-level record inside a report. */
export interface RattleGateStage {
  /** Stable level identifier. */
  id: RattleGateStageId
  /** Human-readable level name. */
  title: string
  /** Level outcome. */
  status: RattleGateStageStatus
  /** Short explanation of the outcome. */
  summary: string
  /** Optional structured detail such as violation codes or probe output. */
  details?: Record<string, unknown>
}

/** Toolchain probe record for one executable. */
export interface RattleGateProbe {
  /** Executable name or path from configuration. */
  bin: string
  /** Resolved or pinned version string when the probe succeeded. */
  version?: string
  /** Whether the version probe succeeded. */
  available: boolean
  /** Failure text when the probe failed. */
  error?: string
}

/** Toolchain probe results keyed by toolchain role. */
export interface RattleGateToolchainProbes {
  rattle: RattleGateProbe
  antt: RattleGateProbe
  x86Model: RattleGateProbe
}

/** File hash entry recorded in a gate manifest. */
export interface RattleGateArtifact {
  /** Absolute file path. */
  path: string
  /** Lowercase SHA-256 hex digest of the file bytes. */
  sha256: string
  /** File size in bytes. */
  bytes: number
}

/** Manifest written beside a gate report to pin its bytes. */
export interface RattleGateManifest {
  /** Manifest protocol identifier. */
  protocol: typeof RATTLE_GATE_MANIFEST_PROTOCOL
  /** ISO timestamp when the manifest was written. */
  generatedAt: string
  /** Whether the gate passed. */
  allowed: boolean
  /** Contract identifier evaluated by the gate. */
  contractId: string
  /** Canonical proof bundle hash when a bundle was produced. */
  bundleHash?: string
  /** Source tree hash when a proof bundle was produced. */
  sourceHash?: string
  /** Report artifact digest. */
  report: RattleGateArtifact
  /** Configuration artifact digest when a config path was supplied. */
  config?: RattleGateArtifact
  /** Additional hashed artifacts when supplied by the caller. */
  files: RattleGateArtifact[]
}

/** Input accepted by {@link runRattleGate}. */
export interface RattleGateInput {
  /** Rattle toolchain and environment configuration. */
  config: RattleConfig
  /** Proof request evaluated through the real toolchain. */
  request: RattleProveRequest
}

/** Options accepted by {@link runRattleGate}. */
export interface RattleGateOptions {
  /** Scaffold product version recorded in the report. */
  scaffoldVersion?: string
  /** Clock override for deterministic tests. */
  now?: () => Date
  /** Cancellation signal forwarded to toolchain subprocesses. */
  signal?: AbortSignal
}

/** Complete machine-readable gate outcome. */
export interface RattleGateReport {
  /** Report protocol identifier. */
  protocol: typeof RATTLE_GATE_REPORT_PROTOCOL
  /** ISO timestamp when the report was produced. */
  generatedAt: string
  /** Scaffold product version that ran the gate. */
  scaffoldVersion: string
  /** Contract identifier evaluated by the gate. */
  contractId: string
  /** Whether G0, G1, and G2 all passed. */
  allowed: boolean
  /** Environment assumptions configured for the proof. */
  environment?: RattleEnvironment
  /** G0 toolchain probe results. */
  toolchain: RattleGateToolchainProbes
  /** Source tree hash from the proof bundle. */
  sourceHash?: string
  /** Canonical proof bundle hash. */
  bundleHash?: string
  /** Proof bundle produced by the real toolchain. */
  bundle?: RattleProofBundle
  /** Gate decision returned by the provider. */
  gate?: ProofGateResult
  /** Independent re-evaluation of the proof bundle. */
  independentGate?: ProofGateResult
  /** Gate-level outcomes. */
  stages: RattleGateStage[]
  /** Deduplicated violations that keep the gate red. */
  violations: ProofGateViolation[]
  /** Toolchain/request error when the run could not produce a bundle. */
  error?: { code: string; message: string }
  /** Raw stage outputs when a proof was produced. */
  outputs?: RattleProveResult['outputs']
}

/** Parsed gate configuration file accepted by the CLI. */
export interface RattleGateFileConfig {
  /** Schema version; must be 1. */
  version: 1
  /** Rattle toolchain and worker environment configuration. */
  rattle: RattleConfig
  /** Proof request fields excluding the runtime abort signal. */
  request: RattleProveRequest
  /** Optional legacy report path from the PVE proof profile. */
  out?: string
  /** Optional default output directory for report and manifest files. */
  outDir?: string
}

/** Options for writing the report and manifest pair. */
export interface RattleGateWriteOptions {
  /** Destination path of the JSON report. */
  reportPath: string
  /** Destination path of the JSON manifest. */
  manifestPath: string
  /** Optional gate configuration file to pin in the manifest. */
  configPath?: string
  /** Optional additional files to pin in the manifest. */
  files?: string[]
}

/** Summary of written artifacts returned by {@link writeRattleGateArtifacts}. */
export interface RattleGateWriteResult {
  /** Manifest written to disk. */
  manifest: RattleGateManifest
  /** Resolved report path. */
  reportPath: string
  /** Resolved manifest path. */
  manifestPath: string
}

/**
 * Create an empty toolchain probe record.
 * @param kind - toolchain role.
 * @param bin - configured executable name or path.
 * @returns A probe record marked unavailable until the probe completes.
 */
function pendingProbe(kind: 'rattle' | 'antt' | 'x86Model', bin: string): RattleGateProbe {
  return { bin: bin, available: false, error: `${kind} version probe did not run` }
}

/**
 * Deduplicate proof violations while preserving their first occurrence order.
 * @param violations - violations from provider and independent gates.
 * @returns Deduplicated violations.
 */
function dedupeViolations(violations: readonly ProofGateViolation[]): ProofGateViolation[] {
  const seen = new Set<string>()
  const result: ProofGateViolation[] = []
  for (const violation of violations) {
    const key = `${violation.code}\u0000${violation.message}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(violation)
  }
  return result
}

/**
 * Build the fixed G3 not-evaluated stage so reports never imply performance
 * proof without external benchmark evidence.
 * @returns The G3 stage record.
 */
function g3Stage(): RattleGateStage {
  return {
    id: 'G3_CONTRACT_PERFORMANCE',
    title: 'G3 contract & performance',
    status: 'not-evaluated',
    summary: 'Debug build speed, incremental compile latency, and O3 backend parity require external Rattle benchmark evidence and are not fabricated by this gate.',
  }
}

/**
 * Run the deterministic Rattle gate (G0 toolchain, G1 proved build, G2 proof
 * gate with independent re-evaluation). Toolchain errors become a red report
 * rather than an exception so evidence is always written.
 * @param input - gate configuration and proof request.
 * @param options - clock, version, and cancellation options.
 * @returns A complete gate report with `allowed` true only when G0–G2 pass.
 */
export async function runRattleGate(
  input: RattleGateInput,
  options: RattleGateOptions = {},
): Promise<RattleGateReport> {
  const generatedAt = (options.now?.() ?? new Date()).toISOString()
  const scaffoldVersion = options.scaffoldVersion ?? 'unknown'
  const contractId = typeof input.request.contractId === 'string' ? input.request.contractId : ''
  const stages: RattleGateStage[] = []
  const toolchain: RattleGateToolchainProbes = {
    rattle: pendingProbe('rattle', 'rattle'),
    antt: pendingProbe('antt', 'antt'),
    x86Model: pendingProbe('x86Model', 'x86-run'),
  }

  const redReport = (
    error: { code: string; message: string },
    overrides: Partial<RattleGateReport> = {},
  ): RattleGateReport => ({
    protocol: RATTLE_GATE_REPORT_PROTOCOL,
    generatedAt,
    scaffoldVersion,
    contractId,
    allowed: false,
    toolchain,
    stages,
    violations: [],
    error,
    ...overrides,
  })

  let verifier: RattleVerifier
  try {
    verifier = new RattleVerifier(input.config)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    stages.push({
      id: 'G0_TOOLCHAIN',
      title: 'G0 toolchain & environment',
      status: 'failed',
      summary: `invalid Rattle configuration: ${message}`,
    })
    stages.push({
      id: 'G1_COMPILE',
      title: 'G1 proved build',
      status: 'not-evaluated',
      summary: 'Rattle configuration was rejected before compilation',
    })
    stages.push({
      id: 'G2_PROOF',
      title: 'G2 proof gate',
      status: 'not-evaluated',
      summary: 'No proof bundle was produced',
    })
    stages.push(g3Stage())
    return redReport({
      code: error instanceof CommError ? error.code : COMM_ERROR_CODES.RATTLE_INVALID_CONFIG,
      message,
    })
  }

  const environment = verifier.environment
  if (environment === undefined) {
    const message = 'rattle.environment must be configured with real x86-64 Linux worker assumptions before running the gate'
    stages.push({
      id: 'G0_TOOLCHAIN',
      title: 'G0 toolchain & environment',
      status: 'failed',
      summary: message,
    })
    stages.push({
      id: 'G1_COMPILE',
      title: 'G1 proved build',
      status: 'not-evaluated',
      summary: 'Environment assumptions are missing; compilation was not started',
    })
    stages.push({
      id: 'G2_PROOF',
      title: 'G2 proof gate',
      status: 'not-evaluated',
      summary: 'No proof bundle was produced',
    })
    stages.push(g3Stage())
    return redReport({
      code: COMM_ERROR_CODES.RATTLE_ENVIRONMENT_UNCONFIGURED,
      message,
    })
  }

  const specs = verifier.describeToolchain()
  const probeKinds = ['rattle', 'antt', 'x86Model'] as const
  const probeResults = await Promise.allSettled(
    probeKinds.map(kind => verifier.probeVersion(kind, options.signal)),
  )
  let allAvailable = true
  for (const [index, kind] of probeKinds.entries()) {
    const spec = specs[kind]
    const outcome = probeResults[index]
    if (outcome === undefined) {
      allAvailable = false
      toolchain[kind] = { bin: spec.bin, available: false, error: `${kind} probe missing` }
      continue
    }
    if (outcome.status === 'fulfilled') {
      toolchain[kind] = { bin: spec.bin, available: true, version: outcome.value }
    } else {
      allAvailable = false
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      toolchain[kind] = { bin: spec.bin, available: false, error: reason }
    }
  }
  if (!allAvailable) {
    const failed = probeKinds.filter(kind => !toolchain[kind].available)
    const message = `toolchain version probe failed for: ${failed.join(', ')}`
    stages.push({
      id: 'G0_TOOLCHAIN',
      title: 'G0 toolchain & environment',
      status: 'failed',
      summary: message,
      details: { ...toolchain },
    })
    stages.push({
      id: 'G1_COMPILE',
      title: 'G1 proved build',
      status: 'not-evaluated',
      summary: 'Toolchain is unavailable; compilation was not started',
    })
    stages.push({
      id: 'G2_PROOF',
      title: 'G2 proof gate',
      status: 'not-evaluated',
      summary: 'No proof bundle was produced',
    })
    stages.push(g3Stage())
    return redReport({ code: COMM_ERROR_CODES.RATTLE_TOOLCHAIN_UNAVAILABLE, message }, {
      environment,
      toolchain,
    })
  }
  stages.push({
    id: 'G0_TOOLCHAIN',
    title: 'G0 toolchain & environment',
    status: 'passed',
    summary: `toolchain probes passed (rattle=${toolchain.rattle.version ?? 'unknown'}, antt=${toolchain.antt.version ?? 'unknown'}, x86Model=${toolchain.x86Model.version ?? 'unknown'}); environment=${environment.arch}/${environment.abi}/${environment.kernelVersion}`,
    details: {
      toolchain,
      environment,
    },
  })

  let result: RattleProveResult
  try {
    result = await verifier.prove({
      ...input.request,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof CommError ? error.code : COMM_ERROR_CODES.RATTLE_EXECUTION_FAILED
    stages.push({
      id: 'G1_COMPILE',
      title: 'G1 proved build',
      status: 'failed',
      summary: `${code}: ${message}`,
    })
    stages.push({
      id: 'G2_PROOF',
      title: 'G2 proof gate',
      status: 'not-evaluated',
      summary: 'Proof pipeline stopped before a bundle could be evaluated',
    })
    stages.push(g3Stage())
    return redReport({ code, message }, { environment, toolchain })
  }

  const compile = result.stages?.compile
  const compilePassed = compile !== undefined
    && compile.ok
    && compile.status === 'proved'
    && compile.sourceHash === result.bundle.sourceHash
  let compileSummary: string
  if (compile === undefined) compileSummary = 'provider did not return compile stage details'
  else if (compilePassed) {
    compileSummary = `rattle build (proved) exited 0; sourceHash=${compile.sourceHash}; cacheHit=${String(compile.cacheHit)}`
  } else {
    compileSummary = `compile status=${compile.status}; exitCode=${String(compile.exitCode)}; timedOut=${String(compile.timedOut)}`
  }
  stages.push({
    id: 'G1_COMPILE',
    title: 'G1 proved build',
    status: compilePassed ? 'passed' : 'failed',
    summary: compileSummary,
    ...(compile === undefined ? {} : {
      details: {
        ok: compile.ok,
        status: compile.status,
        exitCode: compile.exitCode,
        timedOut: compile.timedOut,
        cacheHit: compile.cacheHit,
        sourceHash: compile.sourceHash,
        toolVersion: compile.toolVersion,
      },
    }),
  })

  const bundleHash = hashProofBundle(result.bundle)
  const independentGate = evaluateProofGate(result.bundle, {
    requireX86Model: verifier.requireX86Model,
    expectedEnvironment: environment,
  })
  const violations: ProofGateViolation[] = []
  if (!compilePassed) {
    violations.push({
      code: PROOF_VIOLATIONS.INVALID_BUNDLE,
      message: compile === undefined
        ? 'provider did not return compile stage details for the proof bundle'
        : 'Rattle compile did not prove the source or its source hash drifted from the bundle',
    })
  }
  if (result.gate.bundleHash !== undefined && result.gate.bundleHash !== bundleHash) {
    violations.push({
      code: PROOF_VIOLATIONS.INVALID_BUNDLE,
      message: 'provider gate bundle hash does not match the returned proof bundle',
    })
  }
  if (independentGate.bundleHash !== undefined && independentGate.bundleHash !== bundleHash) {
    violations.push({
      code: PROOF_VIOLATIONS.INVALID_BUNDLE,
      message: 'independent gate bundle hash does not match the returned proof bundle',
    })
  }
  if (result.allowed !== result.gate.allowed) {
    violations.push({
      code: PROOF_VIOLATIONS.INVALID_BUNDLE,
      message: 'provider allowed flag does not match its proof gate decision',
    })
  }
  violations.push(...result.gate.violations, ...independentGate.violations)
  const allViolations = dedupeViolations(violations)

  const g2Passed = compilePassed
    && result.allowed
    && result.gate.allowed
    && independentGate.allowed
    && result.gate.bundleHash === bundleHash
    && independentGate.bundleHash === bundleHash
    && allViolations.length === 0
  stages.push({
    id: 'G2_PROOF',
    title: 'G2 proof gate',
    status: g2Passed ? 'passed' : 'failed',
    summary: g2Passed
      ? `provider gate and independent re-evaluation both allowed; bundleHash=${bundleHash}`
      : `gate rejected with ${String(allViolations.length)} violation(s): ${allViolations.map(item => item.code).join(', ') || 'unknown'}`,
    details: {
      providerAllowed: result.allowed,
      providerGateAllowed: result.gate.allowed,
      independentAllowed: independentGate.allowed,
      antt: result.bundle.antt,
      x86Model: result.bundle.x86Model,
      bundleHash,
      violations: allViolations.map(item => ({ code: item.code, message: item.message })),
    },
  })
  stages.push(g3Stage())

  return {
    protocol: RATTLE_GATE_REPORT_PROTOCOL,
    generatedAt,
    scaffoldVersion,
    contractId,
    allowed: g2Passed,
    environment,
    toolchain,
    sourceHash: result.bundle.sourceHash,
    bundleHash,
    bundle: result.bundle,
    gate: result.gate,
    independentGate,
    stages,
    violations: allViolations,
    outputs: result.outputs,
  }
}

/**
 * Hash one file's bytes for manifest pinning.
 * @param filePath - absolute or relative file path.
 * @returns Hash and byte count.
 */
function fileArtifact(filePath: string): RattleGateArtifact {
  const absolute = resolve(filePath)
  const content = readFileSync(absolute)
  return {
    path: absolute,
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: content.length,
  }
}

/**
 * Write the JSON gate report and a manifest pinning the report, optional
 * configuration file, and any extra evidence files.
 * @param report - gate report returned by {@link runRattleGate}.
 * @param options - destination paths and optional pinned files.
 * @returns Written manifest and resolved paths.
 */
export function writeRattleGateArtifacts(
  report: RattleGateReport,
  options: RattleGateWriteOptions,
): RattleGateWriteResult {
  const reportPath = resolve(options.reportPath)
  const manifestPath = resolve(options.manifestPath)
  if (reportPath === manifestPath) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, 'reportPath and manifestPath must be different files')
  }
  if (options.configPath !== undefined && resolve(options.configPath) === reportPath) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, 'reportPath must not overwrite the gate configuration file')
  }
  mkdirSync(dirname(reportPath), { recursive: true })
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  const reportArtifact = fileArtifact(reportPath)
  const configArtifact = options.configPath === undefined ? undefined : fileArtifact(options.configPath)
  const extraArtifacts: RattleGateArtifact[] = []
  for (const file of options.files ?? []) {
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `gate manifest file does not exist or is not a file: ${file}`)
    }
    extraArtifacts.push(fileArtifact(file))
  }
  const manifest: RattleGateManifest = {
    protocol: RATTLE_GATE_MANIFEST_PROTOCOL,
    generatedAt: report.generatedAt,
    allowed: report.allowed,
    contractId: report.contractId,
    ...(report.bundleHash === undefined ? {} : { bundleHash: report.bundleHash }),
    ...(report.sourceHash === undefined ? {} : { sourceHash: report.sourceHash }),
    report: reportArtifact,
    ...(configArtifact === undefined ? {} : { config: configArtifact }),
    files: [reportArtifact, ...(configArtifact === undefined ? [] : [configArtifact]), ...extraArtifacts],
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { manifest, reportPath, manifestPath }
}

/**
 * Validate a parsed JSON value as a CLI gate configuration file.
 * @param raw - parsed JSON value.
 * @param source - label used in error messages.
 * @returns The validated configuration.
 */
export function parseRattleGateConfig(raw: unknown, source: string = 'config'): RattleGateFileConfig {
  if (!isPlainObject(raw)) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, `${source} must be a JSON object`)
  }
  if (raw.version !== undefined && raw.version !== 1) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, `${source}.version must be 1 when set`)
  }
  const rattle = raw.rattle
  const request = raw.request
  if (!isPlainObject(rattle)) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, `${source}.rattle must be an object`)
  }
  if (!isPlainObject(request)) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, `${source}.request must be an object`)
  }
  if (typeof request.contractId !== 'string' || request.contractId.trim().length === 0) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.contractId must be a non-empty string`)
  }
  if (typeof request.sourcePath !== 'string' || request.sourcePath.trim().length === 0) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.sourcePath must be a non-empty string`)
  }
  for (const key of ['out', 'outDir'] as const) {
    const value = raw[key]
    if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0)) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_CONFIG, `${source}.${key} must be a non-empty string when set`)
    }
  }
  const requestValue: RattleProveRequest = {
    contractId: request.contractId,
    sourcePath: request.sourcePath,
    ...optionalRequestString(request, 'anttTargetPath', source),
    ...optionalRequestString(request, 'binaryPath', source),
    ...optionalRequestStringArray(request, 'compileArgs', source),
    ...optionalRequestStringArray(request, 'anttArgs', source),
    ...optionalRequestStringArray(request, 'x86RunArgs', source),
    ...optionalRequestStringArray(request, 'x86Args', source),
    ...optionalRequestMode(request, source),
    ...optionalRequestObligations(request, source),
  }
  return {
    version: 1,
    rattle,
    request: requestValue,
    ...(typeof raw.out === 'string' ? { out: raw.out } : {}),
    ...(typeof raw.outDir === 'string' ? { outDir: raw.outDir } : {}),
  }
}

function optionalRequestString(request: Record<string, unknown>, key: 'anttTargetPath' | 'binaryPath', source: string): { [P in typeof key]?: string } {
  const value = request[key]
  if (value === undefined) return {}
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.${key} must be a non-empty string when set`)
  }
  return { [key]: value }
}

function optionalRequestStringArray(
  request: Record<string, unknown>,
  key: 'compileArgs' | 'anttArgs' | 'x86RunArgs' | 'x86Args',
  source: string,
): { [P in typeof key]?: string[] } {
  const value = request[key]
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.${key} must be an array of strings when set`)
  }
  const entries: readonly unknown[] = value
  const items: string[] = []
  for (const item of entries) {
    if (typeof item !== 'string') {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.${key} must be an array of strings when set`)
    }
    items.push(item)
  }
  return { [key]: items }
}

function optionalRequestMode(request: Record<string, unknown>, source: string): { mode?: 'proved' | 'unproved' } {
  const value = request['mode']
  if (value === undefined) return {}
  if (value !== 'proved' && value !== 'unproved') {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.mode must be "proved" or "unproved" when set`)
  }
  return { mode: value }
}

function optionalRequestObligations(request: Record<string, unknown>, source: string): { obligations?: RattleObligationInput[] } {
  const value = request['obligations']
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.obligations must be an array when set`)
  }
  const obligations: RattleObligationInput[] = []
  for (const item of value) {
    if (!isPlainObject(item) || typeof item['id'] !== 'string' || typeof item['statement'] !== 'string') {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `${source}.request.obligations entries must carry string id and statement`)
    }
    obligations.push({ id: item['id'], statement: item['statement'] })
  }
  return { obligations }
}

/**
 * Render a concise human-readable summary of a gate report.
 * @param report - gate report to summarize.
 * @returns Text suitable for CLI standard output.
 */
export function formatRattleGateSummary(report: RattleGateReport): string {
  const lines = [
    `Rattle gate: ${report.allowed ? 'GREEN' : 'RED'} (${report.contractId || 'unknown contract'})`,
    `  scaffold: ${report.scaffoldVersion}`,
    `  generatedAt: ${report.generatedAt}`,
    `  bundleHash: ${report.bundleHash ?? 'n/a'}`,
    `  sourceHash: ${report.sourceHash ?? 'n/a'}`,
  ]
  for (const stage of report.stages) {
    lines.push(`  ${stage.id}: ${stage.status} — ${stage.summary}`)
  }
  if (report.violations.length > 0) {
    lines.push('  violations:')
    for (const violation of report.violations) {
      lines.push(`    - ${violation.code}: ${violation.message}`)
    }
  }
  if (report.error !== undefined) {
    lines.push(`  error: ${report.error.code}: ${report.error.message}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Deterministic summary of a report for tests and logs without timestamps.
 * @param report - gate report.
 * @returns Canonical JSON digest of the allowed decision and stages.
 */
export function rattleGateDecisionDigest(report: RattleGateReport): string {
  return sha256Hex(canonicalJson({
    allowed: report.allowed,
    stages: report.stages.map(stage => ({ id: stage.id, status: stage.status })),
    violations: report.violations.map(item => item.code),
  }))
}

/** Re-exported for callers constructing config files without importing rattle.ts. */
export type { RattleObligationInput }
