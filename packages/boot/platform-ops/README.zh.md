---
description: "macOS 与 Linux 平台运维：发布预检与更新渠道策略（不做 Windows Beta）、codesign 与公证和 AppImage 完整性核验、崩溃与性能观测预算，以及带哈希链审计的发布自动化。"
kind: "package-reference"
---

# @deepseek-ai/dsh-platform-ops

[English](README.md) | 中文

## 概述

本插件为 P2-4 平台运维提供 `ctx.platformOps`（`PlatformOpsService`）。按当前发布约定，Windows Beta 不在范围内：发布预检与桌面客户端更新源（`apps/desktop/src/client-update.ts`）聚焦 macOS（`mac-arm64` DMG，含 unsigned 或签名版）与 Linux（`linux-x64` AppImage，即 `TwinsEarth-Harness-<version>-linux-x86_64.AppImage`），同时不影响 Windows 正式稳定版发布。本插件把确定性的发布与渠道门禁、macOS 真机上的 `codesign`/`spctl`/`stapler` 核验、Linux AppImage 的 ELF/魔数/SHA-256 校验、崩溃报告聚合与有界性能分位数预算，以及复用 `dsh-extension-trust` 的哈希链防篡改审计组合在一起。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

以显式 opt-in 方式挂载 `PlatformOpsService` 并指定持久化审计目录（默认不自动挂进任何 base profile）：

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

配置项（`PlatformOpsService.Config`）：

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''`（解析为 `<cwd>/.scaffold/platform-ops`） | 哈希链 `audit.jsonl` 所在目录。 |
| `maxPerfSamples` | `1000` | 每个指标的内存环形缓冲容量。 |
| `requireNotarizedForStableMac` | `true` | 要求 `stable` 渠道的 macOS 发布必须 `notarized: true`。 |

## 签名、更新渠道与发布门禁

- **与桌面客户端更新逻辑对齐**（`apps/desktop/src/client-update.ts`）：`selectAsset` 现在支持 `linux`/`x64` 下的 `-linux-x86_64(-unsigned|-unnotarized)?.AppImage`、macOS 的 `-mac(OS)?-arm64(-unsigned|-unnotarized)?.dmg`（与 electron-builder 的三种 `output.suffix` 模式 `''`、`-unsigned`、`-unnotarized` 完全一致），以及 Windows 正式版的 `-win-x64-unsigned.exe`；`parseReleases` 在 `win32` 上直接剔除 prerelease 条目，使 Windows 在 `stable`、`develop`、`nightly` 三个渠道都看不到 Beta。`resolveUpdatePlatformKey('linux', 'x64')` 返回 `'linux-x64'`，`pruneUpdateCache` 能识别 AppImage 安装包，`promptInstaller` 在调用 `shell.openPath` 前会把下载的 AppImage 权限改为 `0o755`。
- **渠道规则**：Beta（`prerelease: true` 且版本号带 prerelease 后缀）必须使用 `channel: 'develop'`，并产出 `packagingEnv` `{ DSH_DESKTOP_UPDATE_CHANNEL: 'develop' }`；正式版 `stable` 必须使用 `channel: 'stable'` 并产出 `{}`（桌面端默认即 `stable`）。
- **禁止 Windows Beta**：`targetPlatform: 'win32'` 且 `prerelease: true` 返回 `WINDOWS_BETA_FORBIDDEN`；任何挂在 Beta Release 下的 `.exe` 资产都会触发 `WINDOWS_BETA_ASSET_ATTACHED`。上述规则不影响 Windows 正式稳定版通过门禁。
- **哈希门禁**：选中的安装包资产必须携带合法的 64 位十六进制 SHA-256（兼容 `sha256:` 前缀）；缺失或格式非法报 `INSTALLER_SHA256_MISSING`。
- **macOS 签名策略**：`-unsigned.dmg` Beta 资产可在 `develop` 渠道不提供签名证据通过（若提供证据则须满足 `checked && signatureValid`）。`-unnotarized.dmg`（已签名但未公证）在 `develop` 渠道要求 `checked && signatureValid`，不强制要求 `spctl` 公证评估。无 unsigned/unnotarized 后缀的签名 DMG 与 `stable` 渠道的 macOS 计划必须满足 `checked && signatureValid` 和 `gatekeeperAccepted`（非 unsigned/non-unnotarized 或 `stable` 资产），且 `stable` 在开启 `requireNotarizedForStableMac` 时必须公证通过。在非 macOS 主机上调用 `verifyMacOSAppBundle` 会返回 `checked: false` 与 `signatureValid: false`，且绝不调用 Apple 工具（失败关闭）。需要自定义 `CommandRunner` 的测试或纯函数调用，可直接使用导出的 `verifyMacOSAppBundle(path, options, deps)`。
- **观测预算策略**：`evaluateObservability` 聚合崩溃汇总与性能统计并检查预算；若配置了某项延迟预算但该指标没有任何样本，则失败关闭（`STARTUP_METRIC_MISSING` / `OPERATION_METRIC_MISSING`）。把 `crashBudget` 传给 `evaluateReleasePlan` 时，只要 `crashBudget.ok` 为 false 就会阻止发布。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` — 发布/渠道/资产/签名/观测接口与 `PlatformOpsError`（继承 `HarnessError`）。
- `src/release-gate.ts` — 纯函数且确定性的 `evaluateReleasePlan`、`normalizeSha256`、`selectInstallerAsset`、`expectedChannelForRelease` 与 `packagingChannelEnv`。
- `src/signature.ts` — `verifyMacOSAppBundle`（`codesign --verify --deep --strict`、`codesign -dv` 解析 Authority 与 TeamIdentifier、`spctl --assess --type execute`、`xcrun stapler validate`）与 `verifyAppImageFile`（文件句柄分块计算 SHA-256、ELF 魔数 `0x7fELF`、第 8..10 字节的 AppImage `AI\x01`/`AI\x02` 魔数、可执行位检查或可选改为 `0o755`）。
- `src/observability.ts` — `parseCrashReport`/`summarizeCrashReports` 精确匹配 `apps/desktop/src/crash-report.ts` 写出的 `crash-*.log` 头部与 `--- error ---` 布局，有界 `PerformanceTracker`（最近秩 p50/p95/p99）以及 `evaluateObservabilityBudgets`。
- `src/service.ts` — `PlatformOpsService`（`ctx.platformOps`），复用 `@deepseek-ai/dsh-extension-trust` 的 `HashChainAuditLog`，使发布预检、签名/AppImage 核验和观测预算评估在进程重启后仍可验证完整性。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- macOS 签名、Gatekeeper 与 stapler 核验只在真实 macOS 主机上执行 Apple 命令行工具；在 Linux CI 上会失败关闭（`checked: false`）。非 Mac 上的发布计划必须附上来自 macOS 构建机的真实验证证据。本包本身不负责向苹果提交公证，`apps/desktop/scripts/notarize-macos.mjs` 仍是公证执行器。
- Linux AppImage 核验检查文件完整性与 AppImage 容器魔数，不验证 GPG 或 AppImage 签名密钥；发布端的 SHA-512 更新元数据与 COS 上传仍由 `apps/desktop-publisher` 负责。
- 性能样本保存在进程内的内存环形缓冲中，尚未自动接入 `telemetry/otel` 或桌面 IPC；需由调用方记录样本并传入会话数分母。`evaluateReleasePlan` 不会上传 GitHub Release 资产、修改 release 标记或切换 COS 渠道——发布与回滚执行器仍是现有的 `apps/desktop` 脚本。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
