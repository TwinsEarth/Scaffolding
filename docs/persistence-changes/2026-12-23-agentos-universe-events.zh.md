---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-agentos-universe-events

[English](2026-12-23-agentos-universe-events.md) | 中文

## 概述

新增四个仅写入日志的 AgentOS 宇宙 Session 事件类型（`universe/adopt`、`universe/leave`、`universe/status` 与 `agentos/main`），以及两个 `MessageSource` 变体（`agentos.main` 与 `agentos.child-input`），分别用于宇宙主 Agent 指令与子会话转发输入。Session 格式版本保持 v4 不变。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-agentos-universe-events
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "b1daf54fb9268517319043629c8418fedb651b05cb28d03c80f08a117d2012bc"
    decision: same-version
  - root: "event:agentos/main"
    previous: null
    after: "c2d8d0290dd1356cd48d61b6f0cf4e8db6ad233e838b875200ab4019fa4f8551"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "2a5c495ceadde7d7dde26aa0727bf798fed28887ce3067b906940d6e5b36b416"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "7a2bcb5355f85efebc96bf907d741a590ecb3854fa827a3318d2a12ce659af1f"
    decision: same-version
  - root: "event:universe/adopt"
    previous: null
    after: "5762024ae170d1fb9d25663e1c6a7f7d2a093d17654e246274407f30dd3d2ff3"
    decision: same-version
  - root: "event:universe/leave"
    previous: null
    after: "b417fc324b204c191744f240b5acaddec439efa2433c482393ab07ee2bfbd90d"
    decision: same-version
  - root: "event:universe/status"
    previous: null
    after: "cd7d7297d5842431658ffe4bb3d3ea5d9361e690de7945d275dde2cc97dcfe92"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "0ad01d4f4b5fd1a284cf6719c971615df5da131ec3d460ee9753cb7071e12f9f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

四个新事件根全部为 log-only（不进入模型可见 surface 事件），并由生成的运行时词表加入 `KNOWN_SESSION_EVENT_TYPES`，因此当前版本读取器能理解它们，且不会从中派生聊天消息。早于本版本的旧读取器会按 `kind` 元数据原样保留未知的 `agentos.main` 与 `agentos.child-input` source 对象，且不会从中推断宿主所有者权限；不在词表中的旧构建遇到未知且未标 `ignorable` 事件类型时遵循既有 `SessionEvent` 拒绝契约，因此不要在未安装 AgentOS 宿主插件的异构版本间混写共享同一日志。不含宇宙事件的既有日志解码结果与此前完全一致，因为已有事件负载和必填字段均未改变。未引入任何货币或法币状态：预算上限仍为元数据中的整数值。

<a id="verification"></a>
## 验证

已运行 `gen-persistence-catalog` 与 `persistence-changes --check` 验证目录、schema 快照、`known-event-types` 模块及变更记录哈希全部最新；已通过 Vitest 运行 `agentos-persistence.spec.ts`，对四种新事件与两种新 `MessageSource` 变体做 V4 行编码与严格解码、经当前 `sessionFormatCatalog` 恢复，并对恢复出的宇宙事件做纯函数折叠；并已运行 `tsc -b tsconfig.host.json` 与 `universe.spec.ts` Vitest 验证。

<a id="dev-note"></a>
## 开发备注

无。
