/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, typescript/no-unnecessary-condition, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4 external supervisor lifecycle: owns the detached watchdog daemon, the
// single-owner record and the crash-recovery report. The in-process heartbeat
// (watchdog.ts) keeps detecting stalled operations; this module is the process
// that survives the main process and restores the journal after a crash.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WATCHDOG_DAEMON_FILE = 'watchdog-daemon.mjs'
export const WATCHDOG_OWNER_FILE = 'watchdog-owner.json'
export const WATCHDOG_REPORT_FILE = 'watchdog-recovery.json'
export const WATCHDOG_HEARTBEAT_MS = 3_000
export const WATCHDOG_OWNER_STALE_MS = 20_000

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function atomicJsonWrite(file, value) {
  // The owner record is advisory: a plain write is enough, and it keeps this
  // module usable from tests without a scratch directory.
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function pidAlive(pid) {
  if (!Number.isFinite(Number(pid)) || Number(pid) <= 0) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * @param {{dataDir: string, daemonPath: string, helperPath: string,
 *   execPath?: string, now?: () => number, spawnImpl?: typeof spawn,
 *   platform?: string, heartbeatMs?: number}} options
 */
export function createWatchdogSupervisor(options = {}) {
  const dataDir = String(options.dataDir ?? '')
  const daemonPath = String(options.daemonPath ?? '')
  const helperPath = String(options.helperPath ?? '')
  const execPath = String(options.execPath ?? process.execPath)
  const now = options.now ?? Date.now
  const spawnImpl = options.spawnImpl ?? spawn
  const platform = options.platform ?? process.platform
  const heartbeatMs = Math.max(1000, Number(options.heartbeatMs ?? WATCHDOG_HEARTBEAT_MS))
  const ownerPath = join(dataDir, WATCHDOG_OWNER_FILE)
  const reportPath = join(dataDir, WATCHDOG_REPORT_FILE)

  let owner = null
  let daemonPid = null
  let startedAt = null
  let heartbeatTimer = null
  let state = 'stopped'
  let lastError = null
  let recoveredReport = null

  function writeOwner() {
    if (owner === null) return
    try {
      atomicJsonWrite(ownerPath, {
        owner,
        pid: process.pid,
        daemonPid,
        startedAt,
        heartbeatAt: new Date(now()).toISOString(),
        platform,
        helper: helperPath,
      })
    } catch (error) {
      lastError = `owner-write-failed:${error?.code ?? error}`
    }
  }

  function start() {
    if (state === 'running') return { ok: true, already: true, owner, daemonPid }
    if (daemonPath === '' || !existsSync(daemonPath)) {
      state = 'unavailable'
      lastError = 'daemon-missing'
      return { ok: false, code: 'daemon-missing', path: daemonPath }
    }
    const existing = readJson(ownerPath)
    const existingAge = existing ? now() - Date.parse(String(existing.heartbeatAt ?? existing.startedAt ?? '')) : Number.POSITIVE_INFINITY
    if (existing && pidAlive(existing.pid) && Number.isFinite(existingAge) && existingAge < WATCHDOG_OWNER_STALE_MS && existing.pid !== process.pid) {
      // Another live main already owns the daemon: reuse its record instead of
      // starting a second supervisor for the same profile.
      owner = String(existing.owner ?? '')
      daemonPid = Number(existing.daemonPid ?? 0) || null
      startedAt = String(existing.startedAt ?? '')
      state = 'running'
      return { ok: true, reused: true, owner, daemonPid, pid: Number(existing.pid) }
    }
    owner = randomUUID()
    startedAt = new Date(now()).toISOString()
    writeOwner()
    let child
    try {
      child = spawnImpl(execPath, [daemonPath,
        '--data-dir', dataDir,
        '--parent-pid', String(process.pid),
        '--helper', helperPath,
        '--owner', owner,
      ], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
    } catch (error) {
      state = 'unavailable'
      lastError = `daemon-spawn-failed:${error?.code ?? error}`
      return { ok: false, code: 'daemon-spawn-failed', detail: lastError }
    }
    daemonPid = child?.pid ?? null
    child?.unref?.()
    state = 'running'
    writeOwner()
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(writeOwner, heartbeatMs)
      heartbeatTimer.unref?.()
    }
    return { ok: true, owner, daemonPid }
  }

  function stop() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (daemonPid && pidAlive(daemonPid)) {
      try { process.kill(daemonPid) } catch (_processAlreadyGone) { /* already gone */ }
    }
    try { if (existsSync(ownerPath)) unlinkSync(ownerPath) } catch (_ownerUnlinkFailed) { /* ignore */ }
    daemonPid = null
    state = 'stopped'
    return { ok: true }
  }

  function readRecovery() {
    const report = readJson(reportPath)
    if (!report) return null
    // The daemon writes this report only after the previous main process died,
    // so it is by definition older than this process. Comparing it with
    // startedAt (the original guard) discarded exactly the report it exists to
    // deliver; validate its shape instead and consume it once.
    if (!Number.isFinite(Date.parse(String(report.at ?? '')))) return null
    if (report.reason !== 'parent-gone') return null
    return report
  }

  return {
    start,
    stop,
    get owner() { return owner },
    get daemonPid() { return daemonPid },
    get state() { return state },
    get lastError() { return lastError },
    status() {
      const age = (() => {
        const record = readJson(ownerPath)
        if (!record?.heartbeatAt) return null
        const at = Date.parse(String(record.heartbeatAt))
        return Number.isFinite(at) ? now() - at : null
      })()
      return {
        supervisor: state,
        owner,
        daemonPid,
        daemonAlive: pidAlive(daemonPid),
        heartbeatAgeMs: age,
        recoveryOnMainCrash: state === 'running' && pidAlive(daemonPid),
        lastError,
      }
    },
    /** Read the crash-recovery report once; the caller records it in its own state. */
    takeRecovery() {
      const report = recoveredReport ?? readRecovery()
      recoveredReport = report
      return report
    },
    clearRecovery() {
      recoveredReport = null
      try { if (existsSync(reportPath)) unlinkSync(reportPath) } catch (_reportUnlinkFailed) { /* ignore */ }
      return { ok: true }
    },
  }
}
