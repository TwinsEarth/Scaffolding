---
description: "Scaffold 主通讯层：Agent 通信、外部 SDK 网关、审计校验与 Rattle 证明门禁。"
kind: "package-reference"
---

# `@deepseek-ai/dsh-comm`

[English](README.md) | 中文

Scaffold 主通讯层（MCL）：Agent 内部通信协议、外部 SDK 网关、共享审计哈希链，以及 Rattle 证明门禁。

本包是 Scaffold 新增包（不属于上游 `deepseek-harness`），只依赖 `@deepseek-ai/cordis` 与 Node 内置模块。

## 概述

使用 `@deepseek-ai/dsh-comm` 可为 Scaffold 组合提供主通信层：树内 Agent 路由、外部 SDK 权限网关、可校验的审计哈希链，以及带晋升门禁的 Rattle 证明验证。

## 目录

- [组成](#what-is-inside)
- [挂载](#mount)
- [外部权限分级](#external-permission-tiers)
- [Rattle 证明门禁](#rattle-proof-gate)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="what-is-inside"></a>
## 组成

| 模块 | 职责 |
| --- | --- |
| `types.ts` | 线协议类型、协议标识（`scaffold.comm/1`、`scaffold.proof/1`）、默认策略 |
| `errors.ts` | 稳定的 `COMM_*` / `EXT_*` 错误码与 `CommError` |
| `audit.ts` | 规范化 JSON、SHA-256 哈希链 `AuditLog`、`verifyAuditChain` |
| `protocol.ts` | 信封校验/构造与树内授权规则 |
| `hub.ts` | `CommHub`：Peer 注册、单播/广播路由、请求响应关联、Peer/待处理/速率上限、审计 |
| `external.ts` | `ExternalGateway`：分级/分域/会话限定的 SDK 方法、JSON-RPC 2.0 适配、默认有界方法目录 |
| `proof-gate.ts` | `evaluateProofGate`、`createProofRef`、`RattleProofBundle`——“证明闭合才允许晋升” |
| `rattle.ts` | `RattleVerifier`：真实 `rattle`/`antt`/`x86-run` 子进程 provider、版本探测、路径白名单、编译缓存、超时/中止、审计 |
| `rattle-gate.ts` | 确定性 G0–G2 门禁编排、独立证明门禁复验、报告/清单字节固定与 CLI profile 校验 |
| `rattle-tools.ts` | 面向模型的 8 个工具定义：`rattle_status`、`rattle_contract`、`rattle_compile`、`antt_check`、`x86_model_check`、`rattle_prove`、`comm_send`、`comm_peers` |
| `index.ts` | Cordis `CommService`，挂载为 `ctx.comm`；注册工具、hooks、子 Agent 桥接与 `promoteCandidate` 晋升门禁 |

<a id="mount"></a>
## 挂载

```ts
import { Context } from '@deepseek-ai/cordis'
import CommService from '@deepseek-ai/dsh-comm'

const ctx = new Context()
await ctx.plugin(CommService, {
  policy: { maxHops: 8, allowPeerMessaging: true },
  externalMaxCallsPerMinute: 120,
})
ctx.comm.registerPeer({ peerId: 'tree-1', treeId: 'tree-1', role: 'lead' })
```

`ctx.comm` 暴露 `hub`、`external`、`registerPeer`、`send`、`request`、`respond`、`registerExternalMethod`、`invokeExternal`、`auditLog` 与 `verifyAuditChain`。

<a id="external-permission-tiers"></a>
## 外部权限分级

`observe` < `session` < `mutate` < `admin`。一个 Principal 调用方法必须同时满足：等级不低于方法等级、持有全部所需 scope（或 `*`）、未超出每分钟限流窗口、会话级处理器接受其 `allowedSessions` 白名单。

默认目录：`comm.ping`（observe）、`comm.peers.list`（observe，`comm.read`）、`comm.audit.tail`（observe，`comm.audit`）、`comm.inbox.read`（session，`comm.read`）、`comm.message.send`（session，`comm.send`）。

<a id="rattle-proof-gate"></a>
## Rattle 证明门禁

`evaluateProofGate(bundle, policy)` 返回 `{ allowed, violations, bundleHash? }`。仅当协议为 `scaffold.proof/1`、源码哈希为 SHA-256 十六进制摘要、工具链版本已固定、至少一条证明义务且全部为 `proved`、`antt === 'proved'`、并且（除非 `requireX86Model: false`）`x86Model === 'verified'` 时才允许晋升。记录的环境必须为 `x86_64` 且 `abi: 'none'`，并在提供 `expectedEnvironment` 时与其一致。`createProofRef(bundle)` 生成可随信封携带的紧凑 `CommProofRef`。

`CommService` 通过 `tools` 能力缝注册工具并挂接 `tools/pre-execute`（路径白名单）、`tools/post-execute`（红灯 block 与失败记录）、`agent/pre-step`（契约注入）、`agent/turn-stopping`（失败 steer 重试上限）；监听 `subagent/start`/`subagent/end`/`agent/disposed` 在 `CommHub` 与 DSH 运行时之间桥接消息。`promoteCandidate(...)` 在瓮城晋升前复验证明包、契约匹配与环境配置，并在提供 `sourcePath` 时检测源码哈希漂移。未配置 `rattle.environment` 时证明与晋升 fail-closed。内置 `rattle` 技能引导模型按 `rattle_status` → 契约 → proved 编译 → AnTT/x86-model → `rattle_prove` 以及 `rattle:verify` 门禁 CLI 执行；CLI 读取 PVE/ANOLISA profile（`scripts/rattle/profiles/pve-anolisa.example.json`），执行 G0–G2 并由独立门禁复验，写出 `rattle-gate-report.json` 与固定报告/配置字节的 `rattle-gate-manifest.json`，G3 性能证据如实标为 `not-evaluated`。详见 `docs/MCL-RATTLE.zh.md`。

<a id="model-experience"></a>
## 模型体验

### 通讯与 Rattle 工具注册

#### 模型看到什么

`CommService` 挂载时，宿主的工具注册表会收到八个工具定义（`rattle_status`、`rattle_contract`、`rattle_compile`、`antt_check`、`x86_model_check`、`rattle_prove`、`comm_send`、`comm_peers`），并随包提供 `rattle` 技能说明模型应遵循的工作流。pre-step hook 可以把 Rattle 证明契约注入提示词，post-execute hook 会拦截未通过的证明并返回有界失败文本。提示词组装与所有模型调用均由宿主负责。

#### Token 影响

工具 schema 与 pre-step 契约文本仅在宿主将其注册到会话时消耗输入 Token。`rattle_status` 返回有界的小型就绪记录；`comm_send` 与 `comm_peers` 返回有界的消息与 Peer 摘要；证明工具失败时返回 `toolFailureText` 生成的短诊断文本，而非原始编译器日志。

#### KV Cache 影响

本包不自行追加每轮提示词后缀。工具 schema 由宿主放在常规工具定义前缀中，pre-step 契约注入会在活动契约变化时改变提示词前缀；证明失败触发的 steer 重试只改变末尾轮次上下文。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **需要外部 Rattle 工具链** — 真实证明执行依赖宿主安装的 `rattle`、`antt` 与 `x86-run` 可执行文件以及已配置的允许根目录；缺少它们时证明与晋升会 fail closed。macOS/Windows 客户端包不内置 x86-64 Linux Rattle 二进制，需配置 PVE/ANOLISA worker profile 或在 worker 上运行 `rattle:verify`。
- **G3 性能门禁为外部证据** — 确定性门禁覆盖 G0–G2；Rattle 构建速度、增量编译延迟与 O3 对标在产出独立基准证据前如实标为 `not-evaluated`。
- **仅限进程内 Hub** — `CommHub` 只路由同一进程内注册的 Peer；跨进程传输由宿主网关负责。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文（展开查看）</summary>

本包是 Scaffold 在上游 DeepSeek Harness 之外新增的包。修改行为时请保持协议标识、错误码与审计格式向后兼容，并同步更新中英文 README。

</details>
