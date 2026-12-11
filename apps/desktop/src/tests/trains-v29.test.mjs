// SPDX-License-Identifier: AGPL-3.0-or-later
// Wiring tests for the v2.9 train hub (trains/v29.ts).
// Run from worktrees/Weng:
//   node --test --experimental-strip-types ci/tests/trains-v29.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createV29Hub, V29_VERSIONS } from '../client-mode/trains/v29.ts'

const FIXED_NOW = Date.UTC(2026, 11, 10, 0, 0, 0)
const FIXED_DAY = new Date(FIXED_NOW).toISOString().slice(0, 10)

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), prefix))
}

function makeCtx(dataDir, overrides = {}) {
  return {
    dataDir,
    platform: 'win32',
    role: 'mother',
    mode: 'standard',
    phase: 'steady',
    helperPath: path.join(dataDir, 'helper.exe'),
    osBuild: 19045,
    journalEntries: 3,
    suspended: 1,
    now: FIXED_NOW,
    modeConfigPath: path.join(dataDir, 'dsh-mode.json'),
    ...overrides,
  }
}

function writeJson(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value))
}

function writeFile(dir, rel, text) {
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
}

function seedGoodBase(dataDir) {
  // Real-ish on-disk inputs shared by several sections.
  writeJson(dataDir, 'version-manifest.json', { versions: ['2.9.0', '2.9.1', '2.9.9'] })
  writeJson(dataDir, 'lts-matrix.json', {
    entries: [{ version: '2.9.9', from: '2026-01-01', until: '2027-12-31', platforms: ['win32', 'darwin'] }],
  })
  writeJson(dataDir, 'dsh-mode.json', { schemaVersion: 1, legacyMode: 'performance' })
  writeFile(dataDir, 'audit.jsonl', `${JSON.stringify({ at: FIXED_DAY, event: 'ok' })}\n`)
}

test('hub shape: ten versions, no stub marker, runtime snapshot comes from ctx', () => {
  const dataDir = makeDir('weng-v29-shape-')
  const hub = createV29Hub()
  assert.equal(hub.train, 'v2.9')
  assert.deepEqual([...hub.versions], [...V29_VERSIONS])
  assert.equal(hub.versions.length, 10)

  const status = hub.status(makeCtx(dataDir, { journalEntries: 5, suspended: 2 }))
  assert.equal(status.ok, false) // empty dir fails closed, not a stub
  assert.equal(JSON.stringify(status).includes('hub-not-implemented'), false)
  assert.equal(status.runtime.journalEntries, 5)
  assert.equal(status.runtime.suspended, 2)
  assert.equal(status.runtime.platform, 'win32')
  assert.equal(status.runtime.nodeVersion, process.version)
  assert.ok(status.runtime.totalmemGB > 0)
})

test('v2.9.0 manifest: accepts ordered list, rejects duplicate/out-of-order, missing file fails closed', () => {
  const dataDir = makeDir('weng-v29-manifest-')
  const hub = createV29Hub()

  // Counter-example: no manifest on disk.
  const missing = hub.status(makeCtx(dataDir))
  assert.equal(missing.manifest.ok, false)
  assert.equal(missing.manifest.code, 'file-missing')

  // Positive: real ordered list read from disk.
  writeJson(dataDir, 'version-manifest.json', { versions: ['2.9.0', '2.9.1', '2.9.9'] })
  const good = hub.status(makeCtx(dataDir))
  assert.equal(good.manifest.ok, true)
  assert.equal(good.manifest.count, 3)
  assert.equal(good.manifest.latest, '2.9.9')

  // Counter-example: duplicate version.
  writeJson(dataDir, 'version-manifest.json', { versions: ['2.9.0', '2.9.0'] })
  assert.equal(hub.status(makeCtx(dataDir)).manifest.code, 'duplicate-version')

  // Counter-example: out of order.
  writeJson(dataDir, 'version-manifest.json', { versions: ['2.9.2', '2.9.1'] })
  assert.equal(hub.status(makeCtx(dataDir)).manifest.code, 'out-of-order')

  // Non-constant: growing the list changes count/latest.
  writeJson(dataDir, 'version-manifest.json', { versions: ['2.9.0', '2.9.1', '2.9.2', '2.9.3'] })
  const grown = hub.status(makeCtx(dataDir))
  assert.equal(grown.manifest.count, 4)
  assert.equal(grown.manifest.latest, '2.9.3')
})

