---
description: "外部组件接入 seam：W2M 与 IM2A 走网络 seam（目标白名单失败关闭），LayerFS 走执行 seam 接入 ExecutionBroker 后端与 checkpoint，Rattle 走验证 seam 作为推广前证明门禁。"
kind: "package-reference"
---

# @deepseek-ai/dsh-integration-seams

[English](README.md) | 中文

## 概述

本插件提供 `ctx.integrationSeams`（`IntegrationSeamsService`）。它不把 W2M、IM2A、LayerFS、Rattle 的直接依赖堆进核心运行时，而是把每个外部组件收敛到窄而显式的 seam 后接入：W2M 和 IM2A 走网络 seam，LayerFS 走执行 seam（挂到 `ctx.executionBroker` 的 `ExecutionBackend` 与 `LayerFsCheckpointBridge`），Rattle 走验证 seam（`RattlePromotionGate` 与独立证明校验）。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `IntegrationSeamsService`（本包内部自建 `HashChainAuditLog` 审计链，不强制要求挂载 `extensionTrust`），再按需创建并挂载各 seam：

```ts
import { Context } from '@deepseek-ai/cordis'
import IntegrationSeamsService, { toLayerProject } from '@deepseek-ai/dsh-integration-seams'

const ctx = new Context()
await ctx.plugin(IntegrationSeamsService, {
  dataDir: '/var/lib/scaffold/integration-seams',
  defaultStore: 'scaffold',
  layerfsSandbox: 'sandbox-alpha',
  layerfsHostWorkspace: '',
  layerfsIsolation: 'process',
})

// Network seam 1: W2M (bridge or W2mAdapter). Empty allowedTargets denies every send.
const w2m = ctx.integrationSeams.createW2mSeam({
  id: 'w2m-fleet',
  bridge: { call: async (tool, args) => ({ tool, args, ok: true }), isReady: () => true },
  allowedTargets: ['p2p:owned-device-1', 'team:infra-*'],
})
console.log((await w2m.send({ target: 'p2p:owned-device-1', text: 'ping' })).ok) // true
console.log((await w2m.send({ target: 'p2p:unknown-device', text: 'ping' })).ok) // false (not sent)

// Network seam 2: IM2A (external Go service over HTTP; token read from env only).
const im2a = ctx.integrationSeams.createIm2aSeam({
  id: 'im2a-ingress',
  endpoint: 'http://127.0.0.1:18080',
  tokenEnv: 'SCAFFOLD_IM2A_TOKEN',
  allowedTargets: ['conv-ops-*'],
})
void im2a

// Execution seam (LayerFS) + verification seam (Rattle) attached to ctx.executionBroker:
// ctx.integrationSeams.attachToBroker({
//   layerfs: runtime.layerFs,
//   rattle: { policy: { requireX86Model: true } },
// })

console.log(toLayerProject('my-project', 'scaffold')) // 'scaffold/my-project'
```

四个组件映射到三类 seam 的理由：

| Seam 类别 | 外部组件 | 在 `ctx` / broker 上对接的契约 | 映射理由 |
| --- | --- | --- | --- |
| 网络 seam | W2M、IM2A | `NetworkSeam`（`allowsTarget`、`health`、`send`、`close`；IM2A 另有 `poll`） | 二者本质都是外部通信/消息传输。收敛到同一网络契约下，并为每个 provider 配置独立的 `allowedTargets` 白名单和目标空间，避免不同机器人或集群之间互相串话。 |
| 执行 seam | LayerFS | `ExecutionBackend`（`LayerFsWorkspaceBackend`）与 `LayerFsCheckpointBridge`（`LayerFsCheckpointBridgeAdapter`） | LayerFS 负责工作区版本与 checkpoint，正好对接到 ExecutionBroker 已有的 `registerBackend` 和 `attachLayerFs` 端口，而不是侵入 agent 核心。 |
| 验证 seam | Rattle | `RattlePromotionGate`（`createPromotionGate()`）与 `RattleVerificationSeam`（`verifyBundle`、`prove`） | Rattle/AnTT/x86-model 证明的职责是在分支发布前验证推广候选物，恰好对应 ExecutionBroker 的 `attachPromotionGate` 端口。 |

配置项（`IntegrationSeamsService.Config`）：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `dataDir` | `''`（解析为 `<cwd>/.scaffold/integration-seams`） | 哈希链 `audit.jsonl` 审计日志所在目录。 |
| `defaultStore` | `'scaffold'` | 当 LayerFS `project` 不含 `/` 时补上的 store 段。 |
| `layerfsSandbox` | `''` | `createLayerFsBackend` / `attachToBroker` 未显式传 sandbox 时使用的默认 LayerFS sandbox 名。 |
| `layerfsHostWorkspace` | `''` | 允许 `workspace mount` 以 `host: true` 挂载的显式宿主机绝对路径（空字符串表示绝不挂载宿主机 cwd）。 |
| `layerfsIsolation` | `'process'` | LayerFS 后端向 broker 声明的隔离级别描述（`process`、`container`、`vm`、`none`）。 |

## 失败关闭安全规则

