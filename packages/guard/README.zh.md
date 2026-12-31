---
description: "guard 家族的包映射：循环卫生 guard、上下文信任防火墙与运行时预算治理器，供选择或组合 guard 的用户与维护者阅读。"
kind: "package-group"
---

# guard/：guard 家族

[English](README.md) | 中文

## 概述

`guard/` 组让 agent loop（智能体循环）保持高效与安全。`repeat-tool-reminder` 在模型重复相同工具调用时提醒它改变方法或结束任务；`timeout-policy` 为声明了限时的工具调用设置上限。`context-firewall` 标注内容信任等级、扫描不可信输入中的提示注入模式、阻止不可信上下文提权，并用哈希链审计记录拦截；`runtime-governor` 执行轮次/会话预算，在 70%/90% 注入提醒、超限时优雅停机并写入摘要，同时检测无进展循环。前两者在 `dsh` 基础组合包中启用；防火墙与治理器在 AgentOS 组合包中启用。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

每个插件职责聚焦；下文各 README 说明何时保留、调优或移除它。

| 包 | 提供什么 |
|---|---|
| [`repeat-tool-reminder/`](repeat-tool-reminder/README.zh.md) | 在模型重复完全相同的工具调用时提醒它，使其改变方法或结束任务 |
| [`timeout-policy/`](timeout-policy/README.zh.md) | 为声明了限时的工具调用设置超时，让模型得到清晰错误而不是无限等待 |
| [`context-firewall/`](context-firewall/README.zh.md) | 标注信任等级、隔离不可信来源的提示注入、阻止提权，并用哈希链审计拦截 |
| [`runtime-governor/`](runtime-governor/README.zh.md) | 执行轮次/会话预算、在 70%/90% 注入提醒、超限优雅停机并写入摘要、检测无进展循环 |

-----

<a id="related-documentation"></a>
## 相关文档

先从工具子系统参考了解工具调用流水线，再看重复提醒的配置与策略背后的超时库。

- [工具子系统参考](../../docs/subsystems/tools.zh.md)——两个 guard 都依赖的工具调用流水线与决策。
- [生成配置目录](../../docs/config-catalog.zh.md#deepseek-aidsh-repeat-tool-reminder)——重复调用提醒的每个受支持字段。
- [dsh-timeout](../util/timeout/README.zh.md)——共享的超时库，以及 `timeout-policy` 所执行的时序／终止拆分。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
