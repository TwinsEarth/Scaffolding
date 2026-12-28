---
name: rattle
description: Use when asked to implement, compile, prove, review, or gate Rattle contracts for low-level or safety-critical code, when running the Rattle/AnTT/x86-model proof workflow or rattle:verify gate, or when diagnosing Rattle toolchain readiness and fail-closed proof failures.
---

# Rattle proofs and gate

Rattle is a research-preview systems language with a Rust-like dependent type system, a self-hosted compiler, the AnTT proof assistant, and an executable x86/Linux formal model. It is a trusted-inner-loop quality gate only: do not use it to validate untrusted or external code.

The Rattle toolchain runs on x86-64 Linux with no glibc. A macOS or Windows client does not execute Rattle binaries locally; configure a real PVE/ANOLISA worker profile (`comm.rattle`) or run the gate on that worker. Never fabricate proof output or treat an `--unproved` build as proved.

## Tools

- `rattle_status` — read-only readiness check: configured environment, per-tool version probes, active contracts, unresolved proof failures, last gate decision. Call this first when Rattle availability is uncertain.
- `rattle_contract` — register a mathematical contract and its obligations for the current Agent; obligations are injected into subsequent turns.
- `rattle_compile` — run `rattle build <source>` (default `proved`). `mode: "unproved"` is development-only and can never pass the gate.
- `antt_check` — run `antt check <target>` against the shared AnTT cache.
- `x86_model_check` — run `x86-run <binary>` to verify lowered machine code preserves source semantics in the declared environment.
- `rattle_prove` — run the full pipeline (proved compile, AnTT, x86-model, bundle hash, proof gate). Promotion is allowed only when it returns `allowed: true`.
- `comm_send` / `comm_peers` — message peers or inspect peers when coordinating subagents.

## Standard workflow

1. Call `rattle_status`. If `configured` is false or any toolchain entry is unavailable, stop and report the missing `comm.rattle` configuration or binary. Do not claim proof success or retry blindly.
2. Register the contract with `rattle_contract`, including explicit, checkable obligations.
3. Inspect source paths against `allowedRoots`; never attempt to bypass path confinement.
4. Compile with `rattle_compile` in `proved` mode. Fix compile errors before continuing.
5. Run `antt_check` and `x86_model_check` when the request supplies targets, or call `rattle_prove` to run all stages and evaluate the gate.
6. Require `rattle_prove` `allowed: true` before any promotion or completion claim. A red gate blocks promotion; read `gate.violations` and report the exact failing codes and missing stages. The Agent loop steers on rejection up to `maxVerificationRetries` (default 3); after that, stop and report blockers.

## Proof-gate rules (`scaffold.proof/1`)

The bundle must contain a proved compile, a proved AnTT status, a verified x86-model status (unless `requireX86Model` is explicitly false), at least one discharged obligation, a valid source hash, and a declared environment matching the configured `arch=x86_64`, `abi=none`, `kernelVersion`, and `cpuFeatures`. Missing environment configuration fails closed. Do not edit bundle JSON or invent hashes.

## Repository gate CLI

Run the deterministic gate from a configured Linux worker or any host with the toolchain binaries:

```sh
pnpm run rattle:verify -- --config scripts/rattle/profiles/pve-anolisa.example.json --out-dir <dir>
```

The command writes `rattle-gate-report.json` and `rattle-gate-manifest.json` and exits 0 only when G0–G2 pass:

- **G0 toolchain & environment**: version probes succeed; worker environment is declared.
- **G1 proved build**: real `rattle build` (proved) succeeds and its source hash matches the bundle.
- **G2 proof gate**: provider gate and independent re-evaluation both allow the returned bundle with identical hashes and no violations.
- **G3 contract & performance**: debug build speed, incremental compile latency, and O3 parity are external benchmark evidence; the deterministic gate reports `not-evaluated` and never fabricates a pass.

PVE/ANOLISA profile: `/opt/rattle-pve/bin/{rattle,antt,x86-run}`, work tree under `/srv/scaffold-rattle/work`, cache under `/srv/scaffold-rattle/cache`. The PVE Docker adapter lives at `scripts/rattle/pve/rattle-pve-adapter`. Choose real profiles/config over hardcoding credentials; never put keys or passwords in profiles or output.