/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3 train hub — Broker 协议/鉴权/生命周期硬化 + 应用节流降级.
// OWNER: train-v23 work package. v2.3.0–.2 / .6 / .8 / .9 已由 dsh-mode.ts 直接
// 接线（真实进程枚举/策略/挂起/恢复），本 hub 只补四个空口模块：
//   v2.3.3 broker-protocol · v2.3.4 broker-auth
//   v2.3.5 broker-lifecycle · v2.3.7 app-throttle
// 不复制已接线逻辑；broker 真实进程当前不存在时如实标注「协议层就绪 / 进程未接入」。

import { randomBytes, createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  parseBrokerFrame,
  checkPipeAcl,
  createConnectionGate,
  PROTOCOL_VERSION,
} from '../broker-protocol.ts'
import { createBrokerAuth } from '../broker-auth.ts'
import { createBrokerLifecycle } from '../broker-lifecycle.ts'
import { planAppThrottle, recordThrottleFailure } from '../app-throttle.ts'
import type { TrainContext, TrainHub, TrainStatus } from './types.ts'

export const V23_VERSIONS = [
  'v2.3.0', 'v2.3.1', 'v2.3.2', 'v2.3.3', 'v2.3.4',
  'v2.3.5', 'v2.3.6', 'v2.3.7', 'v2.3.8', 'v2.3.9',
] as const

const SECRET_FILE = 'broker-secret.json'
const FREEZE_SELECTION_FILE = 'dsh-mode-freeze.json'
const BROKER_ENDPOINT_FILE = 'broker-endpoint.json'

function secretDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 12)
}

