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

    const base = req('bash', { command: 'ls -la' }, { invocationId: 'inv-confirm-1' })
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
    const expReq = req('bash', { command: 'ls expired' }, { invocationId: 'inv-exp-1' })
    const expFirst = gate.authorizeExecution(expReq)
    if (expFirst.allowed || expFirst.approvalToken === undefined) throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', 'expected expiry token')
    now += 200_000
    const expired = gate.authorizeExecution(expReq, expFirst.approvalToken)
    expect(expired.allowed).toBe(false)
    if (!expired.allowed) expect(expired.code).toBe('AGENTOS_APPROVAL_EXPIRED')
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
