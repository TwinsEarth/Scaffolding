---
description: "AgentOS 任务网格：本地任务信封、租约、确定性校验、合并回执与仅积分/配额的奖励结算。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-task-mesh

[English](README.md) | 中文

## 概述

通过任务信封、租约、结果摘要、确定性校验与基于 SQLite 的合并记录协调任务。奖励仅以内部积分与配额结算；法币支付、兑现或提现字段一律被拒绝，不产生任何货币负债。重复结算与伪造回执由锁 ID 与余额校验阻断，积分绝不会凭空增发。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在本地数据库目录上实例化 `TaskMesh` 并使用 `CreditLedger` 管理奖励锁与结算。以非货币的 `CreditReward` 创建任务，并在合并前通过 `DeterministicCheckRunner` 校验结果摘要。

### 何时选择本包

当智能体团队或宇宙任务需要可审计的任务归属、确定性验收校验与内部积分奖励时选择本包。不要接入法币支付网关：货币结算路径在设计中不存在，且会被显式拒绝。

### 关键导出

- **`TaskMesh`** — 任务创建、租约认领、结果提交、确定性校验、合并与争议处理。
- **`CreditLedger`** — 积分余额、奖励锁、幂等结算与复式记账风格回执。
- **`SqliteStore`** — 任务、锁与积分账本条目的本地 SQLite 持久化。
- **`computeResultDigest`** — 将任务结果与租约及范围绑定的规范化结果摘要。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

奖励锁在结算或释放前锁定付款方余额与锁标识。结算从付款方余额扣除锁定奖励并向接单方入账一次；同一锁重复结算返回已记录回执，不再移动余额。任何携带法币单位或提现请求的外部奖励负载都会被提前拒绝，确保外部悬赏只使用积分/配额。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 网格、积分账本、SQLite 存储与共享类型桶导出。 |
| [`src/mesh.ts`](src/mesh.ts) | `TaskMesh` 生命周期、确定性校验与合并逻辑。 |
| [`src/credits.ts`](src/credits.ts) | `CreditLedger` 锁定、结算与余额不变量。 |
| [`src/db.ts`](src/db.ts) | `SqliteStore` 持久表与事务辅助。 |
| [`src/types.ts`](src/types.ts) | 任务信封、租约、奖励、锁、回执与争议类型。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

查看策略与宇宙服务如何使用任务网格记录。

- [AgentOS 策略门禁](../agentos-policy/README.zh.md)——在任何奖励或任务动作前硬拒法币支付。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——将任务步骤与工具调用绑定到任务网格执行。
- [AgentOS 网络](../agentos-network/README.zh.md)——在跨用户授权门禁下处理外部节点消息。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下约束约束任务与积分语义，属于当前包边界。

- **积分不具货币属性** — 积分与配额没有法币兑换、提现或打款通道。
- **单进程 SQLite 存储** — 持久化为本地 SQLite，不提供跨地域共识或外部支付账本。
- **确定性检查由调用方提供** — 网格执行注册的检查器，不用 LLM 主观评判语义质量。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

回归测试覆盖结算不变量：结算时付款方余额按精确锁定金额扣减。

</details>
