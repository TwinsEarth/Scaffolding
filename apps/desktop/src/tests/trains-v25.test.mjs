// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5 train hub wiring tests: heap-contract (v2.5.2), fork-budget (v2.5.3),
// workspace-trim (v2.5.8), memory-matrix (v2.5.9).
//
// Run (cwd = worktrees/Weng):
//   node --test --experimental-strip-types ci/tests/trains-v25.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import v8 from 'node:v8'
import path from 'node:path'

import { createV25Hub } from '../client-mode/trains/v25.ts'
import { scanReportCopy } from '../client-mode/memory-matrix.ts'

const GIB = 1024 ** 3
const roundGB = (bytes) => Math.round((bytes / GIB) * 100) / 100

function makeCtx(dataDir, overrides = {}) {
  return {
    dataDir,
    platform: 'win32',
    role: 'client-mode',
    mode: 'standard',
    phase: 'idle',
    helperPath: '',
    osBuild: 0,
    journalEntries: 0,
    suspended: 0,
    now: Date.now(),
    modeConfigPath: '',
    ...overrides,
  }
}

function writeJson(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value))
}

test('hub exposes the v2.5 versions and returns a live payload for a clean data dir', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-'))
  const status = createV25Hub().status(makeCtx(dataDir))
  assert.equal(status.train, 'v2.5')
  assert.equal(status.ok, true)
  for (const version of ['v2.5.2', 'v2.5.3', 'v2.5.8', 'v2.5.9']) {
    assert.ok(status.versions.includes(version), `versions missing ${version}`)
  }
})

// ── v2.5.2 heap-contract ──────────────────────────────────────────────────

test('v2.5.2 heap contract reads the real v8 heap limit and os physical memory', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-heap-'))
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.heapContract
  assert.equal(section.version, 'v2.5.2')
  assert.equal(section.runtimeLimitGB, roundGB(v8.getHeapStatistics().heap_size_limit))
  assert.equal(section.physicalGB, roundGB(os.totalmem()))
  assert.equal(typeof section.runtimeFitsPhysical, 'boolean')
  assert.ok(section.decision)
  assert.ok(typeof section.description === 'string' && section.description.length > 0)
})

test('v2.5.2 heap contract rejects a non-numeric persisted request (fail closed)', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-heap-bad-'))
  writeJson(dataDir, 'heap-request.json', { requestedGB: 'not-a-number' })
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.heapContract
  assert.equal(section.ok, false)
  assert.equal(section.decision.code, 'invalid-request')
  assert.equal(section.decision.effective, null)
})

test('v2.5.2 heap contract verdict changes when the persisted request changes', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-heap-delta-'))
  const hub = createV25Hub()

  const baseline = hub.status(makeCtx(dataDir)).heapContract
  assert.equal(baseline.requestedSource, 'runtime-heap-limit')

  writeJson(dataDir, 'heap-request.json', { requestedGB: 0.5 })
  const low = hub.status(makeCtx(dataDir)).heapContract
  assert.equal(low.requestedSource, 'heap-request.json')
  assert.equal(low.decision.code, 'below-min')
  assert.equal(low.ok, false)

  writeJson(dataDir, 'heap-request.json', { requestedGB: 8 })
  const accepted = hub.status(makeCtx(dataDir)).heapContract
  assert.equal(accepted.decision.code, 'accepted')
  assert.equal(accepted.ok, true)
  assert.notEqual(baseline.decision.code, low.decision.code)
})

// ── v2.5.3 fork-budget ────────────────────────────────────────────────────

test('v2.5.3 fork budget derives the ask from real cores, RAM and active resources', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-fork-'))
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.forkBudget
  assert.equal(section.version, 'v2.5.3')
  assert.equal(section.cores, os.cpus().length)
  assert.equal(section.physicalGB, roundGB(os.totalmem()))
  assert.ok(Number.isFinite(section.freeGB) && section.freeGB >= 0)
  assert.equal(section.activeResources, process.getActiveResourcesInfo().length)
  assert.ok(section.derivedAskGB >= 1)
  assert.ok(section.decision)
})

test('v2.5.3 fork budget rejects a non-numeric persisted request (fail closed)', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-fork-bad-'))
  writeJson(dataDir, 'fork-request.json', { requestedGB: 'abc' })
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.forkBudget
  assert.equal(section.ok, false)
  assert.equal(section.decision.code, 'invalid-request')
})

