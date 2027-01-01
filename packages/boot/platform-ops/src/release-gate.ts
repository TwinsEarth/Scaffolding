/**
 * Pure release preflight gates for macOS and Linux packages: update channel policy,
 * explicit ban on Windows Beta artifacts, installer selection and digest/signature
 * evidence, and observability budget integration.
 *
 * @module @deepseek-ai/dsh-platform-ops/release-gate
 */

import type {
  OpsUpdateChannel,
  ReleaseAssetInput,
  ReleaseGateViolation,
  ReleasePlanDecision,
  ReleasePlanInput,
} from './types.ts'

/** Options for `evaluateReleasePlan`. */
export interface EvaluateReleaseGateOptions {
  /** Require notarization for formal (stable) macOS releases (default `true`). */
  readonly requireNotarizedForStableMac?: boolean | undefined
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

/**
 * Normalize a SHA-256 digest to lowercase bare hex.
 * @param input - bare hex or `sha256:<hex>` digest.
 * @returns lowercase 64-char hex, or `undefined` when malformed or absent.
 */
export function normalizeSha256(input: string | undefined): string | undefined {
  if (input === undefined) return undefined
  const bare = input.replace(/^sha256:/iu, '')
  return /^[a-f0-9]{64}$/iu.test(bare) ? bare.toLowerCase() : undefined
}

/**
 * Map a release kind to its update channel (`develop` for Beta, `stable` for formal).
 * @param prerelease - whether the release is a prerelease.
 * @returns expected update channel.
 */
export function expectedChannelForRelease(prerelease: boolean): OpsUpdateChannel {
  return prerelease ? 'develop' : 'stable'
}

/**
 * Compute packaging environment variables required for an update channel.
 * Formal `stable` builds omit `DSH_DESKTOP_UPDATE_CHANNEL` (desktop defaults to `stable`).
 * @param channel - target update channel.
 * @returns environment variables packaging must apply.
 */
export function packagingChannelEnv(channel: OpsUpdateChannel): Record<string, string> {
  if (channel === 'stable') return {}
  return { DSH_DESKTOP_UPDATE_CHANNEL: channel }
}

function installerPattern(platform: ReleasePlanInput['targetPlatform'], arch: string): RegExp | undefined {
  if (platform === 'darwin' && arch === 'arm64') {
    return /^TwinsEarth-Harness-.+-mac(?:OS)?-arm64(?:-unsigned|-unnotarized)?\.dmg$/iu
  }
  if (platform === 'linux' && arch === 'x64') return /^TwinsEarth-Harness-.+-linux-x86_64(?:-unsigned|-unnotarized)?\.AppImage$/iu
  if (platform === 'win32') return /^TwinsEarth-Harness-.+-win-x64-unsigned\.exe$/iu
  return undefined
}

/**
 * Select the desktop installer asset for a target platform and architecture.
 * @param assets - release assets.
 * @param platform - target platform.
 * @param arch - target architecture.
 * @returns matching installer asset, or `undefined`.
 */
export function selectInstallerAsset(
  assets: readonly ReleaseAssetInput[],
  platform: ReleasePlanInput['targetPlatform'],
  arch: string,
): ReleaseAssetInput | undefined {
  const pattern = installerPattern(platform, arch)
  if (pattern === undefined) return undefined
  return assets.find(asset => pattern.test(asset.name))
}

function pushViolation(list: ReleaseGateViolation[], code: string, message: string): void {
  list.push({ code, message })
}

/**
 * Evaluate a Desktop release plan before publication. Pure and deterministic; never
 * contacts GitHub and never modifies release assets.
 * @param input - release metadata, target platform and evidence.
 * @param options - gate thresholds.
 * @returns structured decision with violations and packaging env.
 */
export function evaluateReleasePlan(input: ReleasePlanInput, options: EvaluateReleaseGateOptions = {}): ReleasePlanDecision {
  const requireNotarized = options.requireNotarizedForStableMac ?? true
  const violations: ReleaseGateViolation[] = []
  const expected = expectedChannelForRelease(input.prerelease)
  const selected = selectInstallerAsset(input.assets, input.targetPlatform, input.arch)

  if (!SEMVER_RE.test(input.version) || input.tagName !== `v${input.version}`) {
    pushViolation(violations, 'TAG_VERSION_MISMATCH', `tag ${input.tagName} must equal v<version> for ${input.version}`)
  }
  if (input.draft === true) {
    pushViolation(violations, 'RELEASE_DRAFT_FORBIDDEN', 'draft releases cannot pass the publication gate')
  }
  if (input.channel !== expected) {
    pushViolation(violations, 'CHANNEL_RELEASE_MISMATCH', `channel ${input.channel} does not match expected ${expected}`)
  }
  if (input.prerelease !== input.version.includes('-')) {
    pushViolation(violations, 'PRERELEASE_FLAG_MISMATCH', 'prerelease flag disagrees with the version prerelease suffix')
  }

  // Policy: Windows Beta is not run. Formal Windows releases are not affected by this rule.
  if (input.targetPlatform === 'win32' && input.prerelease) {
    pushViolation(violations, 'WINDOWS_BETA_FORBIDDEN', 'Windows Beta packages are outside the current release scope')
  }
  if (input.prerelease && input.assets.some(asset => /\.exe$/iu.test(asset.name))) {
    pushViolation(
      violations,
      'WINDOWS_BETA_ASSET_ATTACHED',
      'a Windows .exe installer is attached to a Beta release',
    )
  }

  if (selected === undefined) {
    pushViolation(
      violations,
      'INSTALLER_ASSET_MISSING',
      `no installer asset for ${input.targetPlatform}/${input.arch}`,
    )
  } else {
    if (normalizeSha256(selected.sha256) === undefined) {
      pushViolation(violations, 'INSTALLER_SHA256_MISSING', `asset ${selected.name} lacks a valid SHA-256 digest`)
    }
    if (input.targetPlatform === 'darwin') {
      const lowerName = selected.name.toLowerCase()
      const unsignedNamed = lowerName.endsWith('-unsigned.dmg') || lowerName.endsWith('-unnotarized.dmg')
      const signatureRequired = !lowerName.endsWith('-unsigned.dmg') || input.channel === 'stable' || input.macosSignature !== undefined
      const sig = input.macosSignature
      if (signatureRequired && sig === undefined) {
        pushViolation(violations, 'MACOS_SIGNATURE_REQUIRED', `signed/stable asset ${selected.name} lacks signature evidence`)
      } else if (sig !== undefined) {
        if (!sig.checked || !sig.signatureValid) {
          pushViolation(violations, 'MACOS_SIGNATURE_INVALID', 'codesign verification did not succeed')
        }
        if ((!unsignedNamed || input.channel === 'stable') && sig.checked && !sig.gatekeeperAccepted) {
          pushViolation(violations, 'MACOS_GATEKEEPER_REJECTED', 'spctl Gatekeeper assessment did not accept the app')
        }
        if (input.channel === 'stable' && requireNotarized && !sig.notarized) {
          pushViolation(violations, 'MACOS_NOTARIZATION_REQUIRED', 'stable macOS releases require notarization')
        }
      }
    }
  }

  if (input.crashBudget !== undefined && !input.crashBudget.ok) {
    pushViolation(violations, 'OBSERVABILITY_BUDGET_FAILED', 'crash or performance budget failed before release')
  }

  return {
    allowed: violations.length === 0,
    channel: input.channel,
    expectedChannel: expected,
    ...(selected === undefined ? {} : { assetName: selected.name }),
    packagingEnv: packagingChannelEnv(input.channel),
    violations,
  }
}
