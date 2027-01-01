/**
 * Public types and typed errors for platform operations (signing, update channels,
 * crash/performance observability and release automation on macOS and Linux).
 *
 * @module @deepseek-ai/dsh-platform-ops/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Machine-readable error codes for platform operations. */
export type PlatformOpsErrorCode =
  | 'INVALID_OPS_CONFIG'
  | 'INVALID_RELEASE_PLAN'
  | 'INVALID_OBSERVABILITY_INPUT'

/** Typed error for platform operations input and configuration failures. */
export class PlatformOpsError extends HarnessError {
  /** Stable machine code. */
  override readonly code: PlatformOpsErrorCode

  /**
   * Construct a platform operations error.
   * @param message - human-readable message.
   * @param code - stable error code.
   */
  constructor(message: string, code: PlatformOpsErrorCode) {
    super(message, code)
    this.name = 'PlatformOpsError'
    this.code = code
  }
}

/** Update channel identifier shared with the desktop client (`stable`, `develop`, `nightly`). */
export type OpsUpdateChannel = 'stable' | 'develop' | 'nightly'

/** Desktop release platform scope; Windows Beta is explicitly out of scope. */
export type OpsReleasePlatform = 'darwin' | 'linux' | 'win32'

/** One installer or checksum asset attached to a release plan. */
export interface ReleaseAssetInput {
  /** Asset file name (for example `TwinsEarth-Harness-3.5.0-linux-x86_64.AppImage`). */
  readonly name: string
  /** Asset byte size (`0` when unknown). */
  readonly size: number
  /** Optional SHA-256 digest, either bare 64-hex or `sha256:<hex>`. */
  readonly sha256?: string | undefined
  /** Optional download URL for reference in audit output. */
  readonly url?: string | undefined
}

/** Signature and notarization verification facts for a macOS bundle or DMG. */
export interface MacosSignatureVerification {
  /** Whether macOS signing tools actually ran against the artifact. */
  readonly checked: boolean
  /** Whether `codesign --verify --deep --strict` succeeded. */
  readonly signatureValid: boolean
  /** Whether `spctl --assess --type execute` (Gatekeeper) accepted the artifact. */
  readonly gatekeeperAccepted: boolean
  /** Whether notarization ticket validation (`stapler validate`) succeeded. */
  readonly notarized: boolean
  /** TeamIdentifier reported by `codesign -dv` when available. */
  readonly teamIdentifier?: string | undefined
  /** Signing authority chain reported by `codesign -dv` when available. */
  readonly authority?: string | undefined
  /** Human-readable verification summary. */
  readonly detail: string
}

/** Result of verifying a Linux AppImage file on disk. */
export interface AppImageVerification {
  /** Whether ELF header, AppImage type magic and expected digest all passed. */
  readonly ok: boolean
  /** Inspected file path. */
  readonly path: string
  /** Computed lowercase hex SHA-256 digest. */
  readonly sha256: string
  /** File size in bytes. */
  readonly size: number
  /** Whether the first four bytes are the ELF magic `0x7fELF`. */
  readonly elfHeader: boolean
  /** Whether bytes 8..10 carry AppImage type-1/type-2 magic (`AI\x01` or `AI\x02`). */
  readonly appImageMagic: boolean
  /** Whether the file currently has at least one executable mode bit set. */
  readonly executable: boolean
  /** Human-readable verification summary. */
  readonly detail: string
}

/** Input for evaluating one Desktop release plan before publication. */
export interface ReleasePlanInput {
  /** Git tag (for example `v3.5.0-beta` or `v3.5.0`). */
  readonly tagName: string
  /** Package version without leading `v` (for example `3.5.0-beta` or `3.5.0`). */
  readonly version: string
  /** Whether this is a prerelease (Beta). */
  readonly prerelease: boolean
  /** Whether the GitHub release is still a draft. */
  readonly draft?: boolean | undefined
  /** Update channel this package/build is configured to follow. */
  readonly channel: OpsUpdateChannel
  /** Host platform the package targets. */
  readonly targetPlatform: OpsReleasePlatform
  /** Host architecture (`arm64` for macOS, `x64` for Linux x86_64). */
  readonly arch: string
  /** Assets attached to the release. */
  readonly assets: readonly ReleaseAssetInput[]
  /** Optional macOS signature verification evidence. */
  readonly macosSignature?: MacosSignatureVerification | undefined
  /** Optional observability budget report that must be green when supplied. */
  readonly crashBudget?: ObservabilityBudgetReport | undefined
}

/** One release gate violation. */
export interface ReleaseGateViolation {
  /** Stable violation code. */
  readonly code: string
  /** Human-readable explanation. */
  readonly message: string
}

