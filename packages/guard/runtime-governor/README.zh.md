---
description: "运行时预算与收敛治理器：轮次/会话上限、70%/90% 提醒、优雅停机摘要与组合哈希无进展检测。"
kind: "package-reference"
---

# @deepseek-ai/dsh-runtime-governor

[English](README.md) | 中文

## 概述

该插件为 agent 运行设置轮次级与会话级预算，覆盖步数、墙钟时间、Token、估算成本、工具调用次数、连续失败与无进展循环。达到预算的 70% 与 90% 时，它会注入模型可见的 `runtime-warning` 消息并写入 `runtime/budget-warning` 会话事件；超限时优雅取消本轮并持久化状态摘要与终止原因。账本事件让恢复与续行保持幂等，可选的 `agentosTokenBudget` 策略把 AgentOS Token 的任务/每日额度扩展到普通会话。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在启用了 agent loop 的宿主上挂载本插件。所有上限与提醒阈值均有默认值，可在配置中覆盖：

- `maxStepsPerTurn`、`maxStepsPerSession`、`maxWallClockMsPerTurn`、`maxWallClockMsPerSession`
- `maxTokensPerTurn`、`maxTokensPerSession`、`maxCostUsdPerTurn`、`maxCostUsdPerSession`
- `maxToolCallsPerTurn`、`maxToolCallsPerSession`、`maxConsecutiveFailures`、`noProgressThreshold`
- `warnThresholds` 默认 `[0.7, 0.9]`
- `agentosTokenBudget` 为普通会话启用 AgentOS Token 任务/每日额度

[生成配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-runtime-governor) 列出每个受支持字段。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 实现预算检查、提醒注入、墙钟取消定时器、账本持久化、从 `runtime/ledger` 事件恢复并按 `attemptId` 去重，以及基于 `tool/arguments/result/goal/todo` 组合哈希的无进展检测。
- `packages/guard/runtime-governor/tests/runtime-governor.spec.ts` 覆盖阈值、无限循环、重复失败、无进展检测、精确账本统计、墙钟取消、普通会话 AgentOS Token 预算，以及重挂载恢复不重复计费。

</details>

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
