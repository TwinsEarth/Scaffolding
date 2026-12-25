import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLedger, AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it } from 'vitest'
import { CapabilityCatalog, UniversePolicyGate, normalizeAction, type PolicyActionRequest } from '../src/index.ts'

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function req(toolName: string, params: Record<string, unknown> = {}, extra: Partial<PolicyActionRequest> = {}): PolicyActionRequest {
  const cwd = extra.cwd ?? makeDir('pol-cwd-')
  return {
    sessionId: 'sess-1',
    cwd,
    toolName,
    params,
    invocationId: extra.invocationId ?? 'inv-1',
    ...extra,
  }
}

describe('Policy classifier and UniversePolicyGate (Decisions 2, 3, 4, 5, 7)', () => {
  it('Decision 2: maps tools to G0/G1/G2 deterministically and aggressive tasks to sandbox_exec rewrite (G1)', () => {
    const audit = new AuditLedger({ directory: join(makeDir('pol-'), 'audit') })
    const gate = new UniversePolicyGate({ audit })

    expect(gate.evaluate(req('read', { path: 'a.ts' })).riskLevel).toBe('G0')
    const write = gate.evaluate(req('write', { path: 'src/a.ts' }, { cwd: process.cwd() }))
    expect(write.riskLevel).toBe('G1')
    expect(write.kind).toBe('allow')

    const rm = gate.evaluate(req('bash', { command: 'rm -rf build' }))
    expect(rm.riskLevel).toBe('G2')
    expect(rm.kind).toBe('confirm')

    const agg = gate.evaluate(req('bash', { command: 'rm -rf dist' }, { aggressive: true, sandboxSinkCapable: true }))
    expect(agg.kind).toBe('allow')
    expect(agg.riskLevel).toBe('G1')
    expect(agg.ruleId).toBe('sandbox.sink-to-wengcheng')
    expect(agg.sandboxRewrite?.targetToolName).toBe('sandbox_exec')

    const authz = gate.authorizeExecution(req('bash', { command: 'rm -rf tmp2' }, { aggressive: true }))
    expect(authz.allowed).toBe(true)
    if (authz.allowed) {
      expect(authz.executionRequest.toolName).toBe('sandbox_exec')
      expect(authz.executionRequest.inSandbox).toBe(true)
    }
  })

  it('Decision 3: rejects fiat payment/withdrawal with AGENTOS_FIAT_PAYMENT_FORBIDDEN and never allows approval override', () => {
    const gate = new UniversePolicyGate({ audit: new AuditLedger({ directory: join(makeDir('pol-fiat-'), 'audit') }) })
    const fiatCases: [string, Record<string, unknown>][] = [
      ['withdraw', { amount: 100 }],
      ['external_request', { paymentMethod: 'fiat', amount: 50 }],
      ['external_request', { fiatAmount: 25 }],
      ['bash', { command: 'pay 100 USD to seller' }],
    ]
    for (const [tool, params] of fiatCases) {
      const d = gate.evaluate(req(tool, params))
      expect(d.kind).toBe('deny')
      expect(d.code).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
    }
    // Even presenting an arbitrary token on a denied action cannot bypass deny.
    const authz = gate.authorizeExecution(req('external_request', { paymentMethod: 'fiat', amount: 10 }), 'forged-token')
    expect(authz.allowed).toBe(false)
    if (!authz.allowed) expect(authz.code).toBe('AGENTOS_FIAT_PAYMENT_FORBIDDEN')
  })

  it('Decision 5: rejects external untrusted tasks without container isolation (even in sandbox)', () => {
    const gate = new UniversePolicyGate({ audit: new AuditLedger({ directory: join(makeDir('pol-ext-'), 'audit') }) })
    for (const inSandbox of [false, true]) {
      const d = gate.evaluate(req('bash', { command: 'echo hi' }, { externalUntrusted: true, containerAvailable: false, inSandbox }))
      expect(d.kind).toBe('deny')
      expect(d.code).toBe('AGENTOS_CONTAINER_REQUIRED')
    }
    const withContainer = gate.evaluate(req('bash', { command: 'echo hi' }, { externalUntrusted: true, containerAvailable: true, inSandbox: true }))
    expect(withContainer.kind).not.toBe('deny')
  })

  it('Decision 4: network publish requires NetworkConsent active; over-quota bounty requires confirmation', () => {
    const gate = new UniversePolicyGate({ audit: new AuditLedger({ directory: join(makeDir('pol-net-'), 'audit') }) })
    const off = gate.evaluate(req('network_publish', { task: 't1', networkConsentEnabled: false, rewardCredits: 0 }))
    expect(off.kind).toBe('deny')
    expect(off.code).toBe('AGENTOS_NETWORK_CONSENT_REQUIRED')

    const overQuota = gate.evaluate(req('network_publish', { task: 't1', networkConsentEnabled: true, rewardCredits: 100, withinConsentQuota: false }))
    expect(overQuota.kind).toBe('confirm')
    expect(overQuota.ruleId).toBe('network.bounty-over-quota')

    const inQuota = gate.evaluate(req('network_publish', { task: 't1', networkConsentEnabled: true, rewardCredits: 0, withinConsentQuota: true }))
    expect(inQuota.kind).toBe('confirm')
    expect(inQuota.ruleId).toBe('external.first-publish')
  })

  it('G0/G1 safe tools do not need confirmation; G2 confirmation token is bound to exact params and single-use', () => {
    let now = Date.now()
    const audit = new AuditLedger({ directory: join(makeDir('pol-appr-'), 'audit') })
    const gate = new UniversePolicyGate({ audit, now: () => now })

    const g0 = gate.authorizeExecution(req('read', { path: 'README.md' }))
    expect(g0.allowed).toBe(true)
    const g1 = gate.authorizeExecution(req('write', { path: 'src/index.ts' }, { cwd: process.cwd() }))
    expect(g1.allowed).toBe(true)

    const base = req('bash', { command: 'rm -rf build' }, { invocationId: 'inv-confirm-1' })
    const first = gate.authorizeExecution(base)
    expect(first.allowed).toBe(false)
    if (first.allowed || first.approvalToken === undefined) throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', 'expected confirmation token')
    const token = first.approvalToken

    // Changed params -> rejected, and the original token is NOT consumed on mismatch.
    const changed = req('bash', { command: 'rm -rf other' }, { invocationId: 'inv-confirm-1' })
    const mismatch = gate.authorizeExecution(changed, token)
    expect(mismatch.allowed).toBe(false)
    if (!mismatch.allowed) expect(mismatch.code).toBe('AGENTOS_APPROVAL_PARAMS_MISMATCH')

    // Same parameters -> allowed and consumed.
    const okRes = gate.authorizeExecution(base, token)
    expect(okRes.allowed).toBe(true)
    if (okRes.allowed) expect(okRes.viaApproval).toBe(true)

    // Replay -> rejected as already used.
    const replay = gate.authorizeExecution(base, token)
    expect(replay.allowed).toBe(false)
    if (!replay.allowed) expect(replay.code).toBe('AGENTOS_APPROVAL_ALREADY_USED')

    // Expiry: a fresh token expires after TTL.
    const expReq = req('bash', { command: 'rm -rf expired' }, { invocationId: 'inv-exp-1' })
    const expFirst = gate.authorizeExecution(expReq)
    if (expFirst.allowed || expFirst.approvalToken === undefined) throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', 'expected expiry token')
    now += 200_000
    const expired = gate.authorizeExecution(expReq, expFirst.approvalToken)
    expect(expired.allowed).toBe(false)
    if (!expired.allowed) expect(expired.code).toBe('AGENTOS_APPROVAL_EXPIRED')
  })

  it('v3.2.5 G2 regression: routine read/edit/shell tools are G0/G1 while delete, outside-workspace and unknown stay fail-closed G2', () => {
    const audit = new AuditLedger({ directory: join(makeDir('pol-reg-'), 'audit') })
    const gate = new UniversePolicyGate({ audit })
    const cwd = makeDir('pol-reg-cwd-')

    // Routine read-only/UI tools used to fall through to unknown.fail-closed-g2.
    for (const [tool, params] of [
      ['todo_write', { todos: [] }],
      ['web_fetch', { url: 'https://example.test' }],
      ['skill', { name: 'demo' }],
      ['present', { files: [{ path: 'README.md' }] }],
      ['ask_user_question', { questions: [] }],
    ] as [string, Record<string, unknown>][]) {
      const d = gate.evaluate(req(tool, params, { cwd }))
      expect(d.kind, tool).toBe('allow')
      expect(d.riskLevel, tool).toBe('G0')
      expect(d.ruleId, tool).not.toBe('unknown.fail-closed-g2')
    }

    // Routine workspace shell/commands.
    for (const command of ['ls -la', 'cat package.json', 'mkdir -p src/new-dir', 'pnpm --filter demo test', 'npm run lint']) {
      const d = gate.evaluate(req('bash', { command }, { cwd }))
      expect(d.kind, command).toBe('allow')
      expect(d.ruleId, command).not.toBe('unknown.fail-closed-g2')
    }
    expect(gate.evaluate(req('bash', { command: 'ls -la' }, { cwd })).riskLevel).toBe('G0')
    expect(gate.evaluate(req('bash', { command: 'mkdir -p src/new-dir' }, { cwd })).riskLevel).toBe('G1')

    // apply_patch and str_replace_editor inside the workspace are G1 edits.
    const insidePatch = '*** Begin Patch\n*** Add File: src/a.ts\n+export const a = 1\n*** End Patch'
    const patchInside = gate.evaluate(req('apply_patch', { input: insidePatch }, { cwd }))
    expect(patchInside.kind).toBe('allow')
    expect(patchInside.riskLevel).toBe('G1')

    const editInside = gate.evaluate(req('str_replace_editor', { command: 'create', path: 'src/b.ts', file_text: 'x' }, { cwd }))
    expect(editInside.kind).toBe('allow')
    expect(editInside.riskLevel).toBe('G1')

    // Guardrails stay intact: deletions, writes outside workspace, sensitive reads and unknown actions still need G2.
    const deletePatch = '*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch'
    const patchDelete = gate.evaluate(req('apply_patch', { input: deletePatch }, { cwd }))
    expect(patchDelete.kind).toBe('confirm')
    expect(patchDelete.riskLevel).toBe('G2')

    const outsidePatch = `*** Begin Patch\n*** Add File: ${join(cwd, '..', 'escape.txt')}\n+x\n*** End Patch`
    const patchOutside = gate.evaluate(req('apply_patch', { input: outsidePatch }, { cwd }))
    expect(patchOutside.kind).toBe('confirm')
    expect(patchOutside.riskLevel).toBe('G2')

    const editOutside = gate.evaluate(req('str_replace_editor', { command: 'create', path: '../escape.txt', file_text: 'x' }, { cwd }))
    expect(editOutside.kind).toBe('confirm')
    expect(editOutside.riskLevel).toBe('G2')

    for (const command of ['cat .env', 'cat ../secret.txt', 'cat /etc/passwd', 'ls; rm -rf src', 'mkdir -p ../escape', 'bash -c unknown']) {
      const d = gate.evaluate(req('bash', { command }, { cwd }))
      expect(d.kind, command).not.toBe('allow')
    }
    const unknown = gate.evaluate(req('mystery_side_effect_tool', {}, { cwd }))
    expect(unknown.kind).toBe('confirm')
    expect(unknown.ruleId).toBe('unknown.fail-closed-g2')
  })

  it('Decision 7: unknown-source plugin installs denied (AGENTOS_PLUGIN_UNKNOWN_SOURCE), pre-approved allowed through install gate', () => {
    const audit = new AuditLedger({ directory: join(makeDir('pol-plug-'), 'audit') })
    const gate = new UniversePolicyGate({ audit })
    const unknown = gate.evaluate(req('plugin_install', { package: 'evil-plugin-from-stranger' }))
    expect(unknown.kind).toBe('deny')
    expect(unknown.code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')

    const preapproved = gate.evaluate(req('plugin_install', { package: '@twinsearth/fang-dsh-plugin@3.13.5' }))
    expect(preapproved.code).not.toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
    expect(preapproved.kind).not.toBe('deny')
  })

  it('external reviewer can only raise risk (never lower), and timeout fails closed to G2 confirm', async () => {
    const mk = (reviewer?: NonNullable<ConstructorParameters<typeof UniversePolicyGate>[0]['reviewer']>) =>
      new UniversePolicyGate({
        audit: new AuditLedger({ directory: join(makeDir('pol-rev-'), 'audit') }),
        reviewerTimeoutMs: 30,
        ...(reviewer !== undefined ? { reviewer } : {}),
      })

    // Reviewer trying to downgrade G2 deletion to G0 cannot lower deterministic risk.
    const lower = await mk(() => ({ riskLevel: 'G0' as const, reason: 'looks fine' })).evaluateWithReviewer(req('bash', { command: 'rm -rf dir' }))
    expect(lower.kind).toBe('confirm')
    expect(lower.riskLevel).toBe('G2')

    // Reviewer escalating G1 write to G3 -> deny.
    const escalate = await mk(() => ({ riskLevel: 'G3' as const, reason: 'danger' })).evaluateWithReviewer(
      req('write', { path: 'src/a.ts' }, { cwd: process.cwd() }),
    )
    expect(escalate.kind).toBe('deny')

    // Reviewer never resolves -> deterministic G1 write fails closed to G2 confirm.
    const hanging = await mk(() => new Promise<never>(() => {})).evaluateWithReviewer(
      req('write', { path: 'src/b.ts' }, { cwd: process.cwd() }),
    )
    expect(hanging.kind).toBe('confirm')
    expect(hanging.riskLevel).toBe('G2')
    expect(hanging.ruleId).toBe('reviewer.fail-closed-g2')
    expect(hanging.code).toBe('AGENTOS_POLICY_CONFIRMATION_REQUIRED')
  })

  it('Decision 7: CapabilityCatalog auto-invokes only installed/pre-approved plugins and never auto-installs unknown plugins', () => {
    const caps = new CapabilityCatalog()
    caps.register({ id: '@scope/installed-pkg', kind: 'plugin', origin: 'installed', enabled: true, description: 'installed' })
    caps.register({ id: '@scope/pre-pkg', kind: 'plugin', origin: 'preapproved', enabled: true, description: 'preapproved' })
    caps.register({ id: '@scope/disabled-pkg', kind: 'plugin', origin: 'installed', enabled: false, description: 'disabled' })

    expect(caps.canAutoInvoke('@scope/installed-pkg').allowed).toBe(true)
    expect(caps.canAutoInvoke('@scope/pre-pkg').allowed).toBe(true)
    expect(caps.canAutoInvoke('@scope/disabled-pkg').allowed).toBe(false)
    expect(caps.canAutoInvoke('unknown-origin-pkg').allowed).toBe(false)
    expect(caps.canAutoInvoke('unknown-origin-pkg').code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')

    // Hard auto-install guard refuses package installation outright (only auto-invoke of installed/pre-approved is allowed).
    for (const pkg of ['@scope/installed-pkg', '@scope/pre-pkg', 'unknown-origin-pkg']) {
      expect(() => caps.assertNeverAutoInstall(pkg)).toThrow(AgentOsError)
      try {
        caps.assertNeverAutoInstall(pkg)
      } catch (error) {
        expect(error).toBeInstanceOf(AgentOsError)
        expect((error as AgentOsError).code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
      }
    }

    // Passing the catalog into gate allows enabled installed plugin install, still denies unknown.
    const gate = new UniversePolicyGate({
      audit: new AuditLedger({ directory: join(makeDir('pol-cap-'), 'audit') }),
      capabilities: caps,
    })
    expect(gate.evaluate(req('plugin_install', { package: '@scope/installed-pkg' })).code).not.toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
    expect(gate.evaluate(req('plugin_install', { package: 'unknown-origin-pkg' })).code).toBe('AGENTOS_PLUGIN_UNKNOWN_SOURCE')
  })

  it('normalizeAction digest binds params, cwd realpath, invocationId and policyVersion', () => {
    const cwd = makeDir('norm-cwd-')
    const base = req('bash', { command: 'ls' }, { cwd })
    const n1 = normalizeAction(base, 'v1')
    const n2 = normalizeAction(base, 'v1')
    expect(n1.digest).toBe(n2.digest)
    expect(normalizeAction(base, 'v2').digest).not.toBe(n1.digest)
    expect(normalizeAction({ ...base, invocationId: 'inv-other' }, 'v1').digest).not.toBe(n1.digest)
    expect(normalizeAction({ ...base, params: { command: 'ls -a' } }, 'v1').digest).not.toBe(n1.digest)
  })
})
