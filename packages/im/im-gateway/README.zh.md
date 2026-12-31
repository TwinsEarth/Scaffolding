---
description: "正式 IM 网关：自动最终回复投递、持久 outbox 恢复、签名与去重 Webhook、单写者锁以及会话内审批卡片。"
kind: "package-reference"
---

# @deepseek-ai/dsh-im-gateway

[English](README.md) | 中文

## 概述

该插件提供 `ctx.imGateway`。它基于现有 IM 宿主与连接器构建而不替换它们：注册默认最终回复渲染器与回退投递策略，使 agent 的回答无需依赖模型每次调用 `im_send` 即可送达 IM 会话；维护持久 outbox，在重启后恢复待投递消息；接收带签名与持久幂等键的 Webhook 事件；用单写者锁协调多进程；并把审批代理的请求呈现为可批准/拒绝的交互卡片。通道顺序优先飞书、Lark 与 QQ，其后是企业微信、钉钉、Slack、Discord 与 Email。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `ImGatewayService`，配置 `dataDir` 以及可选的 `webhookSecrets` / `enabledChannels`。网关在存在时集成 `ctx.im` 与 `ctx.approvalHub`；测试或替代传输可注入自定义投递或审批卡片传输。Webhook 入口调用 `handleWebhook(channel, request)`，配置密钥时校验 `x-signature` 或 `x-hub-signature-256`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 实现最终回复渲染器与默认策略、持久 outbox、投递传输、通道优先级、带共享幂等状态的签名 Webhook、文件单写者锁以及审批卡片展示与动作路由。
- `tests/im-gateway.spec.ts` 覆盖默认最终回复与回合去重、outbox 重启恢复、通道排序、Webhook 签名/幂等/锁协调、过期锁接管、审批卡片、一次性授权、过期以及多机器人会话隔离。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

真实 IM 发送依赖已安装的 IM 宿主与连接器传输；测试注入假投递与卡片传输。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
