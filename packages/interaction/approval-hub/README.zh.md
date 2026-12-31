---
description: "面向桌面、Web、IM 与 ACP 的统一审批代理：单一待决记录、跨端一致决策、一次性授权、过期拒绝与审计回放。"
kind: "package-reference"
---

# @deepseek-ai/dsh-approval-hub

[English](README.md) | 中文

## 概述

该插件提供 `ctx.approvalHub`。它拦截 `approval/request` waterfall，为每个去重键只保存一份持久待决记录，向已注册的桌面、Web、IM 或 ACP 通道广播请求，并让任意通道的首次决策全局生效。一次性授权绑定会话、工具、调用、参数哈希与过期时间；未决请求在重启或超时后自动拒绝，每次状态迁移都会写入可回放的审计日志。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在宿主上挂载 `ApprovalHubService`，并将 `dataDir` 指向共享审批状态目录。通道通过 `registerChannel({ id, present })` 注册；界面或机器人调用 `decide(id, outcome, actor)`；工具钩子使用会话、工具与参数哈希调用 `consumeGrant(...)`。未注册任何通道且启用 `allowLegacyFallback` 时，代理会回退到原有的 `next()` 链路。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 实现 waterfall 钩子、按去重键索引的待决表、通道广播、一次性授权、重启/TTL 拒绝、从 `tool/call` 事件推导参数哈希，以及 `auditLog()` / `replayAudit()`。
- `tests/approval-hub.spec.ts` 覆盖跨端单一待决、首选决策生效、授权绑定与过期、参数哈希、审计回放、TTL 拒绝与重启恢复。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

通道展示由界面或机器人适配器负责；本代理提供与平台无关的待决记录与决策约定。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