test('v2.9.1 LTS matrix: supports listed platform/date, refuses foreign platform and expiry', () => {
  const dataDir = makeDir('weng-v29-lts-')
  const hub = createV29Hub()
  seedGoodBase(dataDir)

  const good = hub.status(makeCtx(dataDir))
  assert.equal(good.lts.ok, true)
  assert.equal(good.lts.platform, 'win32')
  assert.equal(good.lts.day, FIXED_DAY)

  // Counter-example: foreign platform from ctx.
  const foreign = hub.status(makeCtx(dataDir, { platform: 'linux' }))
  assert.equal(foreign.lts.ok, false)
  assert.equal(foreign.lts.code, 'platform-unsupported')

  // Non-constant: moving now past the support expiry flips the verdict.
  const expired = hub.status(makeCtx(dataDir, { now: Date.UTC(2029, 0, 1) }))
  assert.equal(expired.lts.code, 'support-expired')

  // Counter-example: matrix file missing fails closed.
  const emptyDir = makeDir('weng-v29-lts-empty-')
  assert.equal(createV29Hub().status(makeCtx(emptyDir)).lts.code, 'file-missing')
})

test('v2.9.2 config migration: backup then migrate, rolls back invalid mode, evidence lands under dataDir', () => {
  const dataDir = makeDir('weng-v29-migrate-')
  const hub = createV29Hub()
  writeJson(dataDir, 'dsh-mode.json', { schemaVersion: 1, legacyMode: 'performance' })
  hub.onInitialize(makeCtx(dataDir))

  const good = hub.status(makeCtx(dataDir))
  assert.equal(good.migration.ok, true)
  assert.equal(good.migration.mode, 'performance')
  assert.equal(good.migration.schemaVersion, 2)
  assert.ok(fs.existsSync(path.join(dataDir, 'v29-evidence', 'config-migration.json')))

  // Non-constant: a different legacy mode migrates to a different mode.
  const otherDir = makeDir('weng-v29-migrate-other-')
  writeJson(otherDir, 'dsh-mode.json', { schemaVersion: 1, legacyMode: 'standard' })
  const other = createV29Hub().status(makeCtx(otherDir))
  assert.equal(other.migration.mode, 'standard')
  assert.notEqual(other.migration.mode, good.migration.mode)

  // Counter-example: invalid legacy mode rolls back and keeps schema 1.
  const badDir = makeDir('weng-v29-migrate-bad-')
  writeJson(badDir, 'dsh-mode.json', { schemaVersion: 1, legacyMode: 'turbo' })
  const bad = createV29Hub().status(makeCtx(badDir))
  assert.equal(bad.migration.ok, false)
  assert.equal(bad.migration.code, 'invalid-mode')
  assert.equal(bad.migration.schemaVersion, 1)
  assert.ok(bad.migration.rolledBack)
})

test('v2.9.3 uninstall plan: keeps user data without confirmation; leftovers reflect real paths', () => {
  const dataDir = makeDir('weng-v29-uninstall-')
  const hub = createV29Hub()

  // Counter-example: nothing confirmed → sensitive areas are kept, not removed.
  const planned = hub.status(makeCtx(dataDir))
  for (const area of ['logs', 'userData', 'restorePoint']) {
    assert.equal(planned.uninstall.plan.find((entry) => entry.area === area).action, 'keep')
  }
  assert.equal(planned.uninstall.plan.find((entry) => entry.area === 'program').action, 'remove')

  // Non-constant: explicit confirmation unlocks userData removal.
  writeJson(dataDir, 'uninstall-confirm.json', { confirmed: ['userData', 'logs', 'restorePoint'] })
  const confirmed = hub.status(makeCtx(dataDir))
  assert.equal(confirmed.uninstall.ok, true)
  assert.equal(confirmed.uninstall.plan.find((entry) => entry.area === 'userData').action, 'remove')

  // Leftover scan: dataDir itself is a real existing path; known list decides clean.
  writeJson(dataDir, 'uninstall-known.json', { known: [dataDir] })
  assert.equal(hub.status(makeCtx(dataDir)).uninstall.clean, true)
  writeJson(dataDir, 'uninstall-known.json', { known: [] })
  assert.equal(hub.status(makeCtx(dataDir)).uninstall.clean, false)
})

