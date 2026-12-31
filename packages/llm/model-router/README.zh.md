---
description: "模型路由器 2.0：显式选择优先、按约束选路、故障回退与熔断、可解释决策事件以及跨会话成本账本。"
kind: "package-reference"
---

# @deepseek-ai/dsh-model-router

[English](README.md) | 中文

## 概述

该插件提供 `ctx.modelRouter`。它监听 `llm/stream` waterfall，但不替换提供方适配器。用户显式指定的提供方与模型始终优先；否则按能力、上下文窗口、成本与延迟过滤已配置路由，辅助任务可走最便宜的可用路由。提供方在输出可见内容之前发生可重试的限流、配额、服务端、传输或超时错误时，路由器按配置回退，并在连续失败后熔断。每次选择、回退与熔断决策都会被记录；Token 用量按路由单价计入覆盖所有会话的持久账本。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `ModelRouterService` 并提供 `routes`、`fallbacks` 与 `dataDir`。通过 `resolveRoute(...)` 或 `selectAuxiliary(...)` 获取显式路由决策，使用 `setRouteHealth(...)` 注入外部健康检查结果，并通过 `decisions()`、`ledger(...)` 与 `costSummary()` 查看决策解释与成本报表。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 实现 `llm/stream` 钩子、显式优先与约束选路、可重试故障分类、回退重入保护、熔断器、决策 JSONL 日志与按路由计价的成本账本。
- `tests/model-router.spec.ts` 覆盖显式优先、约束选路、辅助路由、429 回退、不可重试与部分输出错误、熔断打开、健康检查失败以及跨会话成本统计。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

路由器只负责选路与记账；提供方适配器、`token-meter` 与 `auxiliary-model` 保持原有职责，不被替换。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
