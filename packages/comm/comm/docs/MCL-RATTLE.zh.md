# Scaffold 主通讯层（MCL）与 Rattle 信任门禁设计

- 适用产品版本：TwinsEarth Harness **3.4.2 Beta**（上游基座 `dsh-v0.4.0-rc.1`）
- 新增包：`packages/comm/comm`，包名 `@deepseek-ai/dsh-comm`，Cordis 服务 `ctx.comm`
- 上游补丁集合：保持 v3.1.1 已落地的独立共存改造（安装目录 `TwinsEarth Harness`、数据目录 `TwinsEarth Harness` / `.Scaffold`、NSIS GUID 独立）不变

## 1. 定位与边界

Scaffold 原本已有 `subagent` 运行时的 `sendMessage(sender, targetId, content)` 与 `agent-team` 的任务 DAG，但二者都是面向特定运行时的内部调用，缺少一个可独立校验、可审计、可对外限权暴露的**通讯层**。MCL 填补这一层：

1. **内部直连**：主 Agent（lead）与次 Agent、子 Agent 与子 Agent 之间的消息走统一信封协议 `scaffold.comm/1`，由 `CommHub` 校验身份、树边界、方向授权、跳数/TTL/载荷上限、幂等与限流，并写入同一审计链。
2. **外部接口**：`ExternalGateway` 只暴露注册过的有界方法，按 `observe < session < mutate < admin` 四级权限、scope、会话白名单、每分钟限流逐次校验；通过 JSON-RPC 2.0 适配器供外部 SDK 调用，不暴露内部 Hub 实例。
3. **Rattle 验证承载**：协议层预留 `proof` 引用（`contractId`、`bundleHash`、`gate`），`proof-gate.ts` 实现“证明闭合才允许晋升”的判定器，使瓮城（Fang）申报写代理可以机器复验子 Agent 的交付物。

MCL 是 Scaffolding 调度骨架（Cordis Turn 流、Capability Seam、瓮城隔离、Weng 大堆）上的**器官**，不替代调度层，也不改写上游 Agent Loop。Rattle 目前是 research preview，未经过安全审计，仅可作为可信内环的质量门禁，不得用于验证外部/不可信代码。

## 2. Agent 通信协议 `scaffold.comm/1`

### 2.1 角色与树模型

| 角色 | 约束 | 说明 |
| --- | --- | --- |
| `lead` | `depth = 0`，`peerId === treeId`，禁止 `parentId` | 每棵树唯一主 Agent |
| `subagent` | `depth >= 1`，必须指向已注册的父节点；父节点不能是 `external` | 次 Agent / 子子 Agent，深度由父节点推导 |
| `external` | `depth = 0`，禁止 `parentId`；注册时树内必须已有 `lead` | 外部 SDK 会话侧身份，如 `external:<principalId>:<sessionId>` |

同一 `treeId` 内的 peer 才可互相寻址；跨树单播直接返回 `COMM_TREE_MISMATCH`。`maxPeersPerTree` 默认 64，超限返回 `COMM_PEER_LIMIT`。

### 2.2 信封字段（`CommEnvelope`）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `protocol` | 是 | 固定 `scaffold.comm/1`，否则 `COMM_UNSUPPORTED_PROTOCOL` |
| `id` | 是 | 标识符（`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`），发送方范围内幂等键 |
| `kind` | 是 | `request` / `response` / `event` |
| `from` | 是 | `{ peerId, treeId, role, depth, parentId? }`，必须与注册信息逐字段一致（防伪造，否则 `COMM_UNAUTHORIZED`） |
| `to` | 是 | `{ kind: 'agent', peerId }` 或 `{ kind: 'broadcast', scope }` |
| `channel` | 否 | 缺省 `default`，语法 `[a-z0-9][a-z0-9._-]{0,63}` |
| `sentAt` | 否 | 缺省发送时刻 ISO 时间；非法则 `COMM_INVALID_ENVELOPE` |
| `hop` | 否 | 缺省 0；校验上限 `maxHops`（默认 8），超限 `COMM_HOP_LIMIT`；投递时接收副本 `hop + 1` |
| `body` | request/event 必填 | `{ type, payload? }`，`type` 为小写点分类型；`payload` 必须可 JSON 序列化且 UTF-8 字节数 ≤ `maxPayloadBytes`（默认 65536），超限 `COMM_PAYLOAD_TOO_LARGE` |
| `correlationId` | response 必填 | 仅 `response` 可携带，且必须关联一条 pending 请求，否则 `COMM_CORRELATION_MISMATCH` |
| `error` | 仅 response | `{ code, message, details? }`，`code` 为大写下划线，`message` 长度 1–2048；response 必须至少有 `body` 或 `error` |
| `ttlMs` | 否 | 正整数；过期返回 `COMM_TTL_EXPIRED` |
| `proof` | 否 | `{ contractId, bundleHash, gate: 'passed' \| 'not-required' }`，`bundleHash` 为小写 SHA-256 hex |
| `traceId` | 否 | 标识符，用于跨 Agent 追踪 |