/** 真实随机 secret：落盘到 ctx.dataDir，二次读取保持一致；绝不回显明文。 */
function loadOrCreateSecret(dataDir: string): { secret: string; secretPath: string; persisted: boolean } {
  const secretPath = path.join(dataDir, SECRET_FILE)
  try {
    const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8'))
    if (typeof parsed?.secret === 'string' && parsed.secret.length >= 16) {
      return { secret: parsed.secret, secretPath, persisted: true }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const secret = randomBytes(24).toString('hex')
  fs.mkdirSync(dataDir, { recursive: true })
  const temp = `${secretPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, secret })}\n`, 'utf8')
  fs.renameSync(temp, secretPath)
  return { secret, secretPath, persisted: false }
}

// v2.3.3 broker-protocol: 用 ctx 的 mode/role/journalEntries/suspended 真实构造帧，
// 走真实编解码；同时喂三类非法帧，必须被拒绝。
function driveProtocol(ctx: TrainContext) {
  const pingFrame = JSON.stringify({ op: 'ping' })
  const evaluateFrame = JSON.stringify({
    op: 'evaluate',
    selection: { image: ctx.role, journalEntries: ctx.journalEntries, suspended: ctx.suspended },
    action: ctx.mode,
  })
  const ping = parseBrokerFrame(pingFrame)
  const evaluate = parseBrokerFrame(evaluateFrame)

  const rejected = [
    parseBrokerFrame('{nope'),
    parseBrokerFrame(JSON.stringify({ op: 'ping', pid: 42 })),
    parseBrokerFrame(JSON.stringify({ op: 'drop' })),
  ].map(result => ({ code: result.code, fields: result.fields ?? null }))

  const gate = createConnectionGate()
  const closedBeforeOpen = gate.begin('tx-before-open')
  gate.open()
  const doubleOpen = gate.open()
  const txId = `tx-${ctx.now}`
  gate.begin(txId)
  const mismatch = gate.end('tx-wrong')
  const committed = gate.end(txId)
  const afterClose = gate.end(txId)

  return {
    version: PROTOCOL_VERSION,
    ping: { ok: ping.ok === true, bytes: ping.bytes ?? 0 },
    evaluate: {
      ok: evaluate.ok === true,
      bytes: evaluate.bytes ?? 0,
      action: evaluate.message?.action ?? null,
      selection: evaluate.message?.selection ?? null,
    },
    rejectedFrames: rejected,
    gate: {
      isOpen: gate.isOpen,
      activeTransaction: gate.activeTransaction,
      closedBeforeOpen: closedBeforeOpen.code,
      doubleOpen: doubleOpen.code,
      mismatch: mismatch.code,
      committed: committed.ok === true,
      afterClose: afterClose.code,
    },
    acl: checkPipeAcl({}),
  }
}

// v2.3.4 broker-auth: dataDir 下真实生成/读取随机 secret 作为 token，
// 做一次签发、一次篡改拒绝、一次重放拒绝；错误不回显 token。
function driveAuth(ctx: TrainContext) {
  const loaded = loadOrCreateSecret(ctx.dataDir)
  const auth = createBrokerAuth({ token: loaded.secret, now: () => ctx.now })
  const accepted = auth.authorize({
    token: loaded.secret,
    nonce: randomBytes(16).toString('hex'),
    caller: ctx.role,
  })
  const tampered = auth.authorize({
    token: `${loaded.secret}0`,
    nonce: randomBytes(16).toString('hex'),
    caller: ctx.role,
  })
  const replayed = auth.authorize({
    token: loaded.secret,
    nonce: accepted.nonce,
    caller: ctx.role,
  })
  return {
    ok: accepted.ok === true,
    secretPath: loaded.secretPath,
    secretDigest: secretDigest(loaded.secret),
    accepted: { ok: accepted.ok === true, nonce: accepted.nonce, caller: accepted.caller },
    rejected: [{ code: tampered.code }, { code: replayed.code }],
    stats: auth.stats(),
    tokenEchoed: JSON.stringify(tampered).includes(loaded.secret),
  }
}

// v2.3.5 broker-lifecycle: 用 ctx.suspended / journalEntries / phase 真实播种状态，
// 走真实迁移；非法迁移（重复结束事务、冻结扣减为负）必须被钳制而非抛错。
function driveLifecycle(ctx: TrainContext) {
  const broker = createBrokerLifecycle({ idleExitMs: 60_000, now: () => ctx.now })
  broker.addFreeze(Number(ctx.suspended))
  broker.setPendingJournal(ctx.journalEntries > 0)
  broker.setDegraded(ctx.phase === 'degraded')
  broker.beginTransaction()
  broker.endTransaction()
  // 先基于播种状态取真实退出判定，再做非法迁移探针，避免探针污染判定。
  const canExit = broker.canExitIdle()
  const seededSnapshot = broker.snapshot()
  const overEnd = broker.endTransaction()
  const overFreeze = broker.removeFreeze(999)
  const uac = broker.onUacCancelled()
  return {
    snapshot: seededSnapshot,
    canExit,
    seededFrom: { suspended: ctx.suspended, journalEntries: ctx.journalEntries, phase: ctx.phase },
    illegalTransitions: { overEndTransaction: overEnd, overRemoveFreeze: overFreeze },
    uacCancelled: { ok: uac.ok === true, changed: Boolean(uac.changed) },
  }
}

function loadPersistedSelections(dataDir: string): unknown[] {
  const file = path.join(dataDir, FREEZE_SELECTION_FILE)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(parsed?.selections) ? parsed.selections : []
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

// v2.3.7 app-throttle: 读磁盘真实冻结候选清单，结合 ctx.mode/suspended/
// journalEntries 与本进程真实活动资源数做节流计划与降级判定。
function driveThrottle(ctx: TrainContext) {
  const selections = loadPersistedSelections(ctx.dataDir)
  const candidateCount = selections.length
  const selection = selections[0] ?? null
  const plan = planAppThrottle(selection, { target: 'idle', original: 'normal' })
  const failurePolicy = recordThrottleFailure(Number(ctx.suspended))
  return {
    candidateCount,
    activeResources: process.getActiveResourcesInfo().length,
    plan,
    failurePolicy,
    inputs: { mode: ctx.mode, suspended: ctx.suspended, journalEntries: ctx.journalEntries },
    throttlable: plan.ok === true,
  }
}

export function createV23Hub(): TrainHub {
  return {
    train: 'v2.3',
    versions: V23_VERSIONS,
    status(ctx: TrainContext): TrainStatus {
      const slots: Record<string, unknown> = {}
      let ok = true
      const run = (key: string, driver: () => unknown) => {
        try {
          slots[key] = driver()
        } catch (error) {
          ok = false
          slots[key] = {
            ok: false,
            code: String(error?.code ?? error?.message ?? 'hub-error').slice(0, 120),
          }
        }
      }
      run('protocol', () => driveProtocol(ctx))
      run('auth', () => driveAuth(ctx))
      run('lifecycle', () => driveLifecycle(ctx))
      run('throttle', () => driveThrottle(ctx))

      // 真实 broker 进程是否接入：以 dataDir 下是否存在 broker 端点文件为准。
      // 当前运行时没有真实 broker 进程，必须如实标注，不得伪装已连接。
      const endpointFile = path.join(ctx.dataDir, BROKER_ENDPOINT_FILE)
      const processAttached = fs.existsSync(endpointFile)
      return {
        ok,
        train: 'v2.3',
        versions: V23_VERSIONS,
        broker: {
          processAttached,
          linkState: processAttached ? 'connected' : 'protocol-layer-ready',
          endpointFile,
        },
        ...slots,
      }
    },
    onInitialize(ctx: TrainContext): void {
      fs.mkdirSync(ctx.dataDir, { recursive: true })
    },
  }
}