/** Deterministic release preflight decision. */
export interface ReleasePlanDecision {
  /** Whether every release gate passed. */
  readonly allowed: boolean
  /** Channel selected by the caller. */
  readonly channel: OpsUpdateChannel
  /** Channel implied by release kind (`develop` for Beta, `stable` for formal). */
  readonly expectedChannel: OpsUpdateChannel
  /** Selected installer asset name when found. */
  readonly assetName?: string | undefined
  /** Environment variables packaging must set (`DSH_DESKTOP_UPDATE_CHANNEL`). */
  readonly packagingEnv: Readonly<Record<string, string>>
  /** All violations found (`[]` when allowed). */
  readonly violations: readonly ReleaseGateViolation[]
}

/** Options for `verifyMacOSBundle` and `verifyMacOSAppBundle`. */
export interface VerifyMacOSBundleOptions {
  /** Require `spctl` Gatekeeper acceptance (default `true`). */
  readonly requireGatekeeper?: boolean | undefined
  /** Require `xcrun stapler validate` notarization (default `true`). */
  readonly requireNotarization?: boolean | undefined
  /** Per-command timeout in milliseconds (default 120000). */
  readonly timeoutMs?: number | undefined
}

/** Options for verifying a Linux AppImage on disk. */
export interface VerifyAppImageOptions {
  /** Expected SHA-256 digest (bare hex or `sha256:` prefixed); omitted skips digest equality. */
  readonly expectedSha256?: string | undefined
  /** Set `0o755` when no executable bit is present (default `false`). */
  readonly ensureExecutable?: boolean | undefined
}

/** Aggregated crash summary derived from Desktop `crash-*.log` reports. */
export interface CrashSummary {
  /** Total valid crash reports parsed. */
  readonly total: number
  /** Count per crash source (`host`, `web-boot`, `renderer`, `main`). */
  readonly bySource: Readonly<Record<string, number>>
  /** Count per crash phase (`startup`, `running`). */
  readonly byPhase: Readonly<Record<string, number>>
  /** Count per application version. */
  readonly byVersion: Readonly<Record<string, number>>
  /** Top normalized error signatures ordered by frequency, bounded to 10. */
  readonly topSignatures: readonly CrashSignatureCount[]
}

/** Frequency entry for one normalized crash signature. */
export interface CrashSignatureCount {
  /** Short content hash of the normalized error signature. */
  readonly signature: string
  /** Number of crashes sharing this signature. */
  readonly count: number
  /** First line of the normalized error message (truncated). */
  readonly sample: string
}

/** Percentile statistics for one performance metric in milliseconds. */
export interface PerfStats {
  /** Metric name. */
  readonly metric: string
  /** Number of samples currently retained. */
  readonly count: number
  /** Arithmetic mean in ms. */
  readonly meanMs: number
  /** 50th percentile in ms (nearest-rank). */
  readonly p50Ms: number
  /** 95th percentile in ms (nearest-rank). */
  readonly p95Ms: number
  /** 99th percentile in ms (nearest-rank). */
  readonly p99Ms: number
  /** Maximum sample in ms. */
  readonly maxMs: number
}

/** Observability release budgets evaluated before promotion. */
export interface ObservabilityBudget {
  /** Maximum allowed crash-to-session ratio (0..1). */
  readonly maxCrashRate?: number | undefined
  /** Maximum allowed startup phase p95 latency in ms. */
  readonly maxStartupP95Ms?: number | undefined
  /** Maximum allowed default operation p95 latency in ms. */
  readonly maxOperationP95Ms?: number | undefined
  /** Metric name for the startup budget (default `app.startup`). */
  readonly startupMetric?: string | undefined
  /** Metric name for the operation budget (default `turn.duration`). */
  readonly operationMetric?: string | undefined
}

/** Result of evaluating observability budgets. */
export interface ObservabilityBudgetReport {
  /** Whether all configured budgets passed. */
  readonly ok: boolean
  /** Budget violations found. */
  readonly violations: readonly ReleaseGateViolation[]
  /** Crash summary evaluated. */
  readonly crashSummary: CrashSummary
  /** Performance statistics evaluated. */
  readonly perfStats: readonly PerfStats[]
  /** Computed crash-to-session ratio (`0` when sessions unknown and crashes zero). */
  readonly crashRate: number
  /** Denominator used for crash rate when provided. */
  readonly sessions?: number | undefined
}

/** Options for `PlatformOpsService.evaluateObservability`. */
export interface EvaluateObservabilityOptions {
  /** Raw `crash-*.log` contents to include. */
  readonly crashTexts?: readonly string[] | undefined
  /** Directory containing `crash-*.log` files to read. */
  readonly crashDirectory?: string | undefined
  /** Completed session count denominator for crash rate. */
  readonly sessions?: number | undefined
}

/** Service configuration for `ctx.platformOps`. */
export interface PlatformOpsConfig {
  /** Directory for the hash-chained audit log; defaults under cwd when empty. */
  readonly dataDir: string
  /** Per-metric ring buffer capacity for performance samples (default 1000). */
  readonly maxPerfSamples: number
  /** Require notarization for stable macOS releases (default `true`). */
  readonly requireNotarizedForStableMac: boolean
}
