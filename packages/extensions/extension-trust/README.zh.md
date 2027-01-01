---
description: "扩展信任与兼容治理：插件、MCP、connector 与 Skill 的统一能力清单，权限授权，Ed25519 签名与白名单，上游 DSH rc 契约测试，灰度与一键回滚。"
kind: "package-reference"
---

# @deepseek-ai/dsh-extension-trust

[English](README.md) | 中文

## 概述

该插件提供 `ctx.extensionTrust`（`ExtensionTrustService`）。它定义统一的 capability manifest，覆盖插件、MCP server、connector 与 Skill 的文件、网络、凭据和执行权限，并从各自的来源格式提取清单；执行白名单或 Ed25519 签名信任；采集工作区基线并针对上游 DSH rc 升级运行支持限定豁免的契约测试；同时管理持久化灰度、一键回滚与防篡改的哈希链审计日志。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

按数据目录与信任策略挂载 `ExtensionTrustService`：

```ts
import { Context } from '@deepseek-ai/cordis'
import ExtensionTrustService, { manifestFromMcpServer } from '@deepseek-ai/dsh-extension-trust'

const ctx = new Context()
await ctx.plugin(ExtensionTrustService, {
  dataDir: '/var/lib/scaffold/extension-trust',
  mode: 'signature-or-allowlist',
  trustedKeys: { 'd8f2...': process.env.EXTENSION_SIGNING_PUBLIC_KEY_PEM ?? '' },
  allowlist: ['plugin:@deepseek-ai/*'],
  blocklist: ['plugin:untrusted-plugin'],
})

const manifestInput = manifestFromMcpServer('fs', { command: 'node', args: ['server.js'], env: { FS_TOKEN: 'secret' } })
// The raw env value is never written into the manifest; only the ref 'env:FS_TOKEN' is recorded.

// Allow or reject a concrete runtime operation against manifest + rollout + trust policy.
const decision = ctx.extensionTrust.authorize({
  manifest: manifestInput,
  operation: { kind: 'exec.spawn', target: 'node' },
})
if (!decision.allowed) console.log(decision.code, decision.reason)

// Upstream DSH rc compatibility gate (compares two workspace baselines).
const before = ctx.extensionTrust.captureBaseline('/path/to/scaffold', { dshVersion: '0.4.0-rc.1' })
const after = ctx.extensionTrust.captureBaseline('/path/to/scaffold', { dshVersion: '0.5.0-rc.1' })
const report = ctx.extensionTrust.runContractTests(before, after)
if (!report.passed) console.error(`contract gate failed: ${report.breaking.length} breaking findings`)

// Canary rollout (explicit cohort or deterministic bucket hash) and one-click rollback.
const rollout = ctx.extensionTrust.startRollout({
  kind: 'mcp',
  subjectId: 'fs',
  candidateVersion: '2.0.0',
  previousVersion: '1.9.0',
  percentage: 10,
  actor: 'operator',
})
ctx.extensionTrust.rolloutDecision('mcp', 'fs', 'user-123')
ctx.extensionTrust.rollbackRollout(rollout.id, 'operator', 'error rate spike')
```

配置（`ExtensionTrustService.Config`）：

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `dataDir` | `''`（解析为 `<cwd>/.scaffold/extension-trust`） | `rollouts.json` 与只追加 `audit.jsonl` 哈希链所在目录。 |
| `mode` | `signature-or-allowlist` | 信任模式：`allowlist`、`signature` 或 `signature-or-allowlist`。 |
| `trustedKeys` | `{}` | 用于清单验签的 keyId 到 Ed25519 SPKI 公钥 PEM 的映射。 |
| `allowlist` | `[]` | `<kind>:<id>` 格式的 subject key 匹配模式（如 `plugin:@deepseek-ai/*`、`mcp:notion`），在 allowlist 模式下受信。 |
| `blocklist` | `[]` | 始终拒绝的 subject id 模式（优先于其他所有规则）。 |
| `pinnedHashes` | `{}` | subject id 到固定 `sha256` 十六进制摘要的映射；固定摘要的 subject 必须提供匹配哈希。 |
| `allowUnsignedBuiltin` | `true` | 在非纯签名模式下是否允许 `origin: 'builtin'` 的清单免签名通过。 |
| `allowAbsolutePaths` | `false` | 是否允许清单权限中出现绝对路径。 |
| `allowBroadFilesystem` | `false` | 是否允许清单中出现裸 `**` 或根 `/` 宽泛文件路径。 |
| `allowBroadNetwork` | `false` | 是否允许清单中出现 `*` / `0.0.0.0` 宽泛出网模式。 |
| `allowUnsandboxedExec` | `false` | 是否允许清单声明 `execution.sandbox: 'none'`。 |
| `allowHighRiskCombinations` | `false` | 是否允许宽网络 + 凭据 + shell 高危组合（默认关闭）。 |

策略保证：