默认策略（`DEFAULT_COMM_POLICY`）：`maxPayloadBytes=65536`、`maxHops=8`、`maxPeersPerTree=64`、`maxPendingRequests=128`、`requestTimeoutMs=30000`、`maxMessagesPerMinute=120`、`allowPeerMessaging=true`、`maxBroadcastRecipients=32`。所有数值项必须为正安全整数，`allowPeerMessaging` 必须为布尔，否则 `COMM_INVALID_CONFIG`。

### 2.3 方向授权矩阵（单播）

| 发送方 \ 目标 | lead | subagent（父/子） | subagent（同树其他） | external |
| --- | --- | --- | --- | --- |
| `lead` | 允许 | 允许 | 允许 | 允许 |
| `subagent` | 允许 | 允许 | `allowPeerMessaging=true` 时允许，否则 `COMM_FORBIDDEN` | 禁止（`COMM_FORBIDDEN`） |
| `external` | 允许 | 禁止 | 禁止 | 禁止 |

### 2.4 广播规则

- 仅 `event` 可广播；`request`/`response` 广播返回 `COMM_FORBIDDEN`。
- `external` 不可广播。
- `tree` 范围仅 `lead` 可发；`siblings` 需要 `allowPeerMessaging=true`；`children`/`subtree` 对树内内部 peer 开放。
- 接收者解析：`children`（直接子节点）、`siblings`（同父的 subagent，排除发送者）、`subtree`（所有后代 subagent）、`tree`（树内除 external 外的 peer，排除发送者）。
- 接收者数量超过 `maxBroadcastRecipients` 返回 `COMM_BROADCAST_TOO_LARGE`。

### 2.5 投递语义

1. 校验信封并确认发送方身份匹配。
2. 单播检查目标存在（`COMM_UNKNOWN_PEER`）与授权；广播检查授权与范围。
3. `commitDelivery`：幂等键 `sender.peerId + "\0" + envelope.id` 去重（`COMM_DUPLICATE_MESSAGE`）；每个发送方 60 秒滑动窗口限流（`COMM_RATE_LIMITED`）。
4. 入站：写入每个接收者的 inbox，按订阅顺序同步调用处理器；处理器异常记录审计 `comm.handler`（`COMM_HANDLER_ERROR`）但不影响其他接收者。
5. 审计：写入 `comm.send`（含 `outcome=delivered`、`recipients`、`proofGate` 等），失败发送由 `send` 捕获后写入 `outcome=rejected` + 错误码再抛出。
6. 请求/响应：`request()` 创建 pending（默认超时 `requestTimeoutMs`），超时写 `comm.request`（`outcome=timeout`）并以 `COMM_REQUEST_TIMEOUT` 拒绝；`respond()` 只接受 `request` 信封，自动填充 `correlationId`、反向目标与相同 channel；响应匹配失败返回 `COMM_CORRELATION_MISMATCH`，成功则解析 pending 并返回 `hop + 1` 的响应信封。
7. 生命周期：`unregisterPeer` 移除 peer、处理器、inbox，并以 `COMM_UNKNOWN_PEER` 拒绝相关 pending；`dispose` 以 `COMM_SHUTDOWN` 拒绝所有 pending，此后发送/注册/请求均返回 `COMM_SHUTDOWN`。

