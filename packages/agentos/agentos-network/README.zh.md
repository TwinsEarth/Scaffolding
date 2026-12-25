---
description: "AgentOS 跨用户网络：显式 NetworkConsent 范围与额度、签名信封、智能体名片与隔离的外部任务接收。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-network

[English](README.md) | 中文

## 概述

仅在显式 `NetworkConsent` 已开启、处于授权范围内且未过期、未超出额度与能力/动作白名单时交换签名跨用户消息。授权默认关闭。来自外部节点的入站负载会被隔离接收，并被视作在执行前必须具备容器隔离的外部不可信任务；敏感文件名模式与未签名或重放信封一律拒绝。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

使用 `NetworkConsentStore` 记录包含额度、白名单与有效期的显式授权配置，并基于持久化本地身份构造 `AgentNet`。以真实传输消息调用 `AgentNet` 收发方法，并在接收前校验每个信封签名。

### 何时选择本包

当宇宙会话需要通过显式跨用户通道与另一用户或外部智能体通信时选择本包。绝不在宿主启动时隐式开启：跨用户网络访问只允许在活跃 AgentOS 宇宙内、经首次设置显式开启并配置额度后进行。

### 关键导出

- **`NetworkConsentStore`** — 存储跨用户网络的开启状态、Token/请求额度、能力/动作白名单与有效期。
- **`AgentNet`** — 收发签名信封、执行授权范围/额度门禁并隔离外部提交内容。
- **`createSignedEnvelope` 与 `verifyEnvelope`** — 带防重放字段的规范化信封签名与验签。
- **`loadOrCreateIdentity` 与 `verifyAgentCard`** — 本地 Ed25519 身份持久化与签名智能体名片验签。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

每次出站请求都检查：跨用户网络已在宇宙内开启、`NetworkConsent` 已开启且未过期、目标动作与能力在白名单内、剩余额度充足。授权状态只从宿主持有的 `NetworkConsentStore`（`network.consent.getState()`）读取，工具入参无法伪造更高授权或绕过同意。入站外部产物进入隔离区并被标记为不可信，使下游策略强制要求容器。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 授权存储、网络端点、信封与身份桶导出。 |
| [`src/consent.ts`](src/consent.ts) | `NetworkConsentStore` 配置校验、范围检查与额度跟踪。 |
| [`src/network.ts`](src/network.ts) | `AgentNet` 收发门禁、隔离处理与敏感文件名检查。 |
| [`src/envelope.ts`](src/envelope.ts) | 签名信封构造与验签。 |
| [`src/identity.ts`](src/identity.ts) | 本地身份持久化、签名与智能体名片验签。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读对网络准入任务做策略与沙箱处置的包。

- [AgentOS 策略门禁](../agentos-policy/README.zh.md)——执行外部不可信分类与动作策略。
- [AgentOS 沙箱路由](../agentos-sandbox/README.zh.md)——在无容器时拒绝隔离区中的不可信任务。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——拥有宇宙准入与跨用户网络可用性开关。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下限制适用于跨用户消息通信，属于当前包约束而非路线图。

- **传输通道由调用方提供** — `AgentNet` 实现信封策略与授权门禁，底层网络投递传输由宿主提供。
- **进入宇宙不等于默认同意外网** — 仅进入宇宙不会开启跨用户网络通信。
- **隔离接收不等于容器执行** — 收到消息不会直接执行；执行仍要求独立容器运行时。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

测试断言宿主权威授权查询会忽略工具入参中伪造的授权标志。

</details>