- **清单规范化与卫生检查**：文件路径模式去掉前导 `./`、将 `\` 转为 `/` 并拒绝 `..` 路径穿越；凭据引用必须使用 `env:`、`credential:`、`oauth:` 或 `keychain:` scheme（拒绝 `sk-`、`ghp_` 等原始密钥前缀，拒绝内嵌 `user:pass@` 的 URL）；权限数组排序并去重。
- **高危组合拦截**：宽泛通配网络出网与凭据引用或 shell 执行同时出现时拒绝（`HIGH_RISK_COMBINATION`）；shell 执行要求显式 `exec.shell` 权限，且命令需匹配 `execution.spawn`。
- **来源提取器**：`manifestFromPluginPackage`（读取 `capabilities` / `dsh.capabilities` 与 `engines.dsh`）、`manifestFromMcpServer`（stdio `command` 转为带 `sandbox: 'required'` 的 `exec.spawn`，`env` 键名转为 `env:<KEY>` 绝不记录值，敏感请求头转为 `credential:header/<key>`，URL 转为 origin，`allowedTools` 转为 `mcp__<server>__<tool>`）、`manifestFromConnector`（`domains` 转为 origin，OAuth 引用，scope 记入 metadata）以及 `manifestFromSkill`（frontmatter `capabilities` 加 Claude 风格 `allowed-tools`，如 `Bash(git:*)`、`Read(...)`、`Write(...)`、`WebFetch(domain:...)`）。
- **信任判定顺序**：黑名单 → 固定哈希（pinned hash）→ 内置快捷放行（开启时）→ 白名单（非纯签名模式下）→ 对 `dsh-extension-trust:v1:<manifestDigest>` 的 Ed25519 验签。
- **契约测试**：检测 `SERVICE_KEY_REMOVED`、`PACKAGE_REMOVED`、`EXPORT_REMOVED`、`PEER_RANGE_UNSATISFIED`、`PEER_DEPENDENCY_REMOVED`、`ENGINE_DSH_UNSUPPORTED`、`ENGINE_RANGE_NARROWED`，以及基线 peer 约束是否拒绝目标 Cordis 版本（semver 均带 `includePrerelease: true`）。豁免仅在 `rule` 与可选 `subject` 匹配、`owner` 与 `reason` 非空且 `expiresAt` 严格晚于当前时间时生效。
- **灰度与回滚**：非显式 `cohort` 且未传 `bucketKey` 时，`rolloutDecision` 不会把流量路由到 `canary`/`rolling-out` 候选版本（避免逐次调用抖动）。`halted` 阻止该 subject；`rolled-back` 只提供 `previousVersion`，且 `authorize` 会拒绝候选版本（`ROLLOUT_ROLLED_BACK`）。`rollbackAll` 先把所有活跃回滚原子落盘再返回。
- **审计完整性**：每次信任裁决、灰度变更和回滚都会追加一条带 `prevHash` 与 `hash` 的记录并 fsync 到 `audit.jsonl`；加载时链损坏抛 `AUDIT_CORRUPT`，rollout 状态解析或结构不合法抛 `STATE_CORRUPT`（失败关闭）。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` —— capability manifest、四域权限、subject 类型（`plugin`、`mcp`、`connector`、`skill`）、信任策略与配置类型、契约基线/发现/豁免类型、灰度类型、审计条目，以及 `ExtensionTrustError`（继承 `HarnessError`）。
- `src/canonical.ts` —— 规范化 JSON（键排序、仅有限数值、通过 `WeakSet` 拒绝循环引用）、SHA-256 与规范化摘要、路径 glob 匹配（`*` 限段内、`**` 跨段）、网络条目匹配（scheme/host/port 归一化）与 subject 模式匹配。
- `src/manifest.ts` —— `validateCapabilityManifest`（规范化、限额与风险检查）、四个来源提取器、`normalizeFsPattern` 与 `authorizeManifestOperation`（`write` 蕴含 `read`、拒绝路径穿越、`exec.shell` 对照 `spawn` 与 shell 元字符检查）。
- `src/trust.ts` —— `exportPublicKeyPem`、`keyIdForPublicKey`、`signCapabilityManifest`、`verifyManifestSignature`（判别联合结果）与 `evaluateTrust`（黑名单、固定哈希、内置、白名单、签名）。
- `src/contract.ts` —— 只读 `collectWorkspaceBaseline`（扫描工作区包清单、递归解析相对 `export *` / `export {}` 重导出与 `Context` interface merge）、`compareContractBaseline`、`checkEngineDshCompatibility` 与豁免过滤。
- `src/audit.ts` —— `HashChainAuditLog`（JSONL 追加，每次写入 open/fsync/close，打开时全链校验）。
- `src/service.ts` —— `ExtensionTrustService`（`ctx.extensionTrust`）：通过临时文件 + fsync + rename 原子持久化 `rollouts.json`（失败回滚内存状态），灰度状态机，串联灰度门禁、信任门禁与权限检查的 `authorize`，以及哈希链审计写入。不声明自定义 Cordis 事件 scope。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 本包提供信任策略服务与门禁函数；它不会自动在传输层拦截 MCP 或 Skill 的执行。调用方（extensions、MCP host、Skill loader、插件加载器）必须在执行特权操作前调用 `ctx.extensionTrust.authorize(...)` 才能获得运行时强制约束。
- `collectWorkspaceBaseline` 使用轻量静态源码扫描（基于正则的导出与 `Context` interface 提取，并解析相对重导出），而不是完整的 TypeScript 类型检查器符号解析；复杂的类型重导出间接层或计算属性键不在建模范围内。
- 签名使用每次 `signManifest` 调用传入的 Ed25519 PEM 私钥；本包不运行 KMS，也不保存私钥，密钥轮换分发交由配置管理层处理。
- 哈希链审计校验的是单写者本地追加完整性；它不做跨进程复制，也不写入外部 WORM 存储。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