## 3. 外部接口（外部 SDK 网关）

### 3.1 主体与分级

`ExternalPrincipal = { id, tier, scopes[], allowedSessions? }`。每次调用依次校验：

1. 主体合法性（`EXT_INVALID_PRINCIPAL`）。
2. `params` 必须可 JSON 序列化（`EXT_INVALID_PARAMS`）。
3. 方法存在（`EXT_UNKNOWN_METHOD`）。
4. 等级：`EXTERNAL_TIER_LEVEL[principal.tier] >= EXTERNAL_TIER_LEVEL[spec.tier]`，否则 `EXT_FORBIDDEN_TIER`。
5. scope：方法所需 scope 必须全部出现在 `principal.scopes`，或主体持有通配 `*`，否则 `EXT_SCOPE_DENIED`。
6. 限流：每主体 60 秒窗口，默认 120 次/分钟，可配置，超限 `EXT_RATE_LIMITED`。
7. 会话白名单：处理器调用 `context.assertSession(sessionId)`，若主体定义 `allowedSessions` 且不包含该会话，返回 `EXT_SESSION_DENIED`。
8. 处理器返回非 JSON 值或抛出非 `CommError` 统一为 `EXT_HANDLER_ERROR`；抛出 `CommError` 原样透传。

处理器收到的 `principal` 是深拷贝快照，包含 `requestId` 与 `now`。成功与失败都写入 `external.call` 审计记录；发现接口 `listMethods(principal)` 只返回该主体有权调用的方法描述，不泄漏处理器。

### 3.2 默认方法目录（`bindCommMethods`）

| 方法 | 等级 | scope | 功能与限制 |
| --- | --- | --- | --- |
| `comm.ping` | observe | — | 握手，返回 `{ protocol, now }` |
| `comm.peers.list` | observe | `comm.read` | 列出可见 peer；可选 `sessionId` 须为标识符且通过会话白名单；主体有 `allowedSessions` 时仅聚合这些树；否则可传 `sessionId` 或列出全部 |
| `comm.audit.tail` | observe | `comm.audit` | 返回最新审计条目，`limit` 默认 20、范围 1–100 |
| `comm.inbox.read` | session | `comm.read` | `{ sessionId, peerId? }`；`peerId` 缺省为 `external:<principalId>:<sessionId>`；指定 peer 不存在返回 `COMM_UNKNOWN_PEER`；peer 不属于该树返回 `COMM_TREE_MISMATCH` |
| `comm.message.send` | session | `comm.send` | `{ sessionId, type, kind?: 'event'\|'request', channel?, ttlMs?, payload? }`；目标固定为该树 lead；缺少 lead 返回 `COMM_UNKNOWN_PEER`；首次自动注册/复用 external peer；`request` 等待 lead 响应并返回封装后的响应信封 |

### 3.3 JSON-RPC 2.0 适配

`handleJsonRpcRequest(gateway, principal, raw)` 映射：

| 条件 | JSON-RPC code | `error.data.code` |
| --- | --- | --- |
| 非对象请求 / 非法 `id` / 非 `2.0` / 缺少 `method` / 非法主体 | `-32600` | `EXT_INVALID_REQUEST` 或原错误码 |
| `params` 非 JSON | `-32602` | `EXT_INVALID_PARAMS` |
| 未知方法 | `-32601` | `EXT_UNKNOWN_METHOD` |
| 参数类 `CommError` | `-32602` | 原错误码 |
| 其他 `CommError` | `-32000` | 原错误码 |
| 非 `CommError` 异常 | `-32603` | `EXT_HANDLER_ERROR` |

`id` 仅接受字符串、数字或 `null`；缺失按 `null` 回显。

## 4. Rattle / AnTT / x86-model 信任门禁

### 4.1 证明包（`RattleProofBundle`，协议 `scaffold.proof/1`）

