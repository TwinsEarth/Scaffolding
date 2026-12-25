---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-agentos-universe-events

English | [中文](2026-12-23-agentos-universe-events.zh.md)

## Summary

Adds four log-only AgentOS Universe session event types (`universe/adopt`, `universe/leave`, `universe/status`, and `agentos/main`) and two `MessageSource` variants (`agentos.main` and `agentos.child-input`) for directives from a Universe main Agent and forwarded child-session input. Session format version stays at 4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

All four new event roots are log-only (never model-visible surface events) and are added to KNOWN_SESSION_EVENT_TYPES by the generated runtime vocabulary, so current readers understand them without deriving chat messages from them. Older readers that predate this build preserve unknown `agentos.main` and `agentos.child-input` source objects by `kind` metadata and never infer owner authority from them; the reader without the new event names in its vocabulary treats unknown non-ignorable event types by the standard SessionEvent refusal contract, so mixed-version log sharing across builds without the AgentOS host plugin is avoided. Prior logs without Universe events decode identically to before because existing event payloads and required fields are unchanged. No monetary or fiat state is introduced: credit limits remain integers in token-budget metadata.

<a id="verification"></a>
## Verification

Ran gen-persistence-catalog and persistence-changes --check to verify fresh catalogs, schema snapshot, known-event-types module, and record hashes; ran `agentos-persistence.spec.ts` through Vitest to encode and strictly decode V4 rows for all four new event types and both new MessageSource variants, restore through the current sessionFormatCatalog, and fold the restored Universe events; ran `tsc -b tsconfig.host.json` and Vitest on packages/agentos/agentos-universe/tests/universe.spec.ts.

<a id="dev-note"></a>
## Dev Note

None.
