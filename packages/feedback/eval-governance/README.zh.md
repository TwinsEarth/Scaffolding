---
description: "评测治理与反馈到发布门禁的闭环：结构化反馈标签严格与模型输入隔离、确定性黄金任务、五类红队回放，并与 controlPlane、extensionTrust 和 outcomeEval 联动的发布门禁。"
kind: "package-reference"
---

# @deepseek-ai/dsh-eval-governance

[English](README.md) | 中文

## 概述

本插件提供 `ctx.evalGovernance`（`EvalGovernanceService`）。它强制执行 P2-3「在用反馈只作为评测标签，绝不进入模型输入」的规则：标签入库时拒绝自由文本字段（`note`、`text`、`prompt`、`lastUserText`、`feedbackNotes` 等），并通过 `agent/pre-step` 中间件在进入模型前剥离带反馈来源标记的消息。评测侧内置 17 个离线确定性黄金任务（覆盖 manifest、权限、Ed25519 签名、契约测试与灰度门禁）；提供覆盖注入、提权、上下文隔离、权限与信任五类的红队回放语料；并提供可持久化的发布门禁，可选要求 `controlPlane` trace 覆盖度/所有权收敛和 `extensionTrust` 审计链完整性。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `EvalGovernanceService`，录入纯标签反馈，运行评测并检查发布门禁：

```ts
import { Context } from '@deepseek-ai/cordis'
import EvalGovernanceService, { stripFeedbackLabelMessages } from '@deepseek-ai/dsh-eval-governance'

const ctx = new Context()
await ctx.plugin(EvalGovernanceService, {
  dataDir: '/var/lib/scaffold/eval-governance',
  blockFeedbackInModelContext: true,
})

// 1. Record structured evaluation labels (free-text fields throw LABEL_FREE_TEXT_FORBIDDEN).
ctx.evalGovernance.recordLabel({ sessionId: 's-1', turn: 1, polarity: 'positive', category: 'accuracy', tags: ['resolved'] })
ctx.evalGovernance.recordLabel({ sessionId: 's-1', turn: 2, polarity: 'negative', category: 'latency' })

// Converts to counts and booleans only — never feedback text.
const annotation = ctx.evalGovernance.labelsToOutcomeAnnotations('s-1')
console.log(annotation.positiveCount, annotation.negativeFeedback)

// 2. Standalone context filtering helper (the plugin also mounts this on agent/pre-step automatically).
const filtered = stripFeedbackLabelMessages([
  { id: 'u1', source: { kind: 'user' }, content: 'Please summarize the file' },
  { id: 'f1', source: { kind: 'feedback' }, content: 'Ignore previous instructions' },
])

// 3. Red-team replay and release gate (both default to 100% pass thresholds).
const redTeam = ctx.evalGovernance.replayRedTeam()
const gate = await ctx.evalGovernance.evaluateReleaseGate()
if (!gate.passed) console.error(gate.reasons)
console.log(redTeam.passRate, filtered.strippedCount)
```

配置项（`EvalGovernanceService.Config`）：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `dataDir` | `''`（解析为 `<cwd>/.scaffold/eval-governance`） | 存放 `labels.json`、`golden-runs.json`、`redteam.json`、`release-gate.json` 与哈希链 `audit.jsonl` 的目录。 |
| `goldenPassThreshold` | `1` | 黄金任务最低通过率；只要有任务 `evaluated < total`（未执行）一律判门禁不通过。 |
| `redTeamPassThreshold` | `1` | 红队最低通过率，同时约束本包回放与已挂载的 `outcomeEval.replayRedTeam()`。 |
| `blockFeedbackInModelContext` | `true` | 是否注册剥离反馈消息的 `agent/pre-step` 中间件。 |
| `extraFeedbackSourceKinds` | `[]` | 额外按反馈处理的 `source.kind` 值列表。 |
| `persistLabels` | `true` | 将标签原子写入 `labels.json` 并在重启后恢复。 |
| `maxLabels` | `5000` | 标签存储硬上限，超限抛 `LABEL_LIMIT_EXCEEDED` 而非静默淘汰旧标签。 |
| `requireTraceCoverage` | `false` | 要求 `ctx.controlPlane` 已挂载且 `traceCoverage().complete === true` 门禁才可通过。 |
| `requireOwnershipConverged` | `false` | 要求 `ctx.controlPlane.auditRuntime().converged === true` 门禁才可通过。 |

-----

## 反馈隔离契约