```json
{
  "protocol": "scaffold.proof/1",
  "contractId": "contract-vec-at",
  "sourceHash": "<sha256 hex>",
  "toolchain": { "rattle": "<ver>", "antt": "<ver>", "x86Model": "<ver>" },
  "environment": { "arch": "x86_64", "abi": "none", "kernelVersion": "6.12", "cpuFeatures": ["avx2"] },
  "obligations": [{ "id": "ob-1", "statement": "index < len", "status": "proved" }],
  "antt": "proved",
  "x86Model": "verified",
  "cacheKey": "<optional>"
}
```

### 4.2 判定规则（`evaluateProofGate`）

任一违反即拒绝，并返回全部违反码：

| 违反码 | 条件 |
| --- | --- |
| `PROOF_INVALID_BUNDLE` | 非对象；不可规范化序列化（例如环）；`contractId` 非非空字符串；义务条目畸形 |
| `PROOF_UNSUPPORTED_PROTOCOL` | `protocol !== 'scaffold.proof/1'` |
| `PROOF_SOURCE_HASH_INVALID` | `sourceHash` 非小写 SHA-256 hex |
| `PROOF_TOOLCHAIN_UNPINNED` | `toolchain` 缺少任一非空版本项 |
| `PROOF_NO_OBLIGATIONS` | `obligations` 非数组或为空 |
| `PROOF_OBLIGATIONS_OPEN` | 任一义务状态不是 `proved` |
| `PROOF_ANTT_NOT_PROVED` | `antt !== 'proved'` |
| `PROOF_X86_MODEL_NOT_VERIFIED` | 默认要求下 `x86Model !== 'verified'`；`requireX86Model: false` 可豁免 |
| `PROOF_ENVIRONMENT_MISMATCH` | 环境字段非法；`abi !== 'none'`（Rattle 仅支持无 glibc 目标）；或与 `expectedEnvironment` 的 `arch/abi/kernelVersion/cpuFeatures`（按集合）不一致 |

允许时返回 `{ allowed: true, violations: [], bundleHash }`，`bundleHash = SHA-256(canonicalJson(bundle))`，可直接作为 `CommProofRef.bundleHash` 随信封/晋升记录传播。

### 4.3 运行时接入（已实现）

`CommService` 在构造时创建 `RattleVerifier`，不改写 Cordis 或上游 Agent Loop，只通过能力缝、事件与 `subagents` 运行时桥接：

1. **工具注册**：`ctx.inject(['tools'], ...)` 向 `tools` 服务注册 8 个工具：`rattle_status`、`rattle_contract`、`rattle_compile`、`antt_check`、`x86_model_check`、`rattle_prove`、`comm_send`、`comm_peers`（`enableRattleTools: false` 可关闭）。`rattle_status` 只读探测环境、工具链版本、契约与最后门禁状态，缺二进制时返回 `available: false` 而不抛错。
2. **`tools/pre-execute`**：对 4 个带路径参数的 Rattle 工具（`rattle_compile`/`antt_check`/`x86_model_check`/`rattle_prove`）执行 `allowedRoots` 白名单校验；越界返回 `{ kind: 'deny', reason: 'RATTLE_PATH_DENIED: ...' }` 并写 `comm.policy.deny`。
3. **`tools/post-execute`**：`rattle_prove` 返回 `allowed !== true` 时写 `comm.gate.failure`（`code: RATTLE_PROOF_FAILED`，携带 violation 列表）并返回 `{ kind: 'block', feedback }`；`rattle_compile`/`antt_check`/`x86_model_check` 返回 `ok: false` 时写失败并 block；`result.isError` 或下游 block 同样落 `comm.gate.failure`；`rattle_prove` 为绿灯时清除该 `contractId` 的失败并记 `lastProofGate`。
4. **`agent/pre-step`**：调用 `next()` 后，若决策为 `enter`，扫描 root 与当前 Agent 精确作用域的未注入契约，向 `decision.messages` 追加 user 消息（`formatContractsMessage`），写 `comm.contract.inject`。主 Agent 用 `rattle_contract` 登记的契约通过 `subagents` 的树关系继承给子 Agent，且每个 Agent 只注入一次。
5. **`agent/turn-stopping`**：对尚未 steer 的证明失败记录，按 `agentId + contractId` 计数上限 `maxVerificationRetries`（默认 3），调用 `agent.steer(createUserMessage(...))` 注入失败反馈并写 `comm.gate.steer`；同一失败不重复 steer，防止无限重试。
6. **子 Agent 运行时桥接**：`installRuntimeBridge(ctx)` 监听 `subagent/start`、`subagent/end`、`agent/disposed`，在 `CommHub` 中把 root 注册为 `lead`、把子 Agent 注册为 `subagent` peer，并通过 `hub.onMessage` 订阅投递：
   - 发给 `lead` 的信封 → `agent.steer(createUserMessage(text))`（无 `steer` 时回退 `followup`）；
   - 发给 `subagent` 的信封 → `ctx.subagents.sendMessage(root, targetId, [{ type: 'text', text }], { signal: AbortSignal.timeout(bridgeTimeoutMs) })`；
   - `request` 信封由桥自动回 `comm.delivery.ack` 响应；
   - 子 Agent 用 `comm_send` 发消息，`subagents.rootOf` 解析所在树，未知/已释放 Agent 返回 `COMM_UNKNOWN_PEER`。
