/**
 * `@deepseek-ai/dsh-platform-ops` — macOS and Linux platform operations (P2-4).
 *
 * @module @deepseek-ai/dsh-platform-ops
 */

export { PlatformOpsService as default, PlatformOpsService } from './service.ts'

export {
  evaluateReleasePlan,
  expectedChannelForRelease,
  normalizeSha256,
  packagingChannelEnv,
  selectInstallerAsset,
  type EvaluateReleaseGateOptions,
} from './release-gate.ts'

export {
  defaultCommandRunner,
  type CommandResult,
  type CommandRunner,
  type MacOSVerifyDeps,
  verifyAppImageFile,
  verifyMacOSAppBundle,
} from './signature.ts'

export {
  evaluateObservabilityBudgets,
  parseCrashReport,
  type ParsedCrashReport,
  PerformanceTracker,
  readCrashReportsFromDirectory,
  summarizeCrashReports,
} from './observability.ts'

export { PlatformOpsError } from './types.ts'
export type {
  AppImageVerification,
  CrashSignatureCount,
  CrashSummary,
  EvaluateObservabilityOptions,
  MacosSignatureVerification,
  ObservabilityBudget,
  ObservabilityBudgetReport,
  OpsReleasePlatform,
  OpsUpdateChannel,
  PerfStats,
  PlatformOpsConfig,
  PlatformOpsErrorCode,
  ReleaseAssetInput,
  ReleaseGateViolation,
  ReleasePlanDecision,
  ReleasePlanInput,
  VerifyAppImageOptions,
  VerifyMacOSBundleOptions,
} from './types.ts'
