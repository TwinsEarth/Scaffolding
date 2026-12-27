// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4 external watchdog daemon. This process is spawned detached by the DSH
// main process and outlives it: when the main process dies while a mode change
// is suspended, the daemon restores every journal entry through the mode helper
// and rewrites the state to a degraded standard mode instead of leaving other
// applications frozen with no owner.
//
// It never suspends anything, never touches Explorer or DSH itself, and exits as
// soon as a newer owner takes the record or the recovery finishes.
//
// Usage: electron --run-as-node watchdog-daemon.mjs --data-dir <dir> --parent-pid <pid> --helper <exe> --owner <id>

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = {}
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index]
  if (!arg.startsWith('--')) continue
  const key = arg.slice(2)
  const value = process.argv[index + 1] && !process.argv[index + 1].startsWith('--') ? process.argv[++index] : 'true'
  args[key] = value
}

const dataDir = args['data-dir']
const parentPid = Number(args['parent-pid'] ?? 0)
const helper = args['helper'] ?? ''
const owner = String(args['owner'] ?? '')
const pollMs = Math.max(500, Number(args['poll-ms'] ?? 2000))
const heartbeatStaleMs = Math.max(pollMs, Number(args['heartbeat-stale-ms'] ?? 20_000))

if (!dataDir || !Number.isFinite(parentPid) || parentPid <= 0) {
  console.error('watchdog-daemon: --data-dir and --parent-pid are required')
  process.exit(2)
}
mkdirSync(dataDir, { recursive: true })

const statePath = join(dataDir, 'dsh-mode.json')
const journalPath = join(dataDir, 'dsh-mode-journal.json')
const ownerPath = join(dataDir, 'watchdog-owner.json')
const reportPath = join(dataDir, 'watchdog-recovery.json')
const auditPath = join(dataDir, 'audit.jsonl')
const logPath = join(dataDir, 'watchdog-daemon.log')

function appendAudit(event, detail = {}) {
  try {
    writeFileSync(auditPath, `${JSON.stringify({ at: new Date().toISOString(), event, detail })}\n`, { flag: 'a' })
  } catch (_auditWriteFailed) { /* auditing must never break recovery */ }
}