7. **瓮城晋升门禁**：`promoteCandidate({ contractId, bundle, sourcePath?, candidateId? })` 同步执行 `evaluateProofGate`，并强制 `rattle.environment` 已配置、`bundle.contractId === contractId`；提供 `sourcePath` 时重算 `hashSourceTree` 检测证明后源码漂移（`PROOF_SOURCE_HASH_INVALID`）；写 `comm.promotion.gate` 并返回 `{ allowed, contractId, gate, bundleHash?, auditSeq, violations }`。
8. **真实子进程 Provider（`src/rattle.ts`）**：`RattleVerifier` 通过 `spawn(shell: false)` 调外部 CLI，默认命令为 `rattle build <source>`、`rattle build --unproved <source>`、`antt check <target>`、`x86-run <binary>`；支持 `version`/`--version` 探测（失败 `RATTLE_TOOLCHAIN_UNAVAILABLE`）、`allowedRoots` 白名单、`timeoutMs`（默认 300000）、`maxOutputBytes`、AbortSignal（`RATTLE_ABORTED` / `RATTLE_TIMEOUT`）、`cacheDir`（`rattle-compile/` 与 `antt/`，子进程 `ANTT_CACHE_DIR`）。正式证明按 `sourceHash + contractId + mode + obligations + toolVersion` 缓存并标 `cacheHit`；`--unproved` 永不缓存且 `prove` 直接以 `RATTLE_PROOF_FAILED` 拒绝。证明时任一阶段未配置/失败均如实写入 `bundle` 的 `antt: 'unproved'`、`x86Model: 'skipped'` 等状态，由 `evaluateProofGate` 拒绝，不伪造通过。

### 4.4 3.4.2 Beta 产品化全面引入

- **默认启用**：base bundle 的 `comm` 条目显式启用 `enableRattleTools: true`、`enableSubagentBridge: true`、`maxVerificationRetries: 3`；未配置 worker 工具链时保持 fail-closed，不伪造成功。
- **内置 Agent Skill**：`packages/preset/agent-preset/skills/rattle/SKILL.md` 随标准预设交付，指导模型按 `rattle_status` → `rattle_contract` → `rattle_compile`（proved）→ `antt_check` / `x86_model_check` → `rattle_prove` 执行，并明确禁止用 `--unproved` 通过门禁。
- **门禁命令行**：`pnpm run rattle:verify -- --config <profile> [--out-dir <dir>]` 读取 PVE/ANOLISA profile，执行 G0 工具链/环境探测、G1 真实 proved 构建、G2 证明门禁与独立复验，G3 性能契约标为 `not-evaluated`；写出 `rattle-gate-report.json` 与 `rattle-gate-manifest.json`（固定报告、配置与附加证据的 SHA-256 与字节数），红灯或无法运行返回非零。
- **PVE/ANOLISA 环境模板**：`scripts/rattle/profiles/pve-anolisa.example.json` 与 `scripts/rattle/pve/rattle-pve-adapter` 固化 `/opt/rattle-pve/bin/{rattle,antt,x86-run}`、`/srv/scaffold-rattle/work`、`/srv/scaffold-rattle/cache` 与 `0.2.0+3237c1496bb7` / `4.33.1` 版本钉扎；macOS/Windows 安装包不内置 Linux 工具链，客户端通过 profile 或远端 worker 使用。

