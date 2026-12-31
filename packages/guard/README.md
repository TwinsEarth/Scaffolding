---
description: "Package map for the guard family: loop-hygiene guards, the context trust firewall, and the runtime budget governor, for users and maintainers choosing or composing the guards."
kind: "package-group"
---

# guard/ — loop-hygiene guard family

English | [中文](README.zh.md)

## Summary

The `guard/` group keeps the agent loop productive and safe. `repeat-tool-reminder` notices repeated identical tool calls and reminds the model to change approach or finish; `timeout-policy` puts a time limit on tool calls that declare one. `context-firewall` labels content trust, scans untrusted input for prompt-injection patterns, blocks privilege escalation from untrusted context, and records interceptions in a hash-chained audit ledger. `runtime-governor` enforces per-turn and per-session budgets with warnings, graceful stop, persisted summaries, and no-progress detection. The first two ship in the `dsh` base bundle; the firewall and governor ship in the AgentOS bundle.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

Each plugin has a focused role; the README below explains when to keep, tune, or remove it.

| Package | What it provides |
|---|---|
| [`repeat-tool-reminder/`](repeat-tool-reminder/README.md) | Reminds the model when it repeats the same tool call, so it changes approach or finishes |
| [`timeout-policy/`](timeout-policy/README.md) | Times out tool calls that declare a limit, so the model gets a clear error instead of waiting forever |
| [`context-firewall/`](context-firewall/README.md) | Labels trust, quarantines prompt injection from untrusted sources, blocks privilege escalation, and hash-chain audits interceptions |
| [`runtime-governor/`](runtime-governor/README.md) | Enforces turn/session budgets, injects warnings at 70%/90%, stops gracefully with a summary, and detects no-progress loops |

-----

<a id="related-documentation"></a>
## Related documentation

Start with the tools subsystem reference for the tool-call pipeline, then the reminder's configuration and the timeout library behind the policy.

- [Tools subsystem reference](../../docs/subsystems/tools.md) — the tool-call pipeline and decisions both guards build on.
- [Generated configuration catalog](../../docs/config-catalog.md#deepseek-aidsh-repeat-tool-reminder) — every accepted field of the repeat-call reminder.
- [dsh-timeout](../util/timeout/README.md) — the shared timeout library and timing/termination split `timeout-policy` enforces.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