test('v2.5.3 fork budget decision follows the persisted override input', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-fork-delta-'))
  const hub = createV25Hub()

  const baseline = hub.status(makeCtx(dataDir)).forkBudget
  assert.equal(baseline.requestedSource, 'derived-from-runtime')

  writeJson(dataDir, 'fork-request.json', { requestedGB: 0.1 })
  const low = hub.status(makeCtx(dataDir)).forkBudget
  assert.equal(low.requestedSource, 'fork-request.json')
  assert.equal(low.decision.code, 'below-min')
  assert.equal(low.decision.requested, 0.1)

  writeJson(dataDir, 'fork-request.json', { requestedGB: 1 })
  const one = hub.status(makeCtx(dataDir)).forkBudget
  assert.equal(one.decision.requested, 1)
  assert.notEqual(baseline.decision.requested, low.decision.requested)
})

// ── v2.5.8 workspace-trim ─────────────────────────────────────────────────

test('v2.5.8 trim scan reports an empty data dir and plans no action', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-trim-'))
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.workspaceTrim
  assert.equal(section.version, 'v2.5.8')
  assert.equal(section.scanned.fileCount, 0)
  assert.equal(section.scanned.totalBytes, 0)
  assert.equal(section.plan.code, 'disabled-by-default')
  assert.equal(section.deleted, false)
  assert.ok(section.evidencePath)
  const evidence = JSON.parse(fs.readFileSync(section.evidencePath, 'utf8'))
  assert.equal(evidence.deleted, false)
  assert.equal(evidence.scanned.fileCount, 0)
})

test('v2.5.8 trim scan fails closed when the data dir is unusable', () => {
  const status = createV25Hub().status(makeCtx(null))
  const section = status.workspaceTrim
  assert.equal(section.ok, false)
  assert.ok(section.code)
  assert.ok(section.error)
})

test('v2.5.8 trim candidate list reflects real files added to the data dir', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-trim-delta-'))
  const hub = createV25Hub()

  const empty = hub.status(makeCtx(dataDir)).workspaceTrim
  assert.equal(empty.scanned.fileCount, 0)

  fs.writeFileSync(path.join(dataDir, 'small.log'), Buffer.alloc(128, 7))
  fs.writeFileSync(path.join(dataDir, 'large.log'), Buffer.alloc(1024, 9))

  const filled = hub.status(makeCtx(dataDir)).workspaceTrim
  assert.equal(filled.scanned.fileCount, 2)
  assert.equal(filled.scanned.totalBytes, 128 + 1024)
  assert.equal(filled.candidates[0].rel, 'large.log')
  assert.equal(filled.candidates[0].sizeBytes, 1024)
  assert.notEqual(empty.scanned.fileCount, filled.scanned.fileCount)
})

// ── v2.5.9 memory-matrix ─────────────────────────────────────────────────

test('v2.5.9 matrix keeps a real hardware row alongside simulated vectors', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-matrix-'))
  const status = createV25Hub().status(makeCtx(dataDir))
  const section = status.memoryMatrix
  assert.equal(section.version, 'v2.5.9')
  assert.equal(section.hasRealEvidence, true)
  assert.equal(section.simulatedCount, 4)
  assert.equal(section.real[0].physicalGB, roundGB(os.totalmem()))
  assert.ok(Number.isFinite(section.real[0].freeGB) && section.real[0].freeGB >= 0)
  assert.equal(section.real[0].heapLimitGB, roundGB(v8.getHeapStatistics().heap_size_limit))
  assert.ok(['ok', 'warn', 'reject'].includes(section.realVerdict.level))
  assert.ok(section.evidencePath)
  const evidence = JSON.parse(fs.readFileSync(section.evidencePath, 'utf8'))
  assert.equal(evidence.report.real[0].physicalGB, section.real[0].physicalGB)
})

test('v2.5.9 matrix copy scan rejects wording that claims freed physical memory', () => {
  const dirty = { note: '宣称释放物理内存', rows: [] }
  assert.equal(scanReportCopy(dirty).ok, false)
  const clean = { note: '工作集减少不等于可用物理内存增加', rows: [] }
  assert.equal(scanReportCopy(clean).ok, true)
})

test('v2.5.9 matrix real row follows ctx journal/suspended signals', () => {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMP || os.tmpdir(), 'weng-v25-matrix-delta-'))
  const hub = createV25Hub()

  const first = hub.status(makeCtx(dataDir)).memoryMatrix
  assert.equal(first.real[0].journalEntries, 0)
  assert.equal(first.real[0].suspended, 0)

  const second = hub.status(makeCtx(dataDir, { journalEntries: 5, suspended: 2 })).memoryMatrix
  assert.equal(second.real[0].journalEntries, 5)
  assert.equal(second.real[0].suspended, 2)
  assert.notEqual(first.real[0].journalEntries, second.real[0].journalEntries)
})