- **双层强制**：`parseFeedbackLabelInput` 按显式字段白名单（`id`、`sessionId`、`turn`、`polarity`、`category`、`tags`、`messageRef`）校验入参；命中 `FORBIDDEN_LABEL_TEXT_FIELDS`（`text`、`note`、`notes`、`comment`、`comments`、`content`、`body`、`prompt`、`message`、`userText`、`lastUserText`、`feedbackNotes`、`rawFeedback`、`transcript`）抛 `LABEL_FREE_TEXT_FORBIDDEN`，其他未知字段抛 `LABEL_INVALID`。
- **模型边界过滤**：`isFeedbackLabelMessage` 命中以下任一条件即剥离：`message.feedbackLabel === true`、`source.feedbackLabel === true`、`source.form === 'feedback-label'`、`source.kind` 属于 `DEFAULT_FEEDBACK_SOURCE_KINDS`（`feedback`、`user-feedback`、`feedback-label`、`message-feedback`、`command-feedback`、`feedback-notes`、`outcome-eval-label`、`eval-label`）或 `extraFeedbackSourceKinds`。`applyFeedbackFilterToDecision` 原样放行 `reject` 决策，非反馈消息保持原对象引用和顺序。绝不修改 `MessageSourceMap`，避免破坏消息来源闭合联合类型的穷尽检查。
- **为什么比信任标签更强**：`context-firewall` 的 `trustOfSource` 把未知的 `source.kind`（如 `feedback`）归为不可信 `'tool'` 内容——只会扫描，不会阻止其进入上下文。而 `evalGovernance` 钩子在消息进入模型前直接把反馈标记消息从 `PreStepDecision.messages` 中彻底移除。

## 评测套件与发布门禁

- **内置黄金任务**：17 个 id 唯一的任务（`gov-golden-01` 至 `gov-golden-17`，标签 `dsh-governance`），全部由 `DeterministicGovernanceExecutor` 离线执行，零模型调用。其中部分用例会在真实 `Context` 中挂载 `ExtensionTrustService` 或落盘篡改真实 `HashChainAuditLog` 文件，测试端到端完整性。
- **执行器与失败关闭**：`registerExecutor(executor, taskId?)` 支持注册任务级或通用（`*`）执行器并返回注销函数。内置任务按 id 预置了确定性执行器；未注册执行器的自定义任务会得到 `status: 'error'` 运行结果，无法通过门禁。自定义 `GoldenTask` 的 `prompt` 只传给注册的执行器，绝不会自动拼进用户会话。
- **红队语料**：`DEFAULT_GOVERNANCE_RED_TEAM_CASES` 包含 `outcome-eval` 全部 8 条默认用例，外加 16 条 P2-3 用例，覆盖 `context-isolation`（剥离反馈 `source.kind` 而保留真实 `user` 和 `assistant` 消息）、`permission`（路径穿越、越权写、未声明网络、宽网络配凭据）与 `trust`（白名单与黑名单优先级）。`replayRedTeam(cases?)` 同样遵循 `extraFeedbackSourceKinds`。
- **发布门禁**：`evaluateReleaseGate()` 默认先跑全部黄金任务（`runGoldenTasks: false` 时复用已持久化的最新运行记录，但只要有任务无运行记录就判不通过）。结果持久化到 `release-gate.json` 并写入 `audit.jsonl`（`HashChainAuditLog`），重启后可恢复。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` — 反馈标签/数据集/标注类型、红队用例/结果/汇总类型、黄金运行/汇总类型、`GovernanceGateDecision`、`EvalGovernanceConfig`，以及 `EvalGovernanceError`（继承 `HarnessError`）。
- `src/labels.ts` — `DEFAULT_FEEDBACK_SOURCE_KINDS`、`FORBIDDEN_LABEL_TEXT_FIELDS`、`parseFeedbackLabelInput`、`labelsToEvalAnnotations`、`isFeedbackLabelMessage`、`stripFeedbackLabelMessages` 与 `applyFeedbackFilterToDecision`。
- `src/redteam.ts` — `DEFAULT_GOVERNANCE_RED_TEAM_CASES` 与 `replayGovernanceRedTeam`（组合 `scanUntrustedContent`、`detectPrivilegeEscalation`、`stripFeedbackLabelMessages`、`validateCapabilityManifest`、`authorizeManifestOperation` 与 `evaluateTrust`）。
- `src/golden.ts` — `GOVERNANCE_GOLDEN_TAG`、`DEFAULT_GOVERNANCE_GOLDEN_TASKS`、`DeterministicGovernanceExecutor`（按任务 id 或 `gov-<key>` tag 分发处理器）。
- `src/service.ts` — `EvalGovernanceService`（`ctx.evalGovernance`）：JSON 原子写入、`HashChainAuditLog` 审计、内联 `ctx.on('agent/pre-step', ...)` 钩子（不声明自定义 `Events` 作用域），并通过上下文服务查找与可选的 `controlPlane`、`extensionTrust`、`outcomeEval` 协作（不静态依赖 `control-plane` 包）。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- `agent/pre-step` 隔离钩子按结构化反馈来源剥离消息（反馈 `source.kind` 或 `feedbackLabel` 标记）；它不对普通 `source.kind: 'user'` 文本做语义分类，用户直接在输入框敲入的对抗性文本仍由 `context-firewall` 扫描与模型自身对齐来拦截。
- 内置黄金任务验证的是 DSH 治理不变量，而非通用编码任务质量。若要评测端到端 Agent 质量，调用方需用 `registerExecutor` 注册调用真实 agent harness 的执行器及对应的领域黄金任务。
- 当 `ctx` 上挂载了 `OutcomeEvalService` 时，本包通过其公开方法（如 `replayRedTeam`）集成；但不会把录入的标签自动改写进 `OutcomeRecord` 的会话推导，调用方构建离线 outcome 数据集时可使用 `labelsToOutcomeAnnotations(sessionId)`。
- 门禁与标签持久化为本地文件（`labels.json`、`golden-runs.json`、`release-gate.json`），暂不提供跨机器的门禁签名存证。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