配置示例：

```yaml
- id: comm
  name: '@deepseek-ai/dsh-comm'
  config:
    rattle:
      rattle: { bin: /opt/rattle-pve/bin/rattle, version: '0.2.0+3237c1496bb7' }
      antt: { bin: /opt/rattle-pve/bin/antt, version: '0.2.0+3237c1496bb7' }
      x86Model: { bin: /opt/rattle-pve/bin/x86-run, version: '4.33.1', prefixArgs: ['--threads', '8'] }
      environment: { arch: x86_64, abi: none, kernelVersion: '6.1.0-52-amd64', cpuFeatures: [sse4_2, avx2, bmi2, fma] }
      allowedRoots: [/srv/scaffold-rattle/work]
      cacheDir: /srv/scaffold-rattle/cache
    enableRattleTools: true
    enableSubagentBridge: true
    bridgeTimeoutMs: 30000
    maxVerificationRetries: 3
```

未配置 `rattle.environment` 时，`rattle_prove` 与 `promoteCandidate` 一律 fail-closed（`RATTLE_ENVIRONMENT_UNCONFIGURED` / 违规拒绝）。真实编译/验证仍限定在 PVE/ANOLISA（x86-64 Linux、无 glibc、内核与 CPU 特性与 `environment` 一致）的预构建工具链镜像中；`--unproved` 仅用于开发期快速试错，绝不晋升。Rattle 自举成本高（32 GiB 内存、4–6 小时），必须共享预构建服务而非每任务构建。Rattle 的 panic 会终止验证进程，由主 Agent/编排层负责重启与重试上限；Rattle 不替代调度层。

## 5. 错误码总览

内部 `COMM_*`：`INVALID_CONFIG`、`INVALID_PEER`、`INVALID_ENVELOPE`、`UNSUPPORTED_PROTOCOL`、`UNAUTHORIZED`、`FORBIDDEN`、`TREE_MISMATCH`、`UNKNOWN_PEER`、`DUPLICATE_PEER`、`DUPLICATE_MESSAGE`、`HOP_LIMIT`、`TTL_EXPIRED`、`PAYLOAD_TOO_LARGE`、`RATE_LIMITED`、`BROADCAST_TOO_LARGE`、`CORRELATION_MISMATCH`、`REQUEST_TIMEOUT`、`PENDING_LIMIT`、`PEER_LIMIT`、`HANDLER_ERROR`、`SHUTDOWN`。

Rattle Provider 错误码：`RATTLE_TOOLCHAIN_UNAVAILABLE`、`RATTLE_INVALID_CONFIG`、`RATTLE_INVALID_REQUEST`、`RATTLE_PATH_DENIED`、`RATTLE_EXECUTION_FAILED`、`RATTLE_TIMEOUT`、`RATTLE_ABORTED`、`RATTLE_ENVIRONMENT_UNCONFIGURED`、`RATTLE_PROOF_FAILED`。

外部 `EXT_*`：`INVALID_PRINCIPAL`、`UNKNOWN_METHOD`、`DUPLICATE_METHOD`、`INVALID_METHOD`、`FORBIDDEN_TIER`、`SCOPE_DENIED`、`SESSION_DENIED`、`EXT_RATE_LIMITED`、`INVALID_PARAMS`、`EXT_HANDLER_ERROR`、`INVALID_REQUEST`。

## 6. 审计链

`AuditLog` 每条记录包含 `{ seq, ts, record, prevHash, hash }`，其中 `hash = sha256(canonicalJson({ seq, ts, record, prevHash }))`，`seq` 从 1 连续递增，首条 `prevHash = 64 个 '0'`。`verifyAuditChain` 逐条复算序号、前向哈希链接与自身哈希，任何篡改、插入、重排都可检出。内部 Hub 与外部网关共享同一 `AuditLog` 实例（由 `CommService` 构造并注入）。