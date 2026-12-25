// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3 train hub wiring tests.
// 运行（cwd = worktrees/Weng）：
//   node --test --experimental-strip-types ci/tests/trains-v23.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createV23Hub } from '../client-mode/trains/v23.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const WENG_ROOT = path.resolve(here, '../..')

function makeTempDataDir() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}/${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const root = path.join(WENG_ROOT, 'tmp', stamp)
  fs.mkdirSync(root, { recursive: true })
  return fs.mkdtempSync(path.join(root, 'v23-'))
}

function makeCtx(over = {}) {
  const dataDir = path.join(makeTempDataDir(), 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  return {
    dataDir,
    platform: 'win32',
    role: 'mother',
    mode: 'standard',
    phase: 'idle',
    helperPath: '',
    osBuild: 0,
    journalEntries: 0,
    suspended: 0,
    now: 1_700_000_000_000,
    modeConfigPath: '',
    ...over,
  }
}

// v2.3.3 broker-protocol —— 真实构造帧编解码 + 非法帧拒绝 + 单连接/单事务门禁
test('v2.3.3 protocol: real ctx-derived frames parse; malformed/extra/unknown frames fail closed', () => {
  const hub = createV23Hub()
  const status = hub.status(makeCtx())

  assert.equal(status.ok, true)
  assert.equal(status.protocol.ping.ok, true)
  assert.equal(status.protocol.evaluate.ok, true)
  assert.ok(status.protocol.ping.bytes > 0)
  assert.equal(status.protocol.evaluate.action, 'standard')

  const codes = status.protocol.rejectedFrames.map((frame) => frame.code)
  assert.ok(codes.includes('malformed-frame'))
  assert.ok(codes.includes('schema-extra-field'))
  assert.ok(codes.includes('unknown-op'))

  assert.equal(status.protocol.gate.committed, true)
  assert.equal(status.protocol.gate.mismatch, 'transaction-mismatch')
  assert.equal(status.protocol.gate.closedBeforeOpen, 'connection-closed')
  assert.equal(status.protocol.gate.doubleOpen, 'single-connection-only')
  assert.equal(status.protocol.gate.afterClose, 'no-transaction')
  assert.equal(status.protocol.acl.ok, false)
  assert.equal(status.protocol.acl.code, 'acl-unknown-sid')
})

test('v2.3.3 protocol: frame content follows ctx.journalEntries (result is not a constant)', () => {
  const hub = createV23Hub()
  const zero = hub.status(makeCtx({ journalEntries: 0 }))
  const five = hub.status(makeCtx({ journalEntries: 5 }))
  assert.notEqual(zero.protocol.evaluate.selection.journalEntries, five.protocol.evaluate.selection.journalEntries)
  assert.equal(zero.protocol.evaluate.ok, true)
  assert.equal(five.protocol.evaluate.ok, true)
})

// v2.3.4 broker-auth —— dataDir 真实随机 secret 签发/校验，篡改与重放必拒
test('v2.3.4 auth: persisted real secret authorizes; tampered token and replay are refused', () => {
  const hub = createV23Hub()
  const ctx = makeCtx()
  const status = hub.status(ctx)

  assert.equal(status.auth.ok, true)
  assert.equal(status.auth.accepted.ok, true)
  assert.equal(status.auth.accepted.caller, 'mother')
  assert.equal(status.auth.rejected[0].code, 'invalid-token')
  assert.equal(status.auth.rejected[1].code, 'replay-detected')
  assert.equal(status.auth.tokenEchoed, false)
  assert.match(status.auth.secretDigest, /^[0-9a-f]{12}$/)

  const persisted = JSON.parse(fs.readFileSync(status.auth.secretPath, 'utf8'))
  assert.ok(typeof persisted.secret === 'string')
  assert.ok(persisted.secret.length >= 16)

  // 二次 status 复用落盘 secret，不应重新签发失败
  const again = hub.status(ctx)
  assert.equal(again.auth.ok, true)
})

test('v2.3.4 auth: accepted caller follows ctx.role', () => {
  const hub = createV23Hub()
  const mother = hub.status(makeCtx({ role: 'mother' }))
  const worker = hub.status(makeCtx({ role: 'worker' }))
  assert.notEqual(mother.auth.accepted.caller, worker.auth.accepted.caller)
})

// v2.3.5 broker-lifecycle —— 真实状态迁移，非法迁移被钳制，UAC 取消零副作用
test('v2.3.5 lifecycle: suspended/journal seed blocks idle exit; illegal transitions clamp', () => {
  const hub = createV23Hub()
  const blocked = hub.status(makeCtx({ suspended: 2, journalEntries: 3 }))

  assert.equal(blocked.lifecycle.canExit.canExit, false)
  assert.equal(blocked.lifecycle.canExit.reason, 'active-freeze')
  assert.equal(blocked.lifecycle.snapshot.activeFreezes, 2)
  assert.equal(blocked.lifecycle.snapshot.pendingJournal, true)

  assert.equal(blocked.lifecycle.illegalTransitions.overEndTransaction, 0)
  assert.equal(blocked.lifecycle.illegalTransitions.overRemoveFreeze, 0)
  assert.equal(blocked.lifecycle.uacCancelled.changed, false)
})

test('v2.3.5 lifecycle: clearing ctx inputs changes the block reason', () => {
  const hub = createV23Hub()
  const clean = hub.status(makeCtx({ suspended: 0, journalEntries: 0, phase: 'idle' }))
  assert.notEqual(clean.lifecycle.canExit.reason, 'active-freeze')
  assert.equal(clean.lifecycle.canExit.canExit, false)
})

// v2.3.7 app-throttle —— 磁盘真实候选清单 + ctx 输入做计划与降级判定
test('v2.3.7 throttle: missing selection fails closed; persisted selection plans an idle throttle', () => {
  const hub = createV23Hub()
  const empty = hub.status(makeCtx())
  assert.equal(empty.throttle.throttlable, false)
  assert.equal(empty.throttle.plan.code, 'invalid-selection')
  assert.equal(empty.throttle.candidateCount, 0)

  const ctx = makeCtx()
  fs.writeFileSync(
    path.join(ctx.dataDir, 'dsh-mode-freeze.json'),
    JSON.stringify({ version: '2.3.0', selections: [{ image: 'a.exe', pathHash: 'a'.repeat(16) }] }),
  )
  const planned = hub.status(ctx)
  assert.equal(planned.throttle.throttlable, true)
  assert.equal(planned.throttle.plan.ok, true)
  assert.equal(planned.throttle.plan.plan.target, 'idle')
  assert.equal(planned.throttle.candidateCount, 1)
  assert.ok(planned.throttle.activeResources >= 0)
})

test('v2.3.7 throttle: failure-policy action follows ctx.suspended', () => {
  const hub = createV23Hub()
  const fresh = hub.status(makeCtx({ suspended: 0 }))
  const retried = hub.status(makeCtx({ suspended: 1 }))
  assert.equal(fresh.throttle.failurePolicy.action, 'degrade-idle')
  assert.equal(retried.throttle.failurePolicy.action, 'skip')
})

// 事实层：没有真实 broker 进程时必须如实标注，不得伪装已连接
test('hub reports broker process as unattached and surfaces the train payload', () => {
  const hub = createV23Hub()
  const status = hub.status(makeCtx())
  assert.equal(status.broker.processAttached, false)
  assert.equal(status.broker.linkState, 'protocol-layer-ready')
  assert.equal(status.train, 'v2.3')
  assert.deepEqual(status.versions, [
    'v2.3.0', 'v2.3.1', 'v2.3.2', 'v2.3.3', 'v2.3.4',
    'v2.3.5', 'v2.3.6', 'v2.3.7', 'v2.3.8', 'v2.3.9',
  ])
})
