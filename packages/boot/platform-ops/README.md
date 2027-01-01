---
description: "Platform operations for macOS and Linux: release preflight and update channel policy (no Windows Beta), codesign/notarization and AppImage integrity verification, crash and performance observability budgets, and auditable release automation."
kind: "package-reference"
---

# @deepseek-ai/dsh-platform-ops

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.platformOps` (`PlatformOpsService`) for P2-4 platform operations. By current release convention Windows Beta is out of scope: release preflight and the desktop client update feed (`apps/desktop/src/client-update.ts`) focus on macOS (`mac-arm64` DMG, unsigned or signed) and Linux (`linux-x64` AppImage, `TwinsEarth-Harness-<version>-linux-x86_64.AppImage`) while formal Windows stable releases remain unaffected. The plugin combines deterministic release/channel gates, real `codesign`/`spctl`/`stapler` checks on macOS hosts, ELF/AppImage-magic/SHA-256 verification for Linux AppImages, crash-report aggregation and bounded performance percentile budgets, and a tamper-evident hash-chained audit log reused from `dsh-extension-trust`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `PlatformOpsService` opt-in with a persistent audit directory (never auto-mounted into base profiles by default):

```ts
import { Context } from '@deepseek-ai/cordis'
import PlatformOpsService from '@deepseek-ai/dsh-platform-ops'

const ctx = new Context()
await ctx.plugin(PlatformOpsService, { dataDir: '/var/lib/scaffold/platform-ops' })

// 1. Preflight a Linux Beta package for the develop channel (Windows Beta is rejected).
const betaDecision = ctx.platformOps.evaluateReleasePlan({
  tagName: 'v3.5.0-beta',
  version: '3.5.0-beta',
  prerelease: true,
  channel: 'develop',
  targetPlatform: 'linux',
  arch: 'x64',
  assets: [{
    name: 'TwinsEarth-Harness-3.5.0-beta-linux-x86_64.AppImage',
    size: 123456789,
    sha256: `sha256:${'a'.repeat(64)}`,
  }],
})
console.log(betaDecision.allowed, betaDecision.packagingEnv) // true, { DSH_DESKTOP_UPDATE_CHANNEL: 'develop' }

// 2. Verify a downloaded Linux AppImage on disk and macOS bundles on a macOS host.
const imageCheck = await ctx.platformOps.verifyLinuxAppImage('./TwinsEarth-Harness-3.5.0-beta-linux-x86_64.AppImage', {
  expectedSha256: `${'a'.repeat(64)}`,
  ensureExecutable: true,
})
const macSig = ctx.platformOps.verifyMacOSBundle('/Applications/TwinsEarth Harness.app')
console.log(imageCheck.ok, macSig.checked)

