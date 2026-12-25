// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.0–v2.9.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseVersion, compareVersions, verifyVersionManifest, assertNoDowngrade } from '../client-mode/version-manifest.ts'
import { createSupportMatrix } from '../client-mode/lts-matrix.ts'
import { createConfigStore, CONFIG_SCHEMA_VERSION } from '../client-mode/config-migration.ts'
import { planUninstall, scanLeftovers } from '../client-mode/uninstall-plan.ts'
import { scanSecrets, runSecurityChecklist } from '../client-mode/security-checklist.ts'
import { evaluateReleaseGate, RELEASE_GATE_ITEMS } from '../client-mode/release-gate.ts'
import { createLimitationRegister } from '../client-mode/limitation-register.ts'
import { createRunbook } from '../client-mode/lts-runbook.ts'
import { auditVersionCoverage, expectedVersions, TRAIN_MILESTONES } from '../client-mode/version-audit.ts'
import { createProductionClosure, TRAINS } from '../client-mode/production-closure.ts'

test('version manifest rejects duplicates, disorder and downgrade', () => {
  assert.deepEqual(parseVersion('2.9.9'), { major: 2, minor: 9, patch: 9 })
  assert.equal(parseVersion('v2.9.9'), null)
  assert.equal(compareVersions('2.9.9', '2.10.0'), -1)
  assert.equal(verifyVersionManifest({ versions: ['2.1.0', '2.1.0'] }).code, 'duplicate-version')
  assert.equal(verifyVersionManifest({ versions: ['2.2.0', '2.1.0'] }).code, 'out-of-order')
  assert.equal(verifyVersionManifest({ versions: ['2.1.0', '2.1.1'] }).ok, true)
  assert.equal(assertNoDowngrade('2.9.9', '2.9.8').code, 'downgrade-refused')
})

test('LTS matrix refuses expired or foreign platforms', () => {
  const matrix = createSupportMatrix([{ version: '2.9.9', from: '2026-12-01', until: '2027-12-01' }])
  assert.equal(matrix.supports('2.9.9', 'win32', '2027-01-01').ok, true)
  assert.equal(matrix.supports('2.9.9', 'linux', '2027-01-01').code, 'platform-unsupported')
  assert.equal(matrix.supports('2.9.9', 'win32', '2028-01-01').code, 'support-expired')
  assert.equal(matrix.supports('2.9.8', 'win32', '2027-01-01').code, 'version-not-listed')
})

test('config migration is backed up, idempotent and rolls back', () => {
  const store = createConfigStore({ schemaVersion: 1, legacyMode: 'performance' })
  assert.equal(store.migrate().code, 'backup-required')
  store.backupNow()
  assert.equal(store.migrate().ok, true)
  assert.equal(store.read().mode, 'performance')
  assert.equal(store.schemaVersion, CONFIG_SCHEMA_VERSION)
  assert.equal(store.migrate().alreadyCurrent, true)
  const bad = createConfigStore({ schemaVersion: 1, legacyMode: 'turbo' })
  bad.backupNow()
  const failed = bad.migrate()
  assert.equal(failed.code, 'invalid-mode')
  assert.equal(bad.schemaVersion, 1)
})

test('uninstall keeps user data unless explicitly confirmed', () => {
  const plan = planUninstall()
  assert.equal(plan.plan.find((entry) => entry.area === 'userData').action, 'keep')
  assert.equal(plan.plan.find((entry) => entry.area === 'program').action, 'remove')
  assert.equal(planUninstall({ confirmed: ['userData'] }).ok, true)
  assert.equal(scanLeftovers(['a', 'b'], ['a']).clean, false)
})

test('security checklist detects secrets and missing evidence', () => {
  assert.equal(scanSecrets('token = "abcdef"').clean, false)
  assert.equal(scanSecrets('hello').clean, true)
  const result = runSecurityChecklist({ bundleText: 'ghp_abcdefghijklmnopqrstuvwx', bundlePath: 'bundle.zip' })
  assert.equal(result.ok, false)
  assert.equal(result.failed.includes('bundle-no-secrets'), true)
})

test('the release gate never publishes and fails closed', () => {
  assert.equal(evaluateReleaseGate({}).pass, false)
  const evidence = Object.fromEntries(RELEASE_GATE_ITEMS.map((item) => [item, true]))
  const gate = evaluateReleaseGate(evidence)
  assert.equal(gate.pass, true)
  assert.equal(gate.publishExecuted, false)
  assert.match(gate.note, /不执行任何发布动作/)
})

test('limitation register demands mitigations', () => {
  assert.equal(createLimitationRegister([{ id: 'L1', impact: 'x' }]).code, 'missing-mitigation')
  const register = createLimitationRegister([{ id: 'L1', impact: '无原生源码', mitigation: '协议层降级', owner: 'fang' }])
  assert.equal(register.ok, true)
  assert.equal(register.openCount, 1)
  assert.match(register.render(), /L1/)
})

test('runbook dry run needs every step', () => {
  const runbook = createRunbook()
  assert.equal(runbook.dryRun().ok, false)
  for (const step of ['detect', 'contain', 'rollback', 'verify', 'review']) runbook.complete(step)
  assert.equal(runbook.dryRun().ok, true)
  assert.match(runbook.render(), /rollback: 恢复上一个 LTS 版本/)
})

test('the version audit expects 99 real versions and keeps gaps', () => {
  const expected = expectedVersions()
  assert.equal(expected.length, 99)
  assert.equal(expected[0], 'v2.0.1')
  assert.equal(expected[8], 'v2.0.9')
  assert.equal(expected[9], 'v2.1.0')
  assert.equal(expected[98], 'v2.9.9')
  assert.equal(TRAIN_MILESTONES.length, 10)
  const partial = auditVersionCoverage({ implemented: ['v2.1.0'], tested: [] })
  assert.equal(partial.expectedCount, 99)
  assert.equal(partial.missing.length, 98)
  assert.equal(partial.complete, false)
})

test('production closure starts open and never claims a release', () => {
  const closure = createProductionClosure()
  assert.equal(TRAINS.length, 9)
  assert.equal(closure.closure().closed, false)
  assert.equal(closure.closure().released, false)
  for (const train of TRAINS) {
    closure.record(train, 'source')
    closure.record(train, 'tests')
    closure.record(train, 'realRun')
  }
  assert.equal(closure.closure().closed, true)
  assert.match(closure.closure().releaseNote, /未发布/)
})
