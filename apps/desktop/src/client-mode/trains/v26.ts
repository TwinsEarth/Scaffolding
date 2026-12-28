/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6 train hub — 休眠与 Weng/Fang 协同.
//
// v2.6.0–v2.6.6 / v2.6.8 / v2.6.9 are wired directly in dsh-mode.ts (worker IPC,
// dispatch queue, pause readback, resume sequence, hibernate session, launcher
// contract, darwin capabilities, hibernate faults/closure). v2.6.7
// (service-control) never had an entry point.
//
// This hub only READS service state. It plans a pause and checks the plan against
// the real SCM readback, but never stops or pauses a service: an agent that can
// silently pause the machine's own services during a mode switch is a security
// bug, not a feature. When nothing is declared, the payload says so instead of
// pretending "0 paused" means success.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

import { createServiceController, SYSTEM_SERVICE_BLOCKLIST } from '../service-control.ts'
import type { TrainContext, TrainHub, TrainStatus } from './types.ts'

export const V26_VERSIONS = [
  'v2.6.0', 'v2.6.1', 'v2.6.2', 'v2.6.3', 'v2.6.4',
  'v2.6.5', 'v2.6.6', 'v2.6.7', 'v2.6.8', 'v2.6.9',
] as const

const DECLARATION_FILE = 'client-mode-services.json'

function readDeclared(dataDir: string): { declared: unknown[]; source: string } {
  const file = path.join(dataDir, DECLARATION_FILE)
  try {
    if (!fs.existsSync(file)) return { declared: [], source: 'absent' }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    let list: unknown[] = []
    if (Array.isArray(parsed)) list = parsed
    else if (Array.isArray(parsed?.services)) list = parsed.services
    return { declared: list, source: DECLARATION_FILE }
  } catch {
    return { declared: [], source: 'unreadable' }
  }
}

/** Read-only SCM state readback. Never pauses or starts anything. */
function queryService(name: string, timeoutMs = 2500): Promise<string> {
  return new Promise((resolve) => {
    execFile('sc.exe', ['query', name], { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) { resolve('unavailable'); return }
      const text = String(stdout)
      if (/PAUSED/i.test(text)) resolve('paused')
      else if (/RUNNING/i.test(text)) resolve('running')
      else if (/STOPPED/i.test(text)) resolve('stopped')
      else resolve('unknown')
    })
  })
}

export function createV26Hub(): TrainHub {
  let snapshot = null

  async function probe(ctx: TrainContext) {
    const { declared, source } = readDeclared(ctx.dataDir)
    const controller = createServiceController(declared)
    const windowPlatform = ctx.platform === 'win32'
    const rows = []
    for (const entry of controller.list()) {
      const readback = windowPlatform ? await queryService(entry.name) : 'platform-unavailable'
      const plan = controller.planPause(entry.name)
      // applyPause is called with the REAL readback: it must reject the pause
      // unless the service is already paused. This proves the guard without
      // changing any service state.
      const guard = plan.ok ? controller.applyPause(entry.name, readback) : plan
      rows.push({
        service: entry.name,
        own: entry.own,
        supportsPause: entry.supportsPause,
        readback,
        pausePlanned: plan.ok === true,
        pauseCode: plan.ok === true ? null : (plan.code ?? null),
        resumePlanned: controller.planResume(entry.name).ok === true,
        guardAccepted: guard.ok === true,
        guardCode: guard.ok === true ? null : (guard.code ?? null),
      })
    }
    // The blocklist must refuse system services even when they are declared.
    const refused = SYSTEM_SERVICE_BLOCKLIST
      .map(name => ({ name, plan: controller.planPause(name) }))
      .filter(item => item.plan.ok !== true)
      .map(item => ({ name: item.name, code: item.plan.code ?? null }))
    let probeState = 'probed'
    if (!windowPlatform) probeState = 'platform-unavailable'
    else if (rows.length === 0) probeState = 'nothing-declared'
    return {
      declaredSource: source,
      declaredCount: Array.isArray(declared) ? declared.length : 0,
      platform: ctx.platform,
      probeState,
      rows,
      blocklisted: refused,
      blocklistSize: SYSTEM_SERVICE_BLOCKLIST.length,
      // Derived, never asserted: true only if a service was actually accepted as
      // paused by the guard (which requires a real "paused" readback).
      pausedAnything: rows.some(row => row.guardAccepted === true && row.readback === 'paused'),
      at: ctx.now,
    }
  }

  return {
    train: 'v2.6',
    versions: V26_VERSIONS,
    async onInitialize(ctx) {
      snapshot = await probe(ctx)
    },
    status(ctx: TrainContext): TrainStatus {
      if (!snapshot) {
        return { ok: false, code: 'service-probe-not-run', versions: V26_VERSIONS, expression: 'read-only' }
      }
      // Honest success rule: the guard chain worked, the blocklist refused every
      // system service, nothing was paused — AND at least one real service was
      // actually probed. "Nothing declared" exercises no readback, so it must not
      // be reported as a passing capability.
      const guardBroken = snapshot.rows.some(row => row.readback !== 'paused' && row.guardAccepted === true)
      const blocklistBroken = snapshot.blocklisted.length !== snapshot.blocklistSize
      const probed = snapshot.probeState === 'probed'
      return {
        ok: guardBroken === false && blocklistBroken === false && probed,
        versions: V26_VERSIONS,
        serviceControl: { ...snapshot, expression: 'read-only', journalEntriesSeen: ctx.journalEntries },
        guardBroken,
        blocklistBroken,
        probed,
      }
    },
    onModeChange(_mode, ctx) {
      void probe(ctx).then((next) => { snapshot = next }).catch(() => { /* keep the previous probe */ })
    },
  }
}
