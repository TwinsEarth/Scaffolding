---
description: "AgentOS Token 智能：首次人工确认、每日与单任务 Token 预算、仅 Flash 模型路由、上下文压缩与用量账本。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-token

[English](README.md) | 中文

## 概述

将 AgentOS 模型调用置于首次人工确认门控之后，并以输出预留执行每日与单任务 Token 预算。默认策略面向 `deepseek-official` / `deepseek-flash`，预算为每日 1000 万、单任务 100 万 Token、输出预留 8192，模型升级关闭。放宽策略后须重新人工确认才能恢复调用。宇宙外的普通聊天既不触发也不受这些检查阻断。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

使用 `TokenPolicyStore` 持久化策略状态与确认记录，并在属于活跃 AgentOS 宇宙的模型请求路径上调用 `TokenIntelligence`。将真实提供方用量回写到账本以结算预留额度。

### 何时选择本包

当宿主需要可持久化的 Token 授权确认、预算记账与模型升级门禁而不想把策略写进 UI 代码时选择本包。在模型执行路径上以 `requireConfirmed: true` 调用 `openTaskBudget`，使未确认策略在发起任何提供方调用前拒绝准入。

### 关键导出

- **`TokenPolicyStore`** — 持久化策略配置、策略哈希与首次确认状态；策略编辑后重算 `requiresReconfirmation`。
- **`TokenIntelligence`** — 授权模型调用、执行每日/单任务预算并结算或释放 Token 预留。
- **`ModelRouter`** — 默认选择 `deepseek-official` / `deepseek-flash`，`allowModelUpgrade` 为 false 时拒绝非 Flash 升级。
- **`TokenLedger` 与 `Compactor`** — 跟踪预留与实际用量，并对超长上下文做确定性压缩。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

确认记录绑定有效策略的规范化哈希（`computeConfigHash`）。任何放宽每日或单任务 Token 上限、缩减输出预留、开启 `allowModelUpgrade` 或扩大网络范围的变更都会使原确认失效并让策略回到 `unconfigured`。在 `unconfigured` 状态下，受门禁约束的宇宙模型请求以零提供方调用被拒绝，而宇宙外普通非宇宙会话绝不会进入本门禁。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 策略存储、智能门禁、账本、路由器与压缩器桶导出。 |
| [`src/policy.ts`](src/policy.ts) | `TokenPolicyStore`、配置校验、哈希与重确认规则。 |
| [`src/intelligence.ts`](src/intelligence.ts) | `TokenIntelligence` 调用前授权与调用后结算。 |
| [`src/ledger.ts`](src/ledger.ts) | `TokenLedger` 每日与单任务预算账户及预留记录。 |
| [`src/model-router.ts`](src/model-router.ts) | `ModelRouter` Flash 默认路由与升级拒绝。 |
| [`src/compactor.ts`](src/compactor.ts) | 确定性上下文压缩与启发式 Token 估算。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

查看 Token 策略如何接入宿主执行与宇宙准入。

- [AgentOS 宿主插件](../agentos/README.zh.md)——暴露 `confirmTokenPolicy` 并在模型预执行中调用 Token 门禁。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——在 Token 策略确认前阻止进入宇宙。
- [AgentOS 策略门禁](../agentos-policy/README.zh.md)——与 Token 门禁并列执行沙箱、网络与插件规则。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下限制描述当前 Token 门禁范围，属于包约束而非任务积压。

- **输出预留必须为正** — 预算执行拒绝缺少正数 `outputReserve` 输出的配置。
- **用量结算依赖提供方回报** — 调用方必须回报真实用量 Token，以核对预留与实际消耗。
- **离线压缩采用启发式估算** — Token 计数使用确定性启发式估算而非远程分词服务。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

保持未确认状态下模型请求数为 0：测试断言 `TokenIntelligence` 在任何提供方回调执行前拒绝。

</details>