test('v2.9.4 security checklist: clean audit chain passes; secret in real audit.jsonl fails closed', () => {
  const dataDir = makeDir('weng-v29-security-')
  const hub = createV29Hub()

  // Positive: one well-formed audit record.
  writeFile(dataDir, 'audit.jsonl', `${JSON.stringify({ at: FIXED_DAY, event: 'mode-change' })}\n`)
  const clean = hub.status(makeCtx(dataDir))
  assert.equal(clean.security.ok, true)
  assert.equal(clean.security.secretHits, 0)
  assert.equal(clean.security.auditLines, 1)
  assert.equal(clean.security.chainVerified, true)

  // Counter-example + non-constant: a secret token line flips the verdict and hits.
  writeFile(dataDir, 'audit.jsonl', `{"at":"${FIXED_DAY}",event:"leak"}\nline with ghp_abcdefghijklmnopqrstuvwx here\n`)
  const leaked = hub.status(makeCtx(dataDir))
  assert.equal(leaked.security.ok, false)
  assert.ok(leaked.security.failed.includes('bundle-no-secrets'))
  assert.ok(leaked.security.secretHits > 0)
  assert.notEqual(leaked.security.secretHits, clean.security.secretHits)

  // Counter-example: malformed audit line breaks the chain check.
  writeFile(dataDir, 'audit.jsonl', '{"at":"broken"\n')
  const broken = hub.status(makeCtx(dataDir))
  assert.equal(broken.security.chainVerified, false)
})

test('v2.9.5 release gate: fails closed with no evidence, never publishes, evidence flips pass', () => {
  const dataDir = makeDir('weng-v29-gate-')
  const hub = createV29Hub()

  // Counter-example: empty evidence pack → fail closed, no publish.
  const empty = hub.status(makeCtx(dataDir))
  assert.equal(empty.releaseGate.pass, false)
  assert.equal(empty.releaseGate.publishExecuted, false)
  assert.ok(empty.releaseGate.failed.includes('unit-tests'))

  // Non-constant: supply four disk evidence files + changelog; manifest/secrets
  // wired from the real v2.9.0 / v2.9.4 verdicts above.
  seedGoodBase(dataDir)
  for (const name of ['unit-tests', 'dual-platform-build', 'real-device-check', 'docs-updated']) {
    writeFile(dataDir, `release-evidence/${name}`, 'evidence')
  }
  writeFile(dataDir, 'CHANGELOG.md', '# changelog\n')
  const ready = hub.status(makeCtx(dataDir))
  assert.equal(ready.releaseGate.publishExecuted, false) // gate never publishes
  const passedItems = ready.releaseGate.items.filter((item) => item.status === 'pass').length
  assert.ok(passedItems > empty.releaseGate.items.filter((i) => i.status === 'pass').length)
  assert.equal(ready.releaseGate.pass, true)
})

test('v2.9.6 limitation register: demands mitigation, count grows with real entries', () => {
  const dataDir = makeDir('weng-v29-limits-')
  const hub = createV29Hub()

  // Counter-example: missing mitigation rejected by the module.
  writeJson(dataDir, 'limitations.json', { entries: [{ id: 'L1', impact: 'x' }] })
  assert.equal(hub.status(makeCtx(dataDir)).limitations.code, 'missing-mitigation')

  // Positive: complete entry registers.
  writeJson(dataDir, 'limitations.json', {
    entries: [{ id: 'L1', impact: '无原生源码', mitigation: '协议层降级', owner: 'fang' }],
  })
  const one = hub.status(makeCtx(dataDir))
  assert.equal(one.limitations.ok, true)
  assert.equal(one.limitations.count, 1)
  assert.equal(one.limitations.openCount, 1)

  // Non-constant: adding a second entry changes the count.
  writeJson(dataDir, 'limitations.json', {
    entries: [
      { id: 'L1', impact: '无原生源码', mitigation: '协议层降级', owner: 'fang' },
      { id: 'L2', impact: '单平台限制', mitigation: '双机验证', owner: 'fang' },
    ],
  })
  assert.equal(hub.status(makeCtx(dataDir)).limitations.count, 2)
})