- **网络目标**：`allowedTargets` 必须显式匹配目标（精确字符串或 `*` 通配段）。空白名单拒绝 100% 的发送（`TARGET_NOT_ALLOWED`）。策略拒绝直接返回 `{ ok: false, code: 'TARGET_NOT_ALLOWED' }`，绝不调用底层 provider，也绝不把异常抛进消息主循环。
- **IM2A 凭据与传输**：token 只从 `process.env[tokenEnv]` 读取。若配置了 `tokenEnv` 但环境变量未设置，发送以 `CREDENTIAL_MISSING` 失败。token 仅出现在 `Authorization: Bearer` 请求头中，绝不写进返回值、审计记录或错误详情。每次发送自动附带 `Idempotency-Key` 请求头。`poll` 只提取字符串类型的 `id`/`from`/`text` 字段，按 `id` 去重（内存有上限），传输异常也不外抛。
- **LayerFS 工作区挂载**：除非显式配置了 `sandbox` 或绝对路径 `hostWorkspacePath`，否则 `prepare` 失败关闭（`LAYERFS_MOUNT_FAILED`），绝不默认挂载宿主机当前工作目录。`exec` 拒绝 NUL 字节、超过 16 KiB 的命令、绝对路径 `cwd` 以及含 `..` 的路径（返回 `exitCode: 126`），环境变量名过滤为合法标识符，失败统一映射为非零退出码。`project`、`branch`、`agentId`、`label` 均预先清洗为 LayerFS 命名规范（`NAME_PATTERN`、`<store>/<project>`），避免 broker 生成的默认 project 或超长 label 触发 `LayerFS_INVALID_ARGUMENT`。
- **LayerFS 快照/恢复/推广**：`snapshot` 先执行 `workspace commit`，再 `checkpoint save` 持久化 `{ commit, manifestHash }`。`restore` 从 LayerFS 读回 checkpoint 状态，校验重算出的 `manifestHash` 一致，并通过 `history get` 确认不可变 commit 真实存在后才把哈希交回 broker（broker 自身还会比对哈希并在不一致时报错）。`promote` 同时要求 `approvedByUser` 和 `testsPassed` 为 true，并调用 `branch publish`（`force: false`）。
- **Rattle 推广门禁**：`verifyBundle` 复用共享的确定性 `evaluateProofGate`（`scaffold.proof/1`、仅允许 `x86_64` `abi: none`、AnTT 为 `proved`、全部证明义务为 `proved`、工具链版本非空锁定、x86-model 默认要求 `verified`（可通过 `requireX86Model: false` 关闭）、可选 `expectedEnvironment` 环境漂移检测）。开启 `requireProvedCache: true` 时，还要求证明包在 `cacheTtlMs` 内由本实例的 `seam.prove()` 实际产出过。`prove()` 不盲信外部 prover 自报的 `allowed` 标志，而是对返回的证明包在本地重新跑一遍门禁。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` — `IntegrationSeamsError`（继承 `HarnessError`）、`IntegrationSeamsConfig`、`NetworkSeamInfo` 及共享类型。
- `src/network-seam.ts` — `isTargetAllowed`、`W2mNetworkSeam`（支持结构化 `W2mAdapter` 或原始 `W2mBridge` 端口，无需把 AgentOS 引入 `tsconfig` 引用图）与 `Im2aNetworkSeam`（可注入 `Im2aTransport`、`AbortSignal.timeout`、有界 `seenIds` 去重）。
- `src/layerfs-seam.ts` — `sanitizeLayerName`（截断时保留 8 位 sha256 后缀防碰撞）、`toLayerProject`、`LayerFsPort`（方法简写形式声明以获得双变兼容性，真实 `LayerFsService` 可直接赋值）、`LayerFsWorkspaceBackend` 与 `LayerFsCheckpointBridgeAdapter`。
- `src/rattle-seam.ts` — `RattleVerificationSeam` 与 `createPromotionGate()`，通过子路径导出 `@deepseek-ai/dsh-comm/src/proof-gate.ts` 导入 `evaluateProofGate` 与 `hashProofBundle`。
- `src/service.ts` — `IntegrationSeamsService`（`ctx.integrationSeams`）、注册/查找辅助、`attachToBroker` 以及 `HashChainAuditLog` 持久化。未声明任何自定义 Cordis `Events` 或 `MessageSourceMap` 合并。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- IM2A 是仓库外部的独立项目（`TwinsEarth/im2agent`，Go 实现）。IM2A 网络 seam 通过可注入或基于 `fetch` 的传输层访问可配置 HTTP 路径（默认发送/拉取 `/v1/messages`、健康检查 `/health`），本次用模拟 HTTP transport 和测试夹具验证，未连接真实运行的 IM2A 服务端。
- LayerFS `restore` 负责恢复并校验 checkpoint 状态与不可变 commit 引用（返回经 broker 比对确认的 `manifestHash`）；LayerFS 目前没有公开「把现有工作区目录直接重置到任意 commit」的方法，若调用方需要干净的文件树，应基于该 commit 引用重新挂载或 fork 新工作区。
- 默认 `base` bundle 及任何 desktop/web profile 均不会自动挂载 `IntegrationSeamsService`，需要 profile 显式选用。网络发送与拉取由调用方驱动，`Im2aNetworkSeam` 自身不会启动后台轮询定时器。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
