---
description: "反馈与遥测结果数据集、黄金任务评测、红队回放、失败关闭发布门禁，以及面向路由、记忆与技能蒸馏的优化提示。"
kind: "package-reference"
---

# @deepseek-ai/dsh-outcome-eval

[English](README.md) | 中文

## 概述

该插件提供 `ctx.outcomeEval`。它把会话反馈、审批、工具结果、模型路由决策与成本汇总为持久的逐轮结果数据集，回放黄金任务与上下文防火墙红队样本，持久化失败关闭的发布门禁结论，并输出用于路由降级与技能蒸馏的优化提示。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `OutcomeEvalService` 并配置 `dataDir`。注册黄金任务与执行器后调用 `runEvaluation()`、`replayRedTeam()` 与 `evaluateReleaseGate()`。`optimizationHints()` 和 `applyOptimizations({ demoteRoutes: true })` 将结果回流到 `ctx.modelRouter`，带正向反馈的成功会话会作为候选交给 `ctx.skillLearning`，不会自动发布。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 通过全局 `session/event` 与模型路由决策/成本事件收集结果并持久化到 `state.json`，执行黄金任务，调用 `scanUntrustedContent` 与 `detectPrivilegeEscalation` 回放红队样本，计算发布门禁与优化提示。
- `tests/outcome-eval.spec.ts` 覆盖数据集采集与重启持久化、带红队回放的失败/通过门禁、显式路由降级的优化提示，以及自动技能候选抽取。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

黄金任务执行依赖调用方传入或注册的执行器；路由降级必须显式开启，不会隐式应用。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