test('v2.9.7 runbook: dry run reports missing steps; evidence files close them one by one', () => {
  const dataDir = makeDir('weng-v29-runbook-')
  const hub = createV29Hub()

  // Counter-example: no evidence files → five steps missing.
  const fresh = hub.status(makeCtx(dataDir))
  assert.equal(fresh.runbook.ok, false)
  assert.equal(fresh.runbook.missing.length, 5)

  // Non-constant: two evidence files complete two steps; three remain.
  writeFile(dataDir, 'runbook/detect.evidence', 'issue + version')
  writeFile(dataDir, 'runbook/contain.evidence', 'rollout state')
  const partial = hub.status(makeCtx(dataDir))
  assert.equal(partial.runbook.missing.length, 3)
  assert.deepEqual(partial.runbook.completed, ['detect', 'contain'])

  // All five evidence files present → dry run passes.
  for (const step of ['rollback', 'verify', 'review']) {
    writeFile(dataDir, `runbook/${step}.evidence`, 'evidence')
  }
  assert.equal(hub.status(makeCtx(dataDir)).runbook.ok, true)
})

test('v2.9.8 version audit: keeps 99-version gaps; implemented/tested files move the counts', () => {
  const dataDir = makeDir('weng-v29-audit-')
  const hub = createV29Hub()

  // Empty: nothing implemented, all gaps visible.
  const empty = hub.status(makeCtx(dataDir))
  assert.equal(empty.audit.expectedCount, 99)
  assert.equal(empty.audit.implementedCount, 0)
  assert.equal(empty.audit.missingCount, 99)
  assert.equal(empty.audit.complete, false)

  // Non-constant: two implemented versions reduce missing, appear untested.
  writeJson(dataDir, 'implemented-versions.json', { versions: ['v2.1.0', 'v2.2.0'] })
  const partial = hub.status(makeCtx(dataDir))
  assert.equal(partial.audit.implementedCount, 2)
  assert.equal(partial.audit.missingCount, 97)
  assert.equal(partial.audit.untestedCount, 2)

  // Tested list closes the untested gap.
  writeJson(dataDir, 'tested-versions.json', { versions: ['v2.1.0', 'v2.2.0'] })
  const tested = hub.status(makeCtx(dataDir))
  assert.equal(tested.audit.untestedCount, 0)
})

test('v2.9.9 production closure: aggregates real verdicts, never claims a release', () => {
  const goodDir = makeDir('weng-v29-closure-good-')
  seedGoodBase(goodDir)
  const good = createV29Hub().status(makeCtx(goodDir))
  assert.equal(good.closure.released, false)
  assert.match(good.closure.releaseNote, /未发布/)
  // Other eight trains remain open gaps; v2.9 row reflects wired sections.
  assert.ok(good.closure.gaps.length >= 1)
  assert.equal(good.closure.v29Row.source, true)

  // Non-constant: a secret in audit.jsonl degrades the v2.9 realRun record.
  writeFile(goodDir, 'audit.jsonl', `{"at":"${FIXED_DAY}",event:"x"}\nsk-abcdefghijklmnopqrstuvwx\n`)
  const degraded = createV29Hub().status(makeCtx(goodDir))
  assert.equal(degraded.closure.v29Row.realRun, false)
  assert.notEqual(degraded.closure.v29Row.realRun, good.closure.v29Row.realRun)
  assert.equal(degraded.closure.released, false)
})

test('lifecycle hooks persist evidence under ctx.dataDir only', () => {
  const dataDir = makeDir('weng-v29-lifecycle-')
  const hub = createV29Hub()
  const ctx = makeCtx(dataDir)
  hub.onInitialize(ctx)
  hub.onModeChange('performance', ctx)
  hub.onDispose(ctx)

  assert.ok(fs.existsSync(path.join(dataDir, 'v29-evidence', 'config-migration.json')))
  assert.ok(fs.existsSync(path.join(dataDir, 'v29-evidence', 'disposed.json')))
  const history = fs.readFileSync(path.join(dataDir, 'v29-mode-history.jsonl'), 'utf8')
  assert.match(history, /"mode":"performance"/)
})