function log(line) {
  try {
    writeFileSync(logPath, `${new Date().toISOString()} ${line}\n`, { flag: 'a' })
  } catch (_logWriteFailed) { /* the daemon must survive a missing log */ }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function atomicJsonWrite(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

function parentAlive() {
  try {
    process.kill(parentPid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function heartbeatAgeMs() {
  if (!existsSync(ownerPath)) return Number.POSITIVE_INFINITY
  try {
    const ownerState = readJson(ownerPath)
    const at = Date.parse(String(ownerState?.heartbeatAt ?? ownerState?.startedAt ?? ''))
    return Number.isFinite(at) ? Date.now() - at : Number.POSITIVE_INFINITY
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

// The journal checksum mirrors ci/client-mode/journal-v2.ts; a daemon that
// cannot verify an entry refuses to touch that process instead of guessing.
const IDENTITY_FIELDS = ['pid', 'startTicks', 'image', 'phase', 'action', 'operationId', 'originalPriority', 'suspendedAt', 'reason']
function entryChecksum(entry) {
  const material = IDENTITY_FIELDS.map((field) => String(entry?.[field] ?? '')).join('|')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

function runHelper(command, values = []) {
  return new Promise((resolve) => {
    execFile(helper, [command, ...values.map(String)], { timeout: 8000, windowsHide: true }, (error, stdout) => {
      if (error) {
        let parsed = null
        try { parsed = JSON.parse(String(stdout ?? '').trim()) } catch (_nonJsonFailure) { /* non-JSON failure */ }
        resolve({ ok: false, code: parsed?.error ?? String(error?.code ?? 'helper-failed'), detail: parsed?.detail ?? String(error?.message ?? error) })
        return
      }
      try {
        const parsed = JSON.parse(String(stdout ?? '').trim())
        resolve(parsed?.ok === true ? { ok: true, ...parsed } : { ok: false, code: parsed?.error ?? 'helper-failed' })
      } catch {
        resolve({ ok: false, code: 'helper-invalid-json' })
      }
    })
  })
}

async function recover(reason) {
  const journal = readJson(journalPath)
  const entries = Array.isArray(journal?.entries) ? journal.entries : []
  const results = []
  const kept = []

  for (const entry of entries) {
    if (!Number.isFinite(Number(entry?.pid))) { kept.push(entry); continue }
    if (entry.checksum && entry.checksum !== entryChecksum(entry)) {
      results.push({ pid: entry.pid, action: entry.action, ok: false, code: 'checksum-mismatch' })
      kept.push(entry)
      continue
    }
    const isPriority = entry.action === 'priority'
    const result = isPriority
      ? await runHelper('priority', [entry.pid, entry.startTicks, entry.image, 'normal'])
      : await runHelper('resume', [entry.pid, entry.startTicks, entry.image])
    results.push({ pid: entry.pid, image: entry.image, action: isPriority ? 'priority' : 'suspend', ok: result.ok === true, code: result.ok === true ? null : result.code })
    if (!result.ok && result.code !== 'process-not-found' && result.code !== 'process-identity-mismatch') kept.push(entry)
  }

  if (kept.length === 0) {
    try {
      if (existsSync(journalPath)) {
        atomicJsonWrite(journalPath, { version: 2, updatedAt: new Date().toISOString(), entries: [] })
      }
    } catch (_journalRewriteFailed) { /* keeping the file is safer than deleting it */ }
  } else {
    try { atomicJsonWrite(journalPath, { version: 2, updatedAt: new Date().toISOString(), entries: kept }) } catch (_journalWriteFailed) { /* an unwritable journal leaves the previous file readable on the next recovery */ }
  }

  const previous = readJson(statePath) ?? {}
  const next = {
    version: 1,
    mode: 'standard',
    phase: 'degraded',
    operationId: randomUUID(),
    pendingMode: null,
    lastError: entries.length > 0 ? 'watchdog-recovered-after-crash' : 'watchdog-recovered-empty-journal',
    updatedAt: new Date().toISOString(),
  }
  try { atomicJsonWrite(statePath, next) } catch (_stateWriteFailed) { /* the report below still records the gap */ }

  const report = {
    at: new Date().toISOString(),
    reason,
    parentPid,
    owner,
    previous: { mode: previous.mode ?? null, phase: previous.phase ?? null, operationId: previous.operationId ?? null, lastError: previous.lastError ?? null },
    entries: entries.length,
    results,
    kept: kept.length,
    helper,
    helperAvailable: helper !== '' && existsSync(helper) && (process.platform !== 'darwin' || (() => {
      try { accessSync(helper, constants.X_OK); return true } catch (_helperNotExecutable) { return false }
    })()),
  }
  try { atomicJsonWrite(reportPath, report) } catch (_reportWriteFailed) { /* the recovery result is returned and audited even when the report file cannot be written */ }
  appendAudit('watchdog-recovered', { reason, entries: entries.length, restored: results.filter((row) => row.ok).length, kept: kept.length })
  log(`recovered reason=${reason} entries=${entries.length} kept=${kept.length}`)
  return report
}

log(`started parent=${parentPid} owner=${owner}`)

let lastStallReport = 0
const timer = setInterval(async () => {
  const ownerState = readJson(ownerPath)
  if (owner && ownerState && ownerState.owner && String(ownerState.owner) !== owner) {
    log('owner replaced, exiting')
    clearInterval(timer)
    process.exit(0)
  }
  if (parentAlive()) {
    const age = heartbeatAgeMs()
    if (age > heartbeatStaleMs && Date.now() - lastStallReport > 60_000) {
      lastStallReport = Date.now()
      appendAudit('watchdog-stall', { ageMs: age, parentPid })
      log(`parent stall age=${age}`)
    }
    return
  }
  clearInterval(timer)
  const report = await recover('parent-gone')
  log(`exit after recovery restored=${report.results.filter((row) => row.ok).length}`)
  process.exit(0)
}, pollMs)