// 3. Crash and performance budgets feeding release decisions.
ctx.platformOps.recordPerformance('app.startup', 420)
ctx.platformOps.recordPerformance('turn.duration', 180)
const obs = await ctx.platformOps.evaluateObservability(
  { maxStartupP95Ms: 2000, maxOperationP95Ms: 5000 },
  { sessions: 100 },
)
console.log(obs.ok, ctx.platformOps.verifyAuditChain().ok)
```

Configuration (`PlatformOpsService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''` (resolved to `<cwd>/.scaffold/platform-ops`) | Directory for hash-chained `audit.jsonl`. |
| `maxPerfSamples` | `1000` | Per-metric in-memory ring buffer capacity. |
| `requireNotarizedForStableMac` | `true` | Require `notarized: true` for `stable` channel macOS releases. |

## Signing, update channels and release gates

- **Desktop client update alignment** (`apps/desktop/src/client-update.ts`): `selectAsset` now matches Linux `-linux-x86_64(-unsigned|-unnotarized)?.AppImage` on `linux`/`x64`, macOS `-mac(OS)?-arm64(-unsigned|-unnotarized)?.dmg` matching electron-builder's three `output.suffix` modes (`''`, `-unsigned`, `-unnotarized`), and stable Windows `-win-x64-unsigned.exe`; `parseReleases` drops prerelease entries on `win32` so Windows never surfaces Beta on `stable`, `develop` or `nightly`. `resolveUpdatePlatformKey('linux', 'x64')` returns `'linux-x64'`, `pruneUpdateCache` recognizes AppImage installers, and `promptInstaller` sets `0o755` on downloaded AppImages before `shell.openPath`.
- **Channel rules**: Beta (`prerelease: true` and prerelease version suffix) requires `channel: 'develop'` and produces `packagingEnv` `{ DSH_DESKTOP_UPDATE_CHANNEL: 'develop' }`; formal `stable` releases require `channel: 'stable'` and produce `{}` (desktop defaults to `stable`).
- **Windows Beta ban**: `targetPlatform: 'win32'` with `prerelease: true` fails with `WINDOWS_BETA_FORBIDDEN`, and any `.exe` asset attached to a Beta release fails with `WINDOWS_BETA_ASSET_ATTACHED`. Formal stable Windows plans are allowed by these specific rules.
- **Digest gate**: the selected installer asset must carry a valid 64-hex SHA-256 (`sha256:` prefix accepted); missing or malformed digests fail with `INSTALLER_SHA256_MISSING`.
- **macOS signature policy**: `-unsigned.dmg` Beta assets may pass on `develop` without signature evidence (when evidence is supplied, `checked && signatureValid` must hold). `-unnotarized.dmg` (codesigned but unnotarized) requires `checked && signatureValid` on `develop` without requiring `spctl` notarization. Signed-named DMGs (no unsigned/unnotarized suffix) and `stable` macOS plans require `checked && signatureValid` and `gatekeeperAccepted` (for non-unsigned/non-unnotarized or `stable` assets), plus notarization on `stable` (when `requireNotarizedForStableMac` is true). Calling `verifyMacOSAppBundle` on a non-macOS host returns `checked: false` and `signatureValid: false` and never invokes Apple tools (fail-closed). For pure/test use with a custom `CommandRunner`, call the exported `verifyMacOSAppBundle(path, options, deps)` function directly.
- **Observability budget policy**: `evaluateObservability` aggregates crash summaries and performance stats and enforces configured budgets; setting a latency budget with zero samples for that metric fails closed (`STARTUP_METRIC_MISSING` / `OPERATION_METRIC_MISSING`). Passing `crashBudget` into `evaluateReleasePlan` blocks publication whenever `crashBudget.ok` is false.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — release/channel/asset/signature/observability interfaces and `PlatformOpsError` (extends `HarnessError`).
- `src/release-gate.ts` — pure deterministic `evaluateReleasePlan`, `normalizeSha256`, `selectInstallerAsset`, `expectedChannelForRelease` and `packagingChannelEnv`.
- `src/signature.ts` — `verifyMacOSAppBundle` (`codesign --verify --deep --strict`, `codesign -dv` authority/TeamIdentifier parsing, `spctl --assess --type execute`, `xcrun stapler validate`) and `verifyAppImageFile` (chunked SHA-256 via file handle, ELF magic `0x7fELF`, AppImage `AI\x01`/`AI\x02` type magic at bytes 8..10, executable mode check or optional `0o755` chmod).
- `src/observability.ts` — `parseCrashReport`/`summarizeCrashReports` matching the exact `crash-*.log` header and `--- error ---` layout of `apps/desktop/src/crash-report.ts`, bounded `PerformanceTracker` (nearest-rank p50/p95/p99), and `evaluateObservabilityBudgets`.
- `src/service.ts` — `PlatformOpsService` (`ctx.platformOps`), reusing `HashChainAuditLog` from `@deepseek-ai/dsh-extension-trust` so release preflights, signature/AppImage checks and observability evaluations survive process restarts verifiable.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- macOS signature, Gatekeeper and stapler checks execute Apple command-line tools only on real macOS hosts; on Linux CI they fail closed (`checked: false`). Off-Mac release plans must attach evidence produced on a macOS build worker. The package does not perform Apple notarization submissions itself; `apps/desktop/scripts/notarize-macos.mjs` remains the notarization executor.
- Linux AppImage verification checks file integrity and AppImage container magic, not cryptographic GPG/AppImage signing keys; publisher-level SHA-512 update metadata signing and COS uploads remain in `apps/desktop-publisher`.
- Performance samples are held in an in-memory per-process ring buffer and are not automatically fed by `telemetry/otel` or desktop IPC; callers record samples and pass session denominators. `evaluateReleasePlan` does not upload GitHub Release assets, edit release flags or roll COS channels — publication and rollback executors remain the existing `apps/desktop` scripts.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
