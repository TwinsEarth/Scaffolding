---
description: "AgentOS 策略门禁：确定性动作分类、审批授权记录、能力目录、法币支付硬拒与沙箱改写计划。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-policy

[English](README.md) | 中文

## 概述

将工具与插件动作确定性地分类为允许、询问或拒绝，并给出 `AGENTOS_*` 原因码。外部悬赏仅以积分或配额结算：法币支付或提现请求一律以 `AGENTOS_FIAT_PAYMENT_FORBIDDEN` 硬拒，绝不降级为 `ask`。未知来源插件安装以 `AGENTOS_PLUGIN_UNKNOWN_SOURCE` 拒绝；高风险动作可携带下沉瓮城分身的沙箱改写计划。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在执行前将归一化的工具调用事实传入 `UniversePolicyGate` 获取 `PolicyDecision`，并通过 `ApprovalStore` 持久化显式用户审批。向 `CapabilityCatalog` 登记已安装与预批准插件，使策略决策能识别能力来源。

### 何时选择本包

当需要不依赖模型输出或工具参数即可成立的确定性宿主策略检查时选择本包。应与宿主权限钩子配合，而非依赖提示词约束，因为硬拒绝返回不可覆盖的 `deny` 及 `AGENTOS_*` 错误码。

### 关键导出

- **`UniversePolicyGate`** — 评估策略动作请求并返回允许、询问或硬拒决策及原因。
- **`classifyDeterministic` 与 `normalizeAction`** — 纯函数动作分类、路径规范化与提权覆盖参数剥离。
- **`ApprovalStore`** — 记录并校验限定在动作摘要与有效期内的显式用户审批授权。
- **`CapabilityCatalog`** — 跟踪已安装与预批准插件能力，阻断未知来源自动安装。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

规范化会在分类前剥离工具参数中的越权覆盖字段，并安全解析真实路径，防止符号链接或路径穿越绕过沙箱分类。法币支付字段在任何审批提示之前检查：携带法币、兑现或提现意图的请求一律返回 `AGENTOS_FIAT_PAYMENT_FORBIDDEN`（`deny`）。容器可用性只取自调用方提供的宿主运行时事实，绝不取自工具入参字段。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 门禁、分类器、能力目录、审批存储与规范化桶导出。 |
| [`src/gate.ts`](src/gate.ts) | `UniversePolicyGate` 决策编排与改写计划。 |
| [`src/classifier.ts`](src/classifier.ts) | `classifyDeterministic` 规则：含法币禁令、插件来源与容器检查。 |
| [`src/normalize.ts`](src/normalize.ts) | 安全真实路径解析、覆盖参数剥离与动作规范化。 |
| [`src/capability.ts`](src/capability.ts) | `CapabilityCatalog` 跟踪已安装与预批准能力。 |
| [`src/approval.ts`](src/approval.ts) | `ApprovalStore` 用户授权持久化与校验。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读相邻包了解沙箱执行与任务积分结算。

- [AgentOS 沙箱路由](../agentos-sandbox/README.zh.md)——在容器或瓮城中执行已批准的沙箱改写计划。
- [AgentOS 任务网格](../agentos-task-mesh/README.zh.md)——严格以积分与配额结算外部悬赏奖励。
- [AgentOS 宿主插件](../agentos/README.zh.md)——将 `tools/pre-execute` 钩子接入策略门禁。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下约束适用于确定性策略评估，属于当前边界而非任务积压。

- **门禁内无模型审查器** — 决策由确定性规则与已存审批给出，本包不做 LLM 策略裁决。
- **不支持 `tools/pre-execute` 参数改写** — 下沉沙箱通过内置沙箱执行工具或沙箱提供方路由完成，不在 pre-execute 中改参数。
- **容器事实来自调用方宿主事实** — 本库不自行探测操作系统容器；宿主运行时须提供已核实的隔离事实。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

绝不可把 `AGENTOS_FIAT_PAYMENT_FORBIDDEN` 或 `AGENTOS_PLUGIN_UNKNOWN_SOURCE` 改成审批询问；测试断言二者恒为 `deny`。

</details>
