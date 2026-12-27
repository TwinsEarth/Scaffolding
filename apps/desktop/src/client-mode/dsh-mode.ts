/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, no-unused-vars, typescript/no-confusing-void-expression -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare, typescript/no-unnecessary-condition -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/prefer-promise-reject-errors, typescript/require-await -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands, typescript/use-unknown-in-catch-callback-variable -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// Weng v1.3.2: Windows and macOS DSH process-priority and suspension modes.
// Windows suspend stops CPU scheduling; macOS uses SIGSTOP/SIGCONT for the
// same-user DSH workers only. Working-set trimming is best-effort and never
// represented as a guarantee that physical memory or commit reaches zero.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID, createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import os from 'node:os'
import v8 from 'node:v8'
import { evaluateHeapPlan, normalizeHeapGB, describeHeapPlan } from './heap-plan.ts'
import { collectMemory } from './memory-collect.ts'
import { createPressureMonitor } from './pressure-monitor.ts'
import { buildResourcePanel } from './resource-panel.ts'
import { evaluateStartupPreflight } from './startup-preflight.ts'
import { computeMemoryBudget } from './budget-formula.ts'
import { createObservabilityClosure } from './observability-closure.ts'
import { METRIC_DEFINITIONS, validateMetricSample, describeMetricDictionary } from './metric-dictionary.ts'
import { redactLogRecord } from './log-redaction.ts'
import { createTraceRegistry } from './trace-correlation.ts'
import { acceptedEnvelope, parseModeIntent, progressEnvelope, describeModeError } from './mode-contract.ts'
import { packJournal, unpackJournal } from './journal-v2.ts'
import { createSelfOptimizer } from './self-optimizer.ts'
import { describeV22Runtime, createV22Runtime } from './v2-runtime-v22.ts'
import { normalizeSelection, selectionKey } from './app-selection.ts'
import { enumerateCandidates, unselectedExecutions } from './freeze-candidates.ts'
import { createDenyFirstPolicy } from './freeze-policy.ts'
import { recheckTarget, classifyMismatch } from './freeze-identity.ts'
import { selectFreezeStrategy } from './freeze-strategy.ts'
import { evaluateFreezeClosure } from './freeze-closure.ts'
import { planHolderRecovery } from './holder-recovery.ts'
import { classifyStale } from './stale-entry.ts'
import { createWatchdog } from './watchdog.ts'
import { createWatchdogOwnership } from './watchdog-owner.ts'
import { replayJournal as planJournalReplay } from './journal-replay.ts'
import { selectPerformanceCpuSets, verifyCpuSets } from './cpu-set.ts'
import { planManagerLossRecovery } from './recovery-scope.ts'
import { evaluateRecoveryMatrix } from './recovery-matrix.ts'
import { normalizeImagePath } from './instance-identity.ts'
import { createWorkerChannel } from './worker-ipc.ts'
import { createWatchdogSupervisor } from './watchdog-supervisor.ts'
import { createDispatchQueue } from './queue-control.ts'
import { createResumeSequence } from './resume-sequence.ts'
import { createHibernateSession } from './hibernate-session.ts'
import { verifyWorkerPause } from './worker-pause.ts'
import { evaluateHibernateReplay } from './hibernate-faults.ts'
import { createHibernateClosure } from './hibernate-closure.ts'
import { classifyCrash } from './crash-policy.ts'
import { createDegradedWorkbench } from './degraded-workbench.ts'
import { createTrainRuntime } from './trains/registry.ts'
import type { TrainContext } from './trains/types.ts'
import { buildModeMenu, menuAriaLabel, initialMenuFocus } from './mode-menu.ts'

const execFileAsync = promisify(execFile)

export const DSH_MODES = Object.freeze(['standard', 'performance', 'hibernate'])
export const DSH_MODE_LABELS = Object.freeze({ standard: '标准', performance: '性能', hibernate: '休眠' })

export const HARD_PROTECTED_IMAGES = new Set([
  'system', 'registry', 'memory compression', 'secure system', 'idle',
  'wininit.exe', 'services.exe', 'lsass.exe', 'lsaiso.exe', 'lsm.exe', 'smss.exe',
  'csrss.exe', 'winlogon.exe', 'dwm.exe', 'explorer.exe', 'sihost.exe',
  'runtimebroker.exe', 'svchost.exe', 'msmpeng.exe', 'securityhealthservice.exe',
  'securityhealthsystray.exe', 'spoolsv.exe', 'audiodg.exe', 'ctfmon.exe',
  'textinputhost.exe', 'weng.exe', 'weng launcher.exe', '脚手架+.exe', '脚手架+ launcher.exe',
  'fang+.exe', 'fang+ launcher.exe', 'fangplus.exe', 'deepseek harness.exe',
  'weng-mode-helper.exe', 'conhost.exe', 'fontdrvhost.exe', 'dllhost.exe',
].map(name => name.toLowerCase()))

// macOS suspend defense-in-depth. The UI already excludes the main window and
// only selects Fang worker processes, but a malformed row must never take down
// the session, Finder, WindowServer or the launcher itself.
export const HARD_PROTECTED_IMAGES_DARWIN = new Set([
  'launchd', 'kernel_task', 'windowserver', 'finder', 'dock', 'systemuiserver',
  'controlcenter', 'notificationcenter', 'loginwindow', 'sshd', 'securityd',
  'opendirectoryd', 'configd', 'coreaudiod', 'mds', 'mdworker', 'mds_stores',
  'weng-mode-helper', '性能模式—启动器', '脚手架+', 'deepseek harness',
].map(name => name.toLowerCase()))

// Conservative default. These are optional user/search/gaming experiences, not
// kernel, session, storage, audio, input or security services. System-directory
// processes outside this exact list are never selected by performance mode.
export const DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST = Object.freeze([
  'searchindexer.exe', 'onedrive.exe', 'gamebar.exe', 'gamebar.ft.server.exe',
  'phoneexperiencehost.exe',
])

// Default session exemptions: browser/IDE/voice apps own file locks, audio
// devices or DRM sessions that do not survive a freeze well. They are skipped
// by default but an explicit `include` entry can still opt one in, so the
// product can freeze games and other heavy apps without silently killing a call.
export const DEFAULT_SESSION_EXEMPT_IMAGES = Object.freeze([
  'msedge.exe', 'devenv.exe', 'discord.exe', 'skype.exe', 'steamwebhelper.exe',
])

const EVENT_LOOP_LAG_LIMIT_MS = 1500

function nowIso() { return new Date().toISOString() }
function normalizeImage(value) { return String(value ?? '').trim().toLowerCase() }
function validPid(value) { return Number.isInteger(Number(value)) && Number(value) > 4 }
function suspendedCount(journal) { return (journal?.entries ?? []).filter(entry => entry.action !== 'priority').length }

export function nextDshMode(mode) {
  const index = DSH_MODES.indexOf(String(mode))
  return DSH_MODES[(index < 0 ? 0 : index + 1) % DSH_MODES.length]
}

// Heap math lives in heap-plan.ts (Host input 1..16 GiB; Fang fork budgets are
// a separate child-Host contract). Each runtime's measured heap_size_limit
// remains authoritative. Re-export existing callers.
export { normalizeHeapGB, heapMiB, buildHeapNodeOptions, rendererHeapFlags } from './heap-plan.ts'

export function isHardProtectedProcess(row, platform = 'win32') {
  const pid = Number(row?.pid)
  const image = normalizeImage(row?.name ?? row?.image)
  if (!validPid(pid) || !image) return true
  if (platform === 'darwin') return HARD_PROTECTED_IMAGES_DARWIN.has(image) || row?.protectedImage === true
  return HARD_PROTECTED_IMAGES.has(image) || row?.protectedImage === true
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map(normalizeImage).filter(Boolean)
  return String(value ?? '').split(/[;,]/).map(normalizeImage).filter(Boolean)
}

/** Stable application identity: image + hash(normalized executable path). */
export function freezePathHash(row, platform = process.platform) {
  const explicit = String(row?.pathHash ?? '').trim().toLowerCase()
  if (/^[0-9a-f]{16,64}$/.test(explicit)) return explicit
  const executablePath = normalizeImagePath(row?.executablePath ?? row?.imagePath ?? '', platform)
  if (executablePath === '') return ''
  return createHash('sha256').update(executablePath).digest('hex').slice(0, 16)
}

export function shapeFreezeRow(row, platform = process.platform) {
  const image = normalizeImage(row?.name ?? row?.image)
  const pathHash = freezePathHash(row, platform)
  return { ...row, image, pathHash }
}

export function buildFreezePolicy(selections = []) {
  const rules = []
  for (const selection of Array.isArray(selections) ? selections : []) {
    const base = { image: selection.image, pathHash: selection.pathHash }
    rules.push({ effect: 'allow', action: 'freeze', ...base })
    rules.push({ effect: 'allow', action: 'restore', ...base })
    if (selection.neverFreeze === true) rules.push({ effect: 'deny', action: 'freeze', ...base })
  }
  return createDenyFirstPolicy({ rules })
}

function isInsideWindows(executablePath, windowsRoot = process.env.SystemRoot || 'C:\\Windows') {
  if (!executablePath) return true // fail closed: unknown image location is not a candidate
  const root = path.resolve(String(windowsRoot)).toLowerCase().replace(/[\\/]+$/, '')
  const target = path.resolve(String(executablePath)).toLowerCase()
  return target === root || target.startsWith(root + path.sep)
}

function protectedAncestors(rows, currentPid = process.pid) {
  const byPid = new Map(rows.map(row => [Number(row.pid), row]))
  const protectedPids = new Set([Number(currentPid)])
  let row = byPid.get(Number(currentPid))
  const seen = new Set()
  while (row && validPid(row.ppid) && !seen.has(Number(row.ppid))) {
    const parent = Number(row.ppid)
    seen.add(parent)
    protectedPids.add(parent)
    row = byPid.get(parent)
  }
  return protectedPids
}

function looksLikeFangProcess(row, managedProfiles = []) {
  const image = normalizeImage(row?.name)
  const command = String(row?.commandLine ?? '').toLowerCase()
  const imageRelevant = /^(node|dsh|dsh-x64|dsh-arm64|fang-job-host|deepseek harness)(\.exe)?$/.test(image)
  if (!imageRelevant) return false
  if (/\bfang-|fangplus|[\\/]\.fang-data[\\/]|dsh_fang_task_id/.test(command)) return true
  return normalizeList(managedProfiles).some(profile => profile && command.includes(profile))
}

/** Pure candidate policy; no process is touched here. */
export function selectPerformanceCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const thresholdMB = Math.max(128, Number(options.thresholdMB) || 512)
  const include = new Set(normalizeList(options.include))
  const exclude = new Set(normalizeList(options.exclude))
  const sessionExempt = options.sessionExempt === false ? new Set() : new Set(normalizeList(options.sessionExempt ?? DEFAULT_SESSION_EXEMPT_IMAGES))
  const allowSystem = new Set(normalizeList(options.systemAllowlist ?? DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST))
  const protectedPids = protectedAncestors(list, options.currentPid)
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (protectedPids.has(pid) || isHardProtectedProcess(row) || exclude.has(image)) return false
    if (sessionExempt.has(image) && !include.has(image)) return false
    if (!row?.createdAt || !Number(row?.workingSetMB)) return false
    if (isInsideWindows(row?.executablePath, options.windowsRoot) && !allowSystem.has(image)) return false
    if (/^(weng|deepseek harness|node|pwsh|powershell|cmd|git)(\.exe)?$/.test(image) && !include.has(image)) return false
    if (/\bfang-dsh-plugin|fangplus|[\\/]\.fang-data[\\/]|deepseek-harness/.test(String(row?.commandLine ?? '').toLowerCase())) return false
    if (include.has(image)) return true
    return row?.mainWindow === true && Number(row.workingSetMB) >= thresholdMB
  }).map(row => ({ ...row, reason: include.has(normalizeImage(row.name)) ? 'included' : 'large-interactive-app' }))
}

export function selectHibernateCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const protectedPids = protectedAncestors(list, options.currentPid)
  const workers = list.filter((row) => {
    const pid = Number(row?.pid)
    if (protectedPids.has(pid) || isHardProtectedProcess(row) || !row?.createdAt) return false
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map(row => ({ ...row, reason: 'remaining-fang-worker' }))
  const selected = new Map(workers.map(row => [Number(row.pid), row]))
  // Hibernate freezes the same conservative large interactive-app set as
  // performance, but never opts non-essential system processes into suspension.
  for (const row of selectPerformanceCandidates(list, { ...options, systemAllowlist: [] })) {
    if (!selected.has(Number(row.pid))) selected.set(Number(row.pid), { ...row, reason: 'hibernate-background-app' })
  }
  return [...selected.values()]
}

/** DSH Host candidates for AboveNormal scheduling, never suspension. */
export function selectDshPriorityCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (!validPid(pid) || !row?.createdAt) return false
    if (/^(脚手架\+|deepseek harness)\.exe$/.test(image)) return row?.mainWindow === true
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map(row => ({ ...row, reason: 'dsh-priority-host' }))
}

/** macOS performance never suspends other GUI apps: only DSH scheduling is raised. */
export function selectDarwinPerformanceCandidates(_rows) {
  return []
}

/** macOS hibernate freezes only Fang worker processes; the main window stays responsive. */
export function selectDarwinHibernateCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const protectedPids = protectedAncestors(list, options.currentPid)
  return list.filter((row) => {
    const pid = Number(row?.pid)
    if (protectedPids.has(pid) || isHardProtectedProcess(row, 'darwin') || !row?.createdAt) return false
    if (row?.mainWindow === true) return false
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map(row => ({ ...row, reason: 'hibernate-fang-worker' }))
}

/** macOS priority targets the main DSH app and its Fang workers. */
export function selectDarwinDshPriorityCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (!validPid(pid) || !row?.createdAt) return false
    if (/^(deepseek harness|脚手架\+)$/.test(image)) return true
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map(row => ({ ...row, reason: 'dsh-priority-host' }))
}

function errorFrom(code, detail = '', extra = {}) {
  const error = /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error(detail || code)
  error.code = code
  Object.assign(error, extra)
  return error
}

/**
 * execFile rejects with a numeric exit code and the helper's JSON on stdout.
 * The old code rethrew that raw error before parsing stdout, so every helper
 * failure reached recovery as `error: 2` and could not be reconciled. Return a
 * structured error whenever the child actually wrote a helper result.
 */
export function parseHelperFailure(error) {
  let parsed
  try {
    parsed = JSON.parse(String(error?.stdout ?? '').trim())
  } catch (_noHelperJson) { /* no JSON on stdout: a spawn/timeout error, not a helper result */ }
  if (parsed && typeof parsed.error === 'string' && parsed.error) {
    return errorFrom(parsed.error, String(parsed.detail ?? ''), { result: parsed })
  }
  return null
}

function atomicJsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(temp, file)
}

function readState(file) {
  const fallback = { version: 1, mode: 'standard', phase: 'idle', operationId: '', pendingMode: null, lastError: null, updatedAt: nowIso() }
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      ...fallback,
      mode: DSH_MODES.includes(value?.mode) ? value.mode : 'standard',
      phase: ['idle', 'applying', 'degraded'].includes(value?.phase) ? value.phase : 'idle',
      operationId: String(value?.operationId ?? ''),
      pendingMode: DSH_MODES.includes(value?.pendingMode) ? value.pendingMode : null,
      lastError: value?.lastError ? String(value.lastError).slice(0, 500) : null,
      updatedAt: String(value?.updatedAt ?? nowIso()),
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    return { ...fallback, phase: 'degraded', lastError: 'state-unreadable' }
  }
}

export function createDshModeController(options = {}) {
  const platform = options.platform ?? process.platform
  const role = options.role ?? 'mother'
  const dataDir = path.resolve(options.dataDir ?? path.join(process.cwd(), '.weng-data'))
  const defaultHelper = platform === 'darwin'
    ? path.join(process.cwd(), 'native', 'darwin', 'weng-mode-helper')
    : path.join(process.cwd(), 'native', 'win32', 'weng-mode-helper.exe')
  const helperPath = path.resolve(options.helperPath ?? defaultHelper)
  const statePath = path.join(dataDir, 'dsh-mode.json')
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  const journalWalPath = `${journalPath}.wal`
  const freezeSelectionPath = path.join(dataDir, 'dsh-mode-freeze.json')
  const readRows = options.readRows ?? defaultReadRows
  const runHelper = options.runHelper ?? defaultRunHelper
  const execFileImpl = options.execFile ?? execFileAsync
  const stopManagedWorkloads = options.stopManagedWorkloads ?? (async () => ({ ok: true, stopped: [] }))
  const audit = options.audit ?? (() => {})
  const thresholdMB = options.thresholdMB ?? 512
  const include = options.include ?? []
  const exclude = options.exclude ?? []
  const systemAllowlist = options.systemAllowlist ?? DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST
  let helperRunnable = false
  try {
    if (platform === 'darwin') {
      fs.accessSync(helperPath, fs.constants.X_OK)
      helperRunnable = true
    } else {
      helperRunnable = fs.existsSync(helperPath)
    }
  } catch (_helperUnusable) {
    helperRunnable = false
  }
  const supported = options.enabled !== false && (platform === 'win32' || platform === 'darwin')
    && role === 'mother' && helperRunnable
  // v2.0.4–v2.0.9: Phase 0 only changes this process (priority + EcoQoS). It
  // never suspends an external application and never needs elevation. Tests
  // inject a stub; production opts in from createClientModeRuntime.
  let selfOptimizer = null
  if (options.selfOptimizer !== false) {
    if (options.selfOptimizer !== undefined) selfOptimizer = options.selfOptimizer
    else if (options.selfOptimize === true && platform === 'win32') {
      selfOptimizer = createSelfOptimizer({ runHelper: defaultRunHelper, pid: process.pid })
    }
  }
  // v2.2 real probe/runtime. Production opts in; tests keep the old pure facade
  // unless they inject a runtime explicitly.
  const v22Runtime = options.v22Runtime ?? (options.enableV22Probe === true && platform === 'win32'
    ? createV22Runtime({ runHelper, pid: process.pid, platform, matrixEvidence: options.platformMatrixEvidence })
    : null)
  let v22Snapshot = v22Runtime?.snapshot ?? null
  let cpuSetApplied = null
  // v2.5 memory governance: the launcher supplies the requested Host heap; the
  // runtime's measured heap limit and the OS commit figures remain the only
  // source of truth. Missing figures stay unknown, never zero.
  let memorySnapshot = null
  let memoryAt = 0
  let memoryPreflight = null
  const memoryPressure = createPressureMonitor({ cooldownMs: 30_000 })
  const traceRegistry = createTraceRegistry()
  const state = readState(statePath)
  let freezeSelections = loadFreezeSelections()
  let freezePolicy = buildFreezePolicy(freezeSelections)
  let lastFreezeExcluded = []
  let lastFreezeStrategy = null
  let lastFreezeClosure = null
  let lastUnselectedExecutions = 0
  const watchdogSecret = randomUUID().replace(/-/g, '').slice(0, 24)
  const watchdog = createWatchdog({ secret: watchdogSecret })
  const watchdogOwnership = createWatchdogOwnership()
  let watchdogTimer = null
  // v2.6 client-owned worker channel. Fang workers opt in through the endpoint
  // file; workers that never connect keep the legacy suspend path, so hibernate
  // never reports a pause it did not read back.
  const workerChannel = options.workerChannel ?? createWorkerChannel({ dataDir })
  // v2.4 external supervisor: the detached daemon that survives a main-process
  // crash and restores the journal. Tests inject a fake; production uses the
  // daemon shipped next to the helper.
  const watchdogDaemonPath = options.watchdogDaemonPath
    ?? path.join(path.dirname(path.dirname(helperPath)), 'watchdog-daemon.mjs')
  const externalWatchdog = options.externalWatchdog ?? createWatchdogSupervisor({
    dataDir,
    daemonPath: watchdogDaemonPath,
    helperPath,
  })
  const dispatchQueue = createDispatchQueue({ maxPending: 100 })
  const resumeSequence = createResumeSequence()
  const hibernateSession = createHibernateSession()
  const hibernateClosure = createHibernateClosure(['win32', 'darwin'])
  const workbench = createDegradedWorkbench()
  let workerPauseReport = null
  // v2.6.8: last hibernate replay verdict, computed from live queue/worker state.
  let hibernateReplayVerdict = null
  // v2.4.6: per-entry stale classification produced during recovery, so a
  // "process not found / PID reused / path replaced" decision is auditable
  // instead of being inferred from an error string after the fact.
  const lastStaleClassifications = []
  let externalWatchdogState = null
  let hibernateHeartbeatTimer = null
  let crashPolicy = null
  let busy = false
  let initialized = false
  let initializing = null
  let isAdministrator = false
  let lastSuspendedCount = 0
  let lastCandidates = []
  let recoveryPending = state.mode !== 'standard' || state.phase !== 'idle' || fs.existsSync(journalPath)
  let journalCache = null
  let cancelRequested = false
  // v2.1.2: one write transaction at a time, with a small FIFO batch queue so a
  // second deliberate click is not silently dropped. The queue is deliberately
  // short: mode changes are mutually exclusive, not a workload scheduler.
  const pendingQueue = []
  const MAX_PENDING_QUEUE = 4
  const progressListeners = new Set()
  // v2.1.6: requestId idempotency ledger (bounded; oldest entries fall out).
  const requestLedger = new Map()
  const MAX_REQUEST_LEDGER = 32
  // v2.3–v2.9 train runtimes. Composed once per controller and driven from the
  // real control path: status() reads every train's live verdict, initialize()
  // lets a train do its one-time setup, a successful commit notifies the trains
  // and dispose() lets them close their own files. A train that throws is
  // isolated inside the registry, so mode switching never depends on it.
  const trainRuntime = options.trainRuntime ?? createTrainRuntime()

  function rememberRequest(requestId, operationId, mode) {
    if (requestLedger.size >= MAX_REQUEST_LEDGER) {
      const oldest = requestLedger.keys().next().value
      if (oldest !== undefined) requestLedger.delete(oldest)
    }
    requestLedger.set(requestId, { operationId, mode })
  }
  let progress = { operationId: '', target: null, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }
  // v2.1.5: a short, explicit undo window for the last non-standard commit.
  const undoWindowMs = Math.max(0, Number(options.undoWindowMs ?? 10000))
  let lastCommitted = null
  // v2.1.7: observable stage + per-stage budgets. A slow helper must surface as
  // a timeout, not as an indefinitely "applying" UI.
  const stageTimeouts = {
    preflight: Math.max(1, Number(options.preflightTimeoutMs ?? 3000)),
    execution: Math.max(1, Number(options.executionTimeoutMs ?? 15000)),
  }
  let stage = 'idle'

  function withTimeout(promise, ms, code) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(errorFrom(code, `stage timed out after ${ms}ms`)), ms)
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
  }

  function resetProgress(target = null) {
    progress = { operationId: '', target, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }
  }

  /**
   * Journal-derived counters for one operation. This is the accounting source
   * of truth: the UI counter may lag, but these numbers cannot exceed what was
   * actually written down.
   */
  function journalProgress(operationId) {
    if (!operationId) return null
    try {
      const entries = loadJournal().entries.filter(entry => entry.operationId === operationId)
      const applied = entries.filter(entry => entry.phase === 'applied').length
      const failed = entries.filter(entry => entry.phase === 'failed').length
      const reverted = entries.filter(entry => entry.phase === 'reverted').length
      return { total: entries.length, applied, failed, reverted, done: applied + failed + reverted }
    } catch {
      return null
    }
  }

  function emitProgress() {
    if (progressListeners.size === 0) return
    let event
    try {
      event = Object.freeze({
        ...progressEnvelope({
          operationId: progress.operationId,
          phase: progress.phase,
          done: progress.done,
          total: progress.total,
          cancelled: progress.cancelled,
        }),
        mode: progress.target ?? state.mode,
        journal: journalProgress(progress.operationId),
      })
    } catch {
      return
    }
    for (const listener of [...progressListeners]) {
      try { listener(event) } catch (_observerFailed) { /* a slow or broken observer must not fail the mode change */ }
    }
  }

  function subscribeProgress(listener) {
    if (typeof listener !== 'function') return () => {}
    progressListeners.add(listener)
    return () => { progressListeners.delete(listener) }
  }

  function normalizeJournalEntry(entry) {
    return {
      pid: Number(entry.pid), startTicks: String(entry.startTicks), image: normalizeImage(entry.image),
      phase: String(entry.phase ?? 'suspended'), operationId: String(entry.operationId ?? ''),
      suspendedAt: String(entry.suspendedAt ?? ''), reason: String(entry.reason ?? ''),
      action: entry.action === 'priority' ? 'priority' : 'suspend',
      originalPriority: Number.isInteger(Number(entry.originalPriority)) ? Number(entry.originalPriority) : null,
    }
  }

  function loadJournal() {
    if (journalCache) return journalCache
    // v2.1.8: the WAL is the newest intent; if the main file is torn but the WAL
    // parses cleanly we resume from the WAL instead of declaring corruption.
    for (const file of [journalWalPath, journalPath]) {
      let value
      try {
        value = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        if (file === journalWalPath) continue
        throw errorFrom('journal-unreadable', String(error?.message ?? error))
      }
      const unpacked = unpackJournal(value)
      if (!unpacked.ok) {
        if (file === journalWalPath) continue
        throw errorFrom(unpacked.code, `dropped=${unpacked.dropped ?? 0}`)
      }
      journalCache = {
        version: 2,
        entries: unpacked.entries
          .filter(entry => validPid(entry?.pid) && String(entry?.startTicks ?? '') !== '' && normalizeImage(entry?.image))
          .map(normalizeJournalEntry),
        migrated: unpacked.migrated,
      }
      return journalCache
    }
    journalCache = { version: 2, entries: [] }
    return journalCache
  }

  function saveJournal(journal) {
    // v2.1.8: publish the WAL first (intent), then atomically replace the main
    // file, then clear the WAL. A crash leaves at worst a WAL that load() adopts.
    journalCache = packJournal(journal.entries)
    atomicJsonWrite(journalWalPath, journalCache)
    atomicJsonWrite(journalPath, journalCache)
    try { fs.unlinkSync(journalWalPath) } catch (_journalAlreadyGone) { /* already cleared or never written */ }
  }

  function loadFreezeSelections() {
    try {
      const parsed = JSON.parse(fs.readFileSync(freezeSelectionPath, 'utf8'))
      const list = Array.isArray(parsed?.selections) ? parsed.selections : []
      const selections = []
      for (const item of list) {
        const normalized = normalizeSelection(item)
        if (normalized.ok) selections.push(normalized.selection)
      }
      return selections
    } catch {
      return []
    }
  }

  function persistFreezeSelections() {
    atomicJsonWrite(freezeSelectionPath, { version: '2.3.0', selections: freezeSelections })
  }

  function setFreezeSelections(payload) {
    const list = Array.isArray(payload) ? payload : payload?.selections
    if (!Array.isArray(list)) return { ...status(), ok: false, error: 'invalid-selection' }
    const selections = []
    const rejected = []
    for (const item of list) {
      const normalized = normalizeSelection(item)
      if (normalized.ok) selections.push(normalized.selection)
      else rejected.push({ image: String(item?.image ?? ''), code: normalized.code, field: normalized.field ?? null })
    }
    freezeSelections = selections
    freezePolicy = buildFreezePolicy(freezeSelections)
    persistFreezeSelections()
    audit('dsh-mode-freeze-selection', { selections: selections.length, rejected: rejected.length })
    return { ...status(), ok: rejected.length === 0, selections: freezeSelections.map(item => ({ ...item })), rejected }
  }

  function persist() {
    state.updatedAt = nowIso()
    atomicJsonWrite(statePath, state)
  }

  function describeUndo() {
    if (!lastCommitted) return { available: false, remainingMs: 0, operationId: null, mode: null }
    const remainingMs = Math.max(0, undoWindowMs - (Date.now() - lastCommitted.at))
    return {
      available: remainingMs > 0 && !busy,
      remainingMs,
      operationId: lastCommitted.operationId,
      mode: lastCommitted.mode,
    }
  }

  function recordCommit(target, operationId) {
    lastCommitted = target === 'standard' ? null : { operationId, mode: target, at: Date.now() }
  }

  /**
   * The live inputs every train hub is driven with. These are read from the same
   * journal and state the controller itself trusts — a train never gets to invent
   * its own numbers, and a train's verdict is always reproducible from this
   * context.
   */
  function trainContext(): TrainContext {
    let journalEntries = 0
    let suspended = 0
    let journal
    try {
      journal = loadJournal()
    } catch (_unreadableJournal) { /* an unreadable journal is already reported by status().ok */ }
    if (journal !== undefined) {
      journalEntries = Array.isArray(journal?.entries) ? journal.entries.length : 0
      suspended = suspendedCount(journal)
    }
    return {
      dataDir,
      platform,
      role,
      mode: state.mode,
      phase: busy ? 'applying' : state.phase,
      helperPath,
      osBuild: Number(String(os.release()).split('.')[2] ?? 0),
      journalEntries,
      suspended,
      now: Date.now(),
      modeConfigPath: statePath,
    }
  }

  function status() {
    const heapRequestedGB = normalizeHeapGB(process.env.JIAOSHOUJIA_HEAP_GB, 8)
    const heapPlan = evaluateHeapPlan({
      requestedGB: heapRequestedGB,
      runtimeLimitGB: v8.getHeapStatistics().heap_size_limit / (1024 ** 3),
      availableGB: os.totalmem() / (1024 ** 3),
    })
    let journalSnapshot = null
    try { journalSnapshot = loadJournal() } catch (_journalLoadFailed) { /* journal status records the failure below */ }
    const observabilityRecorder = createObservabilityClosure(Object.keys(METRIC_DEFINITIONS))
    const metricSamples = [
      { name: 'queue_depth', value: pendingQueue.length },
      { name: 'journal_entries', value: Array.isArray(journalSnapshot?.entries) ? journalSnapshot.entries.length : 0 },
      ...(lastFreezeClosure ? [{ name: 'freeze_restore_ratio', value: lastFreezeClosure.recoveryRate }] : []),
    ]
    for (const sample of metricSamples) {
      observabilityRecorder.record(sample.name, 'definition')
      observabilityRecorder.record(sample.name, 'sample', Number.isFinite(sample.value))
      observabilityRecorder.record(sample.name, 'assertion', validateMetricSample(sample).ok)
      observabilityRecorder.record(sample.name, 'evidence', `status:${sample.name}`)
    }
    const observabilityClosure = observabilityRecorder.closure()
    const redacted = redactLogRecord({
      event: 'dsh-mode-status',
      mode: state.mode,
      operationId: state.operationId,
      errorCode: state.lastError,
      stage,
      durationMs: progress.maxLagMs,
    })
    return {
      ok: state.lastError !== 'journal-unreadable' && state.lastError !== 'state-unreadable',
      supported,
      platform,
      role,
      available: supported,
      administrator: isAdministrator,
      mode: state.mode,
      phase: busy ? 'applying' : state.phase,
      pendingMode: state.pendingMode,
      operationId: state.operationId,
      lastError: state.lastError,
      updatedAt: state.updatedAt,
      recoveryPending,
      suspendedCount: lastSuspendedCount || (() => { try { return suspendedCount(loadJournal()) } catch { return 0 } })(),
      candidates: lastCandidates.slice(0, 50),
      progress: { ...progress, journal: journalProgress(progress.operationId) },
      cancelling: busy && cancelRequested,
      queueDepth: pendingQueue.length,
      // v2.1.4: the menu model the UI renders. Reachability, disabled-state and
      // degraded-recovery rules are computed here, so the DOM layer stays dumb.
      menu: (() => {
        const menu = buildModeMenu({
          supported,
          phase: busy ? 'applying' : state.phase,
          mode: state.mode,
          administrator: isAdministrator,
          platform,
          queueDepth: pendingQueue.length,
        })
        return { ...menu, ariaLabel: menuAriaLabel(menu), focusIndex: initialMenuFocus(menu) }
      })(),
      // v2.3–v2.9: one entry per train, computed live from trainContext().
      trains: trainRuntime.status(trainContext()),
      undo: describeUndo(),
      v22: v22Runtime
        ? { ...v22Runtime.describe(), cpuSetApplied }
        : describeV22Runtime({ platform, capabilities: undefined, ecoQoS: undefined, cpuTopology: undefined }),
      memory: {
        ok: memorySnapshot?.ok ?? false,
        collectedAt: memoryAt || null,
        system: memorySnapshot?.system ?? null,
        processes: (memorySnapshot?.processes ?? []).slice(0, 5),
        failures: memorySnapshot?.failures ?? [],
        pressure: memorySnapshot?.pressure ?? { metrics: memoryPressure.snapshot(), alarms: [] },
        panel: memorySnapshot?.panel ?? null,
        budget: memorySnapshot?.budget ?? null,
        raw: memorySnapshot?.raw ?? null,
        preflight: memoryPreflight,
        heap: {
          requestedGB: heapPlan.requestedGB,
          effectiveGB: heapPlan.effectiveGB,
          runtimeLimitGB: heapPlan.runtimeLimitGB,
          availableGB: heapPlan.availableGB,
          issues: heapPlan.issues,
          warnings: heapPlan.warnings,
          text: describeHeapPlan(heapPlan),
        },
      },
      observability: {
        traceId: state.operationId || null,
        trace: state.operationId ? traceRegistry.get(state.operationId) : null,
        orphanEvents: traceRegistry.orphans.slice(-20),
        journal: {
          path: journalPath,
          entries: Array.isArray(journalSnapshot?.entries) ? journalSnapshot.entries.length : null,
          walPresent: fs.existsSync(journalWalPath),
          progress: journalProgress(progress.operationId),
        },
        metricDictionary: describeMetricDictionary(),
        metricSamples,
        closure: observabilityClosure,
        redaction: {
          record: redacted.record,
          removed: redacted.removed,
        },
      },
      freeze: {
        selections: freezeSelections.map(item => ({ ...item })),
        policyVersion: freezePolicy.version,
        policyDigest: freezePolicy.digest,
        strategy: lastFreezeStrategy,
        excluded: lastFreezeExcluded.slice(0, 50),
        unselectedExecutions: lastUnselectedExecutions,
        closure: lastFreezeClosure,
      },
      watchdog: {
        ...watchdog.check(),
        owner: watchdogOwnership.currentOwner,
        heartbeatMs: watchdog.heartbeatMs,
        timeoutMs: watchdog.timeoutMs,
        scope: watchdog.scope,
        externalSupervisor: watchdog.externalSupervisor,
        recoveryOnMainCrash: watchdog.recoveryOnMainCrash,
        ownerScope: watchdogOwnership.scope,
        ownerSurvivesMainExit: watchdogOwnership.survivesMainExit,
        supervisor: (() => {
          try { return externalWatchdog.status() } catch { return { supervisor: 'unavailable' } }
        })(),
        crashPolicy: crashPolicy ? { kind: crashPolicy.kind, systemic: crashPolicy.systemic, restoreExternal: crashPolicy.restoreExternal } : null,
      },
      workerChannel: (() => {
        try { return workerChannel.snapshot() } catch (error) { return { listening: false, lastError: String(error?.code ?? error) } }
      })(),
      hibernate: {
        session: hibernateSession.status(),
        queue: { depth: dispatchQueue.depth, paused: !dispatchQueue.canDispatch(), blockingTask: dispatchQueue.blockingTask() },
        workerPause: workerPauseReport,
        resumePhase: resumeSequence.phase,
        replay: hibernateReplayVerdict,
        closure: hibernateClosure.closure(),
        workbench: workbench.exportEvidence(),
      },
      stale: {
        classifications: lastStaleClassifications.slice(-20),
        lastKind: lastStaleClassifications.length ? lastStaleClassifications[lastStaleClassifications.length - 1].kind : null,
      },
      holderRecovery: planHolderRecovery({
        osBuild: Number(String(os.release()).split('.')[2] ?? 0),
        handlesClosed: false,
        journalEntries: (() => { try { return suspendedCount(loadJournal()) } catch { return 0 } })(),
        watchdogAvailable: watchdog.check().alive,
        startedAt: 0,
        now: 0,
      }),
      recoveryPlan: (() => {
        try {
          const journal = loadJournal()
          return planManagerLossRecovery({
            externalFreezes: journal.entries.filter(entry => entry.action === 'suspend'),
            externalThrottles: journal.entries.filter(entry => entry.action === 'priority'),
            selfOptimizations: [],
          })
        } catch { return null }
      })(),
      recoveryMatrix: evaluateRecoveryMatrix([]),
      stage,
      degraded: state.phase === 'degraded'
        ? {
          active: true,
          items: [{
            code: state.lastError ?? 'internal-error',
            message: describeModeError(String(state.lastError))?.message ?? '状态异常',
            retryable: describeModeError(String(state.lastError))?.retryable ?? false,
          }],
        }
        : { active: false, items: [] },
      helperPath: supported ? helperPath : null,
      memorySemantics: platform === 'darwin'
        ? 'sigstop-sigcont-fang-workers; nice-is-best-effort; no-working-set-trim'
        : 'suspend-stops-cpu; working-set-trim-is-best-effort; commit-is-not-forced-to-zero',
    }
  }

  async function defaultRunHelper(command, args = [], runOptions = {}) {
    let stdout
    try {
      ({ stdout } = await execFileImpl(helperPath, [command, ...args.map(String)], {
        timeout: Number(runOptions.timeout) || 5000,
        windowsHide: true,
        maxBuffer: command === 'list' ? 32 * 1024 * 1024 : 1024 * 1024,
      }))
    } catch (error) {
      // Parse the helper's JSON before treating a non-zero exit code as an
      // opaque invocation failure. Windows execFile reports the helper's exit
      // code as a numeric error.code (2); without this, callers lose the real
      // `process-not-found` / `process-identity-mismatch` identity.
      const parsed = parseHelperFailure(error)
      if (parsed) throw parsed
      throw errorFrom(error?.killed ? 'helper-timeout' : 'helper-invocation-failed', String(error?.message ?? error), { ambiguous: !!error?.killed })
    }
    let result
    try {
      result = JSON.parse(String(stdout).trim())
    } catch {
      throw errorFrom('helper-invalid-json', 'The mode helper returned invalid JSON.')
    }
    if (result?.ok !== true) throw errorFrom(String(result?.error ?? 'helper-failed'), String(result?.detail ?? ''), { result })
    return result
  }

  async function defaultReadRows() {
    const result = await runHelper('list', [], { timeout: 15000 })
    return Array.isArray(result.rows) ? result.rows : []
  }

  async function refreshAdministrator() {
    if (!supported) return false
    const result = await runHelper('status')
    isAdministrator = result.isAdministrator === true
    return isAdministrator
  }

  async function refreshMemory(force = false, rowsArg = null) {
    const ttlMs = 5_000
    if (!force && memorySnapshot && Date.now() - memoryAt < ttlMs) return memorySnapshot
    let rawMemory = null
    try { rawMemory = await runHelper('memory') } catch (_memoryCollectionFailed) { /* unknown is recorded by the collector */ }
    const totalPhys = Number(rawMemory?.totalPhysBytes)
    const availPhys = Number(rawMemory?.availPhysBytes)
    const totalPageFile = Number(rawMemory?.totalPageFileBytes)
    const availPageFile = Number(rawMemory?.availPageFileBytes)
    const systemInput = rawMemory
      ? {
        workingSetBytes: Math.max(0, totalPhys - availPhys),
        privateBytes: Math.max(0, totalPageFile - availPageFile),
        commitBytes: Math.max(0, totalPageFile - availPageFile),
        pageFileBytes: Math.max(0, totalPageFile - totalPhys),
        osReserveBytes: null,
      }
      : {}
    const collected = await collectMemory({
      readSystem: async () => systemInput,
      readProcesses: async () => {
        const rows = Array.isArray(rowsArg) ? rowsArg : await readRows()
        return (Array.isArray(rows) ? rows : []).map(row => ({
          pid: row.pid,
          image: row.name ?? row.image,
          workingSetBytes: Number.isFinite(Number(row.workingSetMB))
            ? Math.round(Number(row.workingSetMB) * 1024 * 1024)
            : null,
        }))
      },
      now: Date.now,
    })
    const physicalGB = Number.isFinite(totalPhys) ? totalPhys / (1024 ** 3) : null
    const pageFileGB = Number.isFinite(totalPageFile) && Number.isFinite(totalPhys)
      ? Math.max(0, totalPageFile - totalPhys) / (1024 ** 3)
      : null
    const requestedGB = normalizeHeapGB(process.env.JIAOSHOUJIA_HEAP_GB, 8)
    memoryPreflight = evaluateStartupPreflight({ requestedGB, physicalGB, pageFileGB })
    const budget = computeMemoryBudget({ physicalGB, pageFileGB })
    const pressure = memoryPressure.sample({
      commitRatio: Number.isFinite(totalPageFile) && totalPageFile > 0
        ? (totalPageFile - availPageFile) / totalPageFile
        : null,
      workingSetRatio: Number.isFinite(totalPhys) && totalPhys > 0
        ? (totalPhys - availPhys) / totalPhys
        : null,
    })
    const panel = buildResourcePanel({ ...collected, at: collected.at }, { limit: 5 })
    const processes = [...collected.processes].sort((a, b) => {
      if (a.workingSetBytes === null && b.workingSetBytes === null) return a.pid - b.pid
      if (a.workingSetBytes === null) return 1
      if (b.workingSetBytes === null) return -1
      return b.workingSetBytes - a.workingSetBytes
    })
    memorySnapshot = {
      ...collected,
      processes,
      ok: collected.system.metrics.workingSetBytes !== null,
      collectorOk: collected.ok,
      raw: rawMemory ? { memoryLoadPercent: rawMemory.memoryLoadPercent } : null,
      pressure,
      panel,
      budget,
    }
    memoryAt = Date.now()
    return memorySnapshot
  }

  async function resumeEntry(entry, journal) {
    const startedAt = performance.now()
    // v2.4.6: a PID is never a recovery target on its own. Classify the entry
    // against the live process BEFORE touching it, so a reused PID or a replaced
    // image is refused by decision instead of by an error string afterwards.
    try {
      const inspected = await runHelper('inspect', [entry.pid])
      // Classification needs a complete identity. A helper answer without pid,
      // startTicks and image proves nothing, and guessing "reused" from missing
      // fields would strand a perfectly resumable entry.
      const hasIdentity = inspected
        && inspected.pid !== undefined
        && inspected.startTicks !== undefined
        && (inspected.image ?? inspected.name) !== undefined
      if (!hasIdentity) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('identity-incomplete')
      const verdict = classifyStale({
        entry,
        live: {
          pid: inspected.pid,
          startTicks: inspected.startTicks,
          image: inspected.image ?? inspected.name,
        },
        platform,
      })
      lastStaleClassifications.push({ pid: entry.pid, kind: verdict.kind, code: verdict.code ?? null, at: new Date().toISOString() })
      if (verdict.kind === 'reused' || verdict.kind === 'replaced') {
        // Keep the evidence, drop the entry: the process at this PID is not ours.
        journal.entries = journal.entries.filter(item => item !== entry)
        saveJournal(journal)
        audit('dsh-mode-stale-entry', { pid: entry.pid, verdict })
        return { ok: true, pid: entry.pid, action: entry.action, replaced: true }
      }
    } catch (inspectError) {
      // Inspect is unavailable or identity is incomplete: record it and fall back to the helper's own identity check.
      audit('dsh-mode-inspect-failed', { pid: entry.pid, code: inspectError?.code ?? 'inspect-failed' })
    }
    try {
      if (entry.action === 'priority') {
        const original = Number(entry.originalPriority)
        // Windows uses process priority classes; macOS uses nice values. Never
        // feed a positive Windows class (32) into the Darwin helper.
        let priorityNumber: number
        if (platform === 'darwin') priorityNumber = Number.isFinite(original) ? original : 0
        else priorityNumber = Number.isInteger(original) && original > 0 ? original : 32
        const priorityArg = String(priorityNumber)
        await runHelper('priority', [entry.pid, entry.startTicks, entry.image, priorityArg])
      } else {
        await runHelper('resume', [entry.pid, entry.startTicks, entry.image])
      }
      journal.entries = journal.entries.filter(item => item !== entry && !(item.pid === entry.pid && item.startTicks === entry.startTicks))
      saveJournal(journal)
      return { ok: true, pid: entry.pid, action: entry.action, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 }
    } catch (error) {
      if (error?.code === 'process-identity-mismatch') {
        // The PID now belongs to a different process (or the original process
        // exited and Windows reused the PID). There is nothing left to restore:
        // never touch the new process, and drop the stale journal entry so a
        // mode switch is not blocked forever by yesterday's PID.
        journal.entries = journal.entries.filter(item => item !== entry)
        saveJournal(journal)
        return { ok: true, pid: entry.pid, action: entry.action, replaced: true }
      }
      if (error?.code === 'process-not-found' || error?.code === 'open-process-failed') {
        // open-process-failed can also mean access denied. Only reconcile it via
        // inspect: not-found is removable, every other outcome stays journaled.
        if (error.code === 'open-process-failed') {
          try { await runHelper('inspect', [entry.pid]) } catch (inspectError) {
            if (inspectError?.code !== 'process-not-found') return { ok: false, pid: entry.pid, error: error.code }
          }
        }
        journal.entries = journal.entries.filter(item => item !== entry)
        saveJournal(journal)
        return { ok: true, pid: entry.pid, exited: true }
      }
      return { ok: false, pid: entry.pid, error: error?.code ?? 'resume-failed', detail: String(error?.message ?? error) }
    }
  }

  async function replayJournal() {
    const journal = loadJournal()
    if (!journal.entries.length) return { ok: true, resumed: [], skipped: [] }
    const beforeFreezeCount = suspendedCount(journal)
    const resumed = []
    const failed = []
    const plan = planJournalReplay(journal.entries)
    // Reverse order approximates child-before-parent recovery; identity checks
    // and durable entries matter more than this ordering.
    for (const entry of plan.replayed) {
      entry.phase = 'resuming'
      saveJournal(journal)
      const result = await resumeEntry(entry, journal)
      if (result.ok) resumed.push(result)
      else failed.push(result)
    }
    lastSuspendedCount = suspendedCount(journal)
    const afterFreezeCount = suspendedCount(journal)
    lastFreezeClosure = evaluateFreezeClosure({
      supportedFreezes: beforeFreezeCount,
      recovered: Math.max(0, beforeFreezeCount - afterFreezeCount),
      unselectedExecutions: lastUnselectedExecutions,
      forgedRequests: 0,
      forgedRejected: 0,
      unrecovered: afterFreezeCount > 0 ? [{ remaining: afterFreezeCount }] : [],
    })
    return { ok: failed.length === 0, resumed, failed, skipped: plan.skipped }
  }

  function hibernateQueuePath() {
    return path.join(dataDir, 'hibernate-queue.json')
  }

  /** The queue checkpoint is best-effort; the journal stays authoritative for processes. */
  function persistHibernateQueue() {
    let checkpoint
    try { checkpoint = dispatchQueue.checkpoint() } catch (_checkpointFailed) { /* a queue snapshot failure only costs a re-enqueue after restart */ }
    if (checkpoint !== undefined) {
      try {
        fs.writeFileSync(hibernateQueuePath(), `${JSON.stringify({ at: new Date().toISOString(), ...checkpoint }, null, 2)}\n`, 'utf8')
      } catch (_queueWriteFailed) { /* a stale queue checkpoint only costs a re-enqueue after restart */ }
    }
  }

  function startHibernateHeartbeat() {
    if (hibernateHeartbeatTimer) return
    hibernateHeartbeatTimer = setInterval(() => { hibernateSession.heartbeat() }, hibernateSession.heartbeatIntervalMs)
    hibernateHeartbeatTimer.unref?.()
  }

  function stopHibernateHeartbeat() {
    if (hibernateHeartbeatTimer) { clearInterval(hibernateHeartbeatTimer); hibernateHeartbeatTimer = null }
  }

  /**
   * Ask connected Fang workers to pause and keep the readback. A worker that
   * does not answer within the timeout stays in the legacy suspend set; the
   * report names it so the UI can show the blocking task instead of a fake
   * success.
   */
  async function pauseWorkers(operationId) {
    let started = { ok: true, already: workerChannel.listening }
    if (!workerChannel.listening) {
      try { started = await workerChannel.start() } catch (error) { started = { ok: false, code: error?.code ?? 'worker-channel-start-failed' } }
    }
    const before = workerChannel.counts()
    dispatchQueue.pauseDispatch()
    persistHibernateQueue()
    if (started?.ok === false) {
      workerPauseReport = { ok: false, code: started.code ?? 'worker-channel-unavailable', connected: before.total, paused: [], timedOut: [], rejected: [], states: [] }
      return workerPauseReport
    }
    if (before.total === 0) {
      workerPauseReport = { ok: true, code: 'no-workers', connected: 0, paused: [], timedOut: [], rejected: [], states: [] }
      audit('dsh-mode-workers-none', { operationId })
      return workerPauseReport
    }
    const result = await workerChannel.pause({
      idempotencyKey: `pause-${operationId}`,
      timeoutMs: Math.max(1000, Number(options.workerPauseTimeoutMs ?? 15000)),
    })
    const paused = []
    const rejected = []
    for (const ack of result.acknowledged) {
      const verdict = verifyWorkerPause({ readback: { state: ack.state } })
      if (verdict.ok) paused.push({ pid: ack.pid, taskId: ack.taskId, state: ack.state })
      else rejected.push({ pid: ack.pid, taskId: ack.taskId, state: ack.state, code: verdict.code })
    }
    let pauseCode = 'paused'
    if (rejected.length > 0) pauseCode = 'partial-pause'
    else if (result.timedOut.length > 0) pauseCode = 'checkpoint-timeout'
    else if (paused.length === 0) pauseCode = 'no-workers'
    workerPauseReport = {
      ok: rejected.length === 0 && result.timedOut.length === 0,
      code: pauseCode,
      connected: before.total,
      paused,
      timedOut: result.timedOut.map(item => ({ pid: item.pid, taskId: item.taskId, state: item.state })),
      rejected,
      states: result.states,
      key: result.key,
    }
    if (workerPauseReport.ok) {
      audit('dsh-mode-worker-pause', { operationId, workerPause: workerPauseReport })
    } else {
      audit('dsh-mode-worker-pause-incomplete', { operationId, workerPause: workerPauseReport })
      workbench.setItems((workerPauseReport.timedOut ?? []).map(item => ({ id: `worker:${item.pid ?? 'unknown'}`, reason: 'checkpoint-timeout' })))
    }
    return workerPauseReport
  }

  /** Resume workers, release the queue and close the resume sequence in order. */
  async function resumeWorkers(operationId, reason) {
    const result = { ok: true, resume: null, sequence: null }
    try {
      if (workerChannel.counts().total > 0 && workerChannel.listening) {
        result.resume = await workerChannel.resume({ idempotencyKey: `resume-${operationId ?? randomUUID()}`, timeoutMs: 5000 })
      }
      resumeSequence.beginResume()
      resumeSequence.workerReady()
      // v2.6.8: the hibernate replay verdict is computed from live queue/worker
      // state, not from a fixture. A task whose pause was never confirmed (its
      // state is unknown) must never be replayed automatically.
      const pendingIds = dispatchQueue.checkpoint().pending.map(item => String(item.id ?? item.idempotencyKey ?? '')).filter(Boolean)
      const unknownIds = (workerPauseReport?.timedOut ?? []).map(item => item.taskId).filter(Boolean)
      const workerTaskIds = (workerChannel.workers?.() ?? []).map(worker => worker.taskId).filter(Boolean)
      const replayVerdict = evaluateHibernateReplay({
        unknownTasks: unknownIds,
        wouldReplay: [...pendingIds, ...workerTaskIds],
      })
      hibernateReplayVerdict = replayVerdict
      if (replayVerdict.ok !== true) {
        result.ok = false
        result.code = replayVerdict.code ?? 'unknown-task-replayed'
        result.replay = replayVerdict
        dispatchQueue.resumeDispatch()
        persistHibernateQueue()
        stopHibernateHeartbeat()
        audit('dsh-mode-hibernate-replay-refused', { operationId, reason, replayVerdict, unknownIds, pendingIds })
        return result
      }
      const drain = dispatchQueue.drain(dispatchQueue.depth)
      result.sequence = { drained: drain.dispatched.length, phase: resumeSequence.phase, replay: replayVerdict }
      resumeSequence.finish()
    } catch (error) {
      result.ok = false
      result.code = error?.code ?? 'worker-resume-failed'
    }
    dispatchQueue.resumeDispatch()
    persistHibernateQueue()
    stopHibernateHeartbeat()
    hibernateSession.completeResume()
    if (reason !== 'startup') {
      hibernateClosure.record(platform, '退出休眠', result.ok ? 'pass' : 'fail', { operationId, reason })
    }
    audit('dsh-mode-worker-resume', { operationId, reason, result })
    return result
  }

  async function initialize() {
    if (!supported) { initialized = true; return status() }
    if (initialized) return status()
    if (initializing) return initializing
    if (!watchdogOwnership.currentOwner) watchdogOwnership.acquire(`main:${process.pid}`)
    initializing = (async () => {
      try {
        const channelStart = await Promise.resolve().then(() => workerChannel.start()).catch(error => ({ ok: false, code: error?.code ?? 'listen-failed' }))
        if (channelStart?.ok !== true) audit('dsh-mode-worker-channel-failed', channelStart)
        // The daemon watches the Electron main process. Plain-node runs (unit
        // tests, CI) opt in explicitly so they never leave detached daemons
        // behind, which would keep the test runner alive forever.
        const watchdogEnabled = options.enableExternalWatchdog === true
          || (options.enableExternalWatchdog !== false && Boolean(process.versions?.electron))
        if (watchdogEnabled) {
          const supervisorStart = externalWatchdog.start()
          externalWatchdogState = externalWatchdog.status()
          if (supervisorStart?.ok !== true) audit('dsh-mode-watchdog-unavailable', supervisorStart)
          const recovery = externalWatchdog.takeRecovery()
          if (recovery) {
            crashPolicy = classifyCrash({ kind: 'main' })
            state.mode = 'standard'
            process.env.JIAOSHOUJIA_MODE = 'standard'
            state.phase = 'degraded'
            state.lastError = 'watchdog-recovered-after-crash'
            workbench.setItems((recovery.results ?? []).filter(row => row.ok !== true)
              .map(row => ({ id: `recovery:${row.pid ?? 'unknown'}`, reason: row.code ?? 'recovery-incomplete' })))
            audit('dsh-mode-watchdog-recovery', { recovery, policy: crashPolicy })
            externalWatchdog.clearRecovery()
          } else {
            audit('dsh-mode-watchdog-supervisor', externalWatchdogState)
          }
        }
        await refreshAdministrator()
        if (v22Runtime) {
          try { v22Snapshot = await v22Runtime.probe(true) } catch (_v22ProbeFailed) { /* capability gaps stay unknown */ }
        }
        try { await refreshMemory(true, []) } catch (_memoryRefreshFailed) { /* memory gaps stay unknown */ }
        // Process enumeration can be slow or blocked; never hold a mode change
        // behind it. The system snapshot above is already real, and this
        // background refresh fills the Top-N process panel when rows arrive.
        void refreshMemory(true).catch(() => {})
        const wasRecoveryPending = recoveryPending
        const recovered = await replayJournal()
        recoveryPending = false
        state.mode = wasRecoveryPending ? 'standard' : state.mode
        process.env.JIAOSHOUJIA_MODE = state.mode
        if (recovered.ok && state.phase !== 'degraded') state.phase = 'idle'
        if (!recovered.ok) {
          state.mode = 'standard'
          process.env.JIAOSHOUJIA_MODE = 'standard'
          state.phase = 'degraded'
          state.lastError = 'recovery-incomplete'
        } else if (state.lastError === 'recovery-incomplete') state.lastError = null
        // One-time train setup runs after recovery is settled and before the
        // first status() is served, so a train never reports on a half-recovered
        // journal.
        await trainRuntime.initialize(trainContext())
        initialized = true
        persist()
        audit('dsh-mode-recovery', recovered)
        return status()
      } catch (error) {
        state.mode = 'standard'
        process.env.JIAOSHOUJIA_MODE = 'standard'
        state.phase = 'degraded'
        state.lastError = error?.code ?? 'recovery-failed'
        initialized = true
        persist()
        audit('dsh-mode-recovery', { ok: false, error: state.lastError })
        return status()
      } finally { initializing = null }
    })()
    return initializing
  }

  function startLagMonitor() {
    const startedAt = Date.now()
    let last = startedAt
    let maxLagMs = 0
    const timer = setInterval(() => {
      const now = Date.now()
      maxLagMs = Math.max(maxLagMs, now - last - 100)
      last = now
    }, 100)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      return { maxLagMs: Math.max(0, maxLagMs), elapsedMs: Date.now() - startedAt }
    }
  }

  /**
   * v2.3 explicit whitelist: only applications the user checked, identified by
   * image + executable path hash, may leave the process table as freeze
   * candidates. A missing selection is a deny, never an implicit "all apps".
   */
  function selectSelectedExternalCandidates(rows, options = {}) {
    const shaped = (Array.isArray(rows) ? rows : []).map(row => shapeFreezeRow(row, platform))
    const selectedKeys = freezeSelections.map(selectionKey)
    const neverFreezeKeys = freezeSelections.filter(item => item.neverFreeze === true).map(selectionKey)
    const dependencyPids = [...protectedAncestors(shaped, process.pid)]
    const enumeration = enumerateCandidates(shaped, {
      selectedKeys,
      neverFreezeKeys,
      selfPids: [process.pid],
      dependencyPids,
      securityImages: [...HARD_PROTECTED_IMAGES],
      foregroundPid: options.foregroundPid,
    })
    const candidates = []
    const denied = []
    for (const row of enumeration.selectable) {
      const key = selectionKey({ image: row.image, pathHash: row.pathHash })
      const selection = freezeSelections.find(item => selectionKey(item) === key)
      const verdict = freezePolicy.evaluate({ action: 'freeze', selection, caller: 'main' })
      if (verdict.allowed) candidates.push({ ...row, reason: 'selected-freeze' })
      else denied.push({ pid: row.pid, image: row.image, reason: verdict.reason })
    }
    lastFreezeExcluded = [...enumeration.excluded, ...denied].slice(0, 100)
    return candidates
  }

  async function probeShellResponsiveness() {
    if (!supported || platform !== 'win32') return null
    try {
      const rows = await readRows()
      for (const image of ['explorer.exe', 'dwm.exe']) {
        const row = rows.find(item => normalizeImage(item?.name) === image)
        if (!row) continue
        const result = await runHelper('responsive', [row.pid], { timeout: 3000 })
        if (result.responding === false) return `auto-rollback:${image.replace('.exe', '')}-unresponsive`
      }
      return null
    } catch {
      // A failed probe must not fake a rollback; the journal already makes the
      // operation recoverable and the next status poll surfaces the error.
      return null
    }
  }

  async function rollbackToStandard(reason, operationId, extra = {}) {
    traceRegistry.close(operationId, { ok: false, reason })
    let compensation = { ok: true, resumed: [] }
    let cpuRestore = { ok: true }
    if (cpuSetApplied?.applied && v22Runtime) {
      try {
        cpuRestore = await v22Runtime.restoreCpuSet()
        cpuSetApplied = { ...cpuRestore, applied: false }
      } catch (error) {
        cpuRestore = { ok: false, error: error?.code ?? 'cpu-set-restore-failed' }
      }
    }
    const beforeFreezeCount = (() => { try { return suspendedCount(loadJournal()) } catch { return 0 } })()
    try { compensation = await replayJournal() } catch (error) { compensation = { ok: false, error: error?.code ?? 'recovery-failed' } }
    const afterFreezeCount = (() => { try { return suspendedCount(loadJournal()) } catch { return 0 } })()
    lastUnselectedExecutions = unselectedExecutions(
      freezeSelections.map(selectionKey),
      lastCandidates.filter(item => item.reason === 'selected-freeze'),
    )
    lastFreezeClosure = evaluateFreezeClosure({
      supportedFreezes: beforeFreezeCount,
      recovered: Math.max(0, beforeFreezeCount - afterFreezeCount),
      unselectedExecutions: lastUnselectedExecutions,
      forgedRequests: 0,
      forgedRejected: 0,
      unrecovered: afterFreezeCount > 0 ? [{ remaining: afterFreezeCount }] : [],
    })
    state.mode = 'standard'
    process.env.JIAOSHOUJIA_MODE = 'standard'
    state.phase = compensation.ok && cpuRestore.ok ? 'idle' : 'degraded'
    state.lastError = compensation.ok && cpuRestore.ok ? reason : `${reason}-compensation-incomplete`
    // A rollback is a resume: workers must be told, and the queue must not stay
    // paused because an operation failed halfway through.
    let workerResume = null
    try { workerResume = await resumeWorkers(operationId, `rollback:${reason}`) } catch (error) { workerResume = { ok: false, code: error?.code ?? 'worker-resume-failed' } }
    recoveryPending = !compensation.ok || !cpuRestore.ok
    lastSuspendedCount = suspendedCount(loadJournal())
    progress.rollback = reason
    progress.phase = 'idle'
    persist()
    audit('dsh-mode-rollback', { reason, operationId, compensation, cpuRestore, workerResume, ...extra })
    return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: reason, compensation, cpuRestore, workerResume, ...extra }
  }

  /**
   * Undo the last committed non-standard mode inside the 10 second window.
   * It is a normal operation (queued behind any in-flight one), not a magic
   * rollback: the same preflight, journal and compensation rules apply.
   */
  async function undoLast() {
    if (busy) return { ...status(), ok: false, error: 'operation-in-progress' }
    if (!lastCommitted) return { ...status(), ok: false, error: 'nothing-to-undo' }
    const expired = Date.now() - lastCommitted.at > undoWindowMs
    const target = lastCommitted
    if (expired) {
      lastCommitted = null
      return { ...status(), ok: false, error: 'undo-expired', undoOf: target.operationId }
    }
    lastCommitted = null
    const accepted = await beginMode({ mode: 'standard', requestId: `undo-${target.operationId}` })
    return { ...accepted, undoOf: target.operationId }
  }

  async function cancel() {
    // Queued intents die with the cancellation; otherwise a cancel would be
    // followed by the very operation the user just refused.
    if (pendingQueue.length > 0) {
      audit('dsh-mode-queue-cleared', { dropped: pendingQueue.length })
      pendingQueue.length = 0
    }
    if (!busy) return { ...status(), ok: false, error: 'no-operation' }
    cancelRequested = true
    progress.cancelled = true
    return { ...status(), ok: true, cancelling: true }
  }

  async function applyDshPriorities(rows, operationId) {
    const journal = loadJournal()
    const candidates = platform === 'darwin'
      ? selectDarwinDshPriorityCandidates(rows)
      : selectDshPriorityCandidates(rows)
    const prioritized = []
    for (const candidate of candidates) {
      const entry = {
        pid: Number(candidate.pid), startTicks: String(candidate.createdAt), image: normalizeImage(candidate.name),
        phase: 'planned', operationId, suspendedAt: '', reason: 'dsh-priority-host',
        action: 'priority', originalPriority: null,
      }
      journal.entries.push(entry)
      saveJournal(journal)
      try {
        // Darwin accepts a policy label; Windows keeps its priority-class value.
        const requested = platform === 'darwin' ? 'above-normal' : 32768
        const applied = await runHelper('priority', [entry.pid, entry.startTicks, entry.image, requested])
        entry.originalPriority = Number(applied.originalPriority)
        entry.phase = 'applied'
        entry.suspendedAt = nowIso()
        saveJournal(journal)
        prioritized.push({ pid: entry.pid, image: entry.image, originalPriority: entry.originalPriority, priority: applied.priority ?? requested, elevated: applied.elevated !== false })
      } catch (error) {
        return { ok: false, failed: { pid: entry.pid, error: error?.code ?? 'priority-failed' }, prioritized }
      }
    }
    return { ok: true, prioritized }
  }

  async function applyCandidates(candidates, operationId, hooks = {}) {
    const journal = loadJournal()
    const timings = []
    const skipped = []
    let done = 0
    for (const candidate of candidates) {
      if (hooks.shouldCancel?.()) {
        lastSuspendedCount = suspendedCount(journal)
        return { ok: false, cancelled: true, suspended: suspendedCount(journal), done, timings, skipped }
      }
      const entry = {
        pid: Number(candidate.pid), startTicks: String(candidate.createdAt), image: normalizeImage(candidate.name),
        phase: 'planned', operationId, suspendedAt: '', reason: String(candidate.reason ?? ''),
        action: 'suspend', originalPriority: null,
      }
      journal.entries.push(entry)
      saveJournal(journal)
      const startedAt = performance.now()
      // v2.3.6: identity is checked immediately before the native action for
      // explicitly selected external applications. A recycled PID or replaced
      // executable is recorded and skipped.
      if (candidate.pathHash) {
        let live = null
        try {
          const inspected = await runHelper('inspect', [entry.pid])
          live = { pid: Number(inspected.pid ?? entry.pid), startTicks: String(inspected.startTicks ?? ''), image: String(inspected.image ?? '') }
        } catch (inspectError) {
          if (inspectError?.code !== 'process-not-found') {
            journal.entries = journal.entries.filter(item => item !== entry)
            saveJournal(journal)
            return { ok: false, failed: { pid: entry.pid, error: inspectError?.code ?? 'inspect-failed' }, done, timings, skipped }
          }
        }
        const rechecked = recheckTarget({ entry, live, platform })
        if (!rechecked.ok) {
          journal.entries = journal.entries.filter(item => item !== entry)
          saveJournal(journal)
          skipped.push({ pid: entry.pid, code: rechecked.code, action: classifyMismatch(rechecked.code).action })
          continue
        }
      }
      try {
        await runHelper('suspend', [entry.pid, entry.startTicks, entry.image, 'trim'])
        timings.push({ pid: entry.pid, action: 'suspend', ok: true, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 })
        entry.phase = 'suspended'
        entry.suspendedAt = nowIso()
        saveJournal(journal)
        done += 1
        hooks.onProgress?.(done, candidates.length)
        if (hooks.shouldCancel?.()) {
          lastSuspendedCount = suspendedCount(journal)
          return { ok: false, cancelled: true, suspended: suspendedCount(journal), done, timings, skipped }
        }
        const rollbackReason = await hooks.checkRollback?.()
        if (rollbackReason) {
          lastSuspendedCount = suspendedCount(journal)
          return { ok: false, rollback: rollbackReason, suspended: suspendedCount(journal), done, skipped }
        }
      } catch (error) {
        // A timeout is ambiguous: retain the planned entry so recovery performs
        // an identity-checked resume even if the native call actually landed.
        timings.push({ pid: entry.pid, action: 'suspend', ok: false, durationMs: Math.round((performance.now() - startedAt) * 100) / 100, error: error?.code ?? 'suspend-failed' })
        lastSuspendedCount = suspendedCount(journal)
        return { ok: false, failed: { pid: entry.pid, error: error?.code ?? 'suspend-failed' }, done, timings, skipped }
      }
    }
    lastSuspendedCount = suspendedCount(journal)
    return { ok: true, suspended: suspendedCount(journal), done, timings, skipped }
  }

  /**
   * All request checks live here so the blocking (`setMode`) and accepting
   * (`beginMode`) entry points cannot drift apart. Returns a failure response
   * or null when the request may be reserved.
   */
  async function preflight(target, options = {}) {
    if (!DSH_MODES.includes(target)) return { ...status(), ok: false, error: 'invalid-mode' }
    if (platform !== 'win32' && platform !== 'darwin') return { ...status(), ok: false, error: 'unsupported-platform' }
    if (role !== 'mother') return { ...status(), ok: false, error: 'mother-only' }
    if (!supported) return { ...status(), ok: false, error: 'helper-unavailable' }
    if (busy && options.allowBusy !== true) return { ...status(), ok: false, error: 'operation-in-progress' }
    // Phase 0: performance is self-only and must never trigger UAC. Hibernate
    // still suspends managed external workloads, so it keeps the Windows
    // administrator preflight. The check runs before busy/persist so a rejected
    // request never degrades the state machine.
    if (platform === 'win32' && target === 'hibernate') {
      try {
        const administrator = await withTimeout(refreshAdministrator(), stageTimeouts.preflight, 'accepted-timeout')
        if (!administrator) return { ...status(), ok: false, error: 'administrator-required' }
      } catch (error) {
        return { ...status(), ok: false, error: error?.code ?? 'administrator-check-failed' }
      }
    }
    return null
  }

  /**
   * Reserve the single in-flight operation slot. Synchronous on purpose: the
   * busy flag and the persisted operationId must change in the same tick so two
   * concurrent accepts cannot both win.
   */
  function reserveOperation(target, fixedOperationId = '') {
    if (busy) return null
    busy = true
    cancelRequested = false
    const operationId = fixedOperationId || randomUUID()
    state.operationId = operationId
    state.pendingMode = target
    state.phase = 'applying'
    state.lastError = null
    resetProgress(target)
    progress.operationId = operationId
    progress.phase = 'applying'
    stage = 'applying'
    persist()
    emitProgress()
    return operationId
  }

  async function executeOperation(target, operationId) {
    const stopLag = startLagMonitor()
    traceRegistry.record(operationId, 'executing', { target })
    try {
      stage = 'recovering'
      await initialize()
      watchdog.beat({ token: watchdogSecret })
      if (!watchdogTimer) {
        watchdogTimer = setInterval(() => { watchdog.beat({ token: watchdogSecret }) }, watchdog.heartbeatMs)
        watchdogTimer.unref?.()
      }
      if (state.lastError === 'journal-unreadable' || state.lastError === 'state-unreadable') throw errorFrom(state.lastError)
      // Windows 的休眠/性能需要管理员；macOS 的 SIGSTOP 与 best-effort nice
      // 对同用户进程无需 root，不能因为非管理员就直接拒绝。
      // The Windows administrator preflight runs before busy/persist so a
      // non-elevated request never degrades the state machine.
      const restored = await replayJournal()
      if (!restored.ok) throw errorFrom('previous-mode-restore-failed', JSON.stringify(restored.failed), { restored })
      stage = 'preparing'
      lastSuspendedCount = 0
      lastCandidates = []
      const modeBefore = state.mode
      let stopped = null
      let workerPause = null
      let prioritized = { ok: true, prioritized: [] }
      let applied = { ok: true, suspended: 0, timings: [] }
      if (target === 'hibernate' && platform === 'win32') {
        // v2.6: cooperative pause first. Workers that answer are left running in
        // their paused state and excluded from the legacy suspend set.
        workerPause = await pauseWorkers(operationId)
        stopped = await stopManagedWorkloads()
        if (stopped?.ok !== true) throw errorFrom(stopped?.error ?? 'managed-workload-stop-failed', stopped?.detail ?? '', { stopped })
      }
      if (cancelRequested) return await rollbackToStandard('cancelled', operationId, { stopped })
      let selfApplied = null
      if (target !== 'standard') {
        if (target === 'performance' && selfOptimizer) {
          // Phase 0 Turbo Lite: only this process is raised and EcoQoS is
          // disabled. There is no scan, no candidate selection and no external
          // suspend call in this branch.
          stage = 'applying'
          if (cancelRequested) return await rollbackToStandard('cancelled', operationId, { stopped })
          selfApplied = await selfOptimizer.apply('performance')
          if (!selfApplied.ok) throw errorFrom('self-optimize-failed', JSON.stringify(selfApplied), { selfApplied })
          if (v22Runtime) {
            v22Snapshot = await v22Runtime.probe(true)
            const cpuPlan = selectPerformanceCpuSets({ cpus: v22Snapshot?.cpuTopology ?? [] })
            if (cpuPlan.ok) {
              const cpuApplied = await v22Runtime.applyCpuSet(cpuPlan.cpuIds)
              cpuSetApplied = { ...cpuApplied, applied: true }
              if (!cpuApplied.ok || !cpuApplied.verified) {
                throw errorFrom('cpu-set-apply-failed', JSON.stringify(cpuApplied), { cpuApplied })
              }
            } else {
              cpuSetApplied = { ok: false, applied: false, code: cpuPlan.code, reason: cpuPlan.reason }
            }
          }
          applied = { ok: true, suspended: 0, timings: [], self: selfApplied, cpuSet: cpuSetApplied }
          lastCandidates = []
          progress.total = 0
        } else {
          stage = 'scanning'
          const rows = await withTimeout(readRows(), stageTimeouts.execution, 'execution-timeout')
          stage = 'applying'
          // v2.1.5/v2.1.9: a cancel that lands during the scan must stop before
          // any batch starts, even when the scan produced zero candidates.
          if (cancelRequested) return await rollbackToStandard('cancelled', operationId, { stopped })
          if (target === 'performance') {
            prioritized = await applyDshPriorities(rows, operationId)
            if (!prioritized.ok) throw errorFrom('dsh-priority-failed', JSON.stringify(prioritized.failed), { prioritized })
          }
          const cooperativePids = new Set((workerPause?.paused ?? []).map(item => Number(item.pid)))
          const managedHibernate = platform === 'win32'
            ? selectHibernateCandidates(rows, { managedProfiles: stopped?.managedProfiles ?? [] })
              .filter(row => row.reason === 'remaining-fang-worker')
              .filter(row => !cooperativePids.has(Number(row.pid)))
            : []
          let selectedExternal = []
          if (platform === 'win32') {
            lastFreezeStrategy = selectFreezeStrategy({
              build: Number(String(os.release()).split('.')[2] ?? 0),
              stateObjectSupported: false,
              walReady: true,
              watchdogReady: watchdog.check().alive,
            })
            if (lastFreezeStrategy.ok) {
              selectedExternal = selectSelectedExternalCandidates(rows, {})
            } else {
              lastFreezeExcluded = [{ pid: null, image: null, reason: lastFreezeStrategy.code }]
            }
          } else {
            lastFreezeStrategy = { ok: true, strategy: 'darwin-sigstop', code: null }
          }
          const byPid = new Map()
          for (const row of [...managedHibernate, ...selectedExternal]) byPid.set(Number(row.pid), row)
          let candidates
          if (target === 'performance') {
            candidates = platform === 'darwin'
              ? selectDarwinPerformanceCandidates(rows)
              : selectPerformanceCandidates(rows, { thresholdMB, include, exclude, systemAllowlist })
          } else {
            candidates = platform === 'darwin'
              ? selectDarwinHibernateCandidates(rows, { managedProfiles: stopped?.managedProfiles ?? [] })
              : [...byPid.values()]
          }
          lastCandidates = candidates.map(row => ({ pid: row.pid, image: row.name, pathHash: row.pathHash ?? null, workingSetMB: row.workingSetMB, reason: row.reason }))
          progress.total = candidates.length
          let probes = 0
          applied = await applyCandidates(candidates, operationId, {
            shouldCancel: () => cancelRequested,
            onProgress: (done, total) => { progress.done = done; progress.total = total; emitProgress() },
            checkRollback: async () => {
              // Explorer is the user's shell: if it stops pumping messages the
              // desktop itself is at risk, so probe it a few times rather than
              // after every single suspend.
              probes += 1
              if (probes % 3 !== 0) return null
              return await probeShellResponsiveness()
            },
          })
          lastUnselectedExecutions = unselectedExecutions(
            freezeSelections.map(selectionKey),
            lastCandidates.filter(item => item.reason === 'selected-freeze'),
          )
        }
        const lag = stopLag()
        progress.maxLagMs = Math.round(lag.maxLagMs)
        if (applied.ok && lag.maxLagMs > EVENT_LOOP_LAG_LIMIT_MS) {
          return await rollbackToStandard('auto-rollback:event-loop-lag', operationId, { lagMs: Math.round(lag.maxLagMs), stopped })
        }
        if (applied.ok && target === 'performance') {
          const shellProblem = await probeShellResponsiveness()
          if (shellProblem) return await rollbackToStandard(shellProblem, operationId, { stopped })
        }
        if (!applied.ok && applied.rollback) {
          return await rollbackToStandard(applied.rollback, operationId, { stopped, applied })
        }
        if (!applied.ok && applied.cancelled) {
          return await rollbackToStandard('cancelled', operationId, { stopped, applied })
        }
        if (!applied.ok) {
          const compensation = await replayJournal()
          state.mode = 'standard'
          process.env.JIAOSHOUJIA_MODE = 'standard'
          state.phase = 'degraded'
          state.lastError = 'suspend-failed-compensation-' + (compensation.ok ? 'complete' : 'incomplete')
          recoveryPending = !compensation.ok
          progress.phase = 'idle'
          persist()
          audit('dsh-mode-change', { ok: false, target, operationId, applied, compensation, stopped })
          return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: 'suspend-failed', applied, compensation, stopped }
        }
      }
      if (target === 'standard' && selfOptimizer?.original) {
        stage = 'applying'
        const selfRestored = await selfOptimizer.apply('standard')
        if (!selfRestored.ok) throw errorFrom('self-restore-failed', JSON.stringify(selfRestored), { selfRestored })
      }
      if (target === 'standard' && v22Runtime && cpuSetApplied?.applied) {
        stage = 'applying'
        const cpuRestored = await v22Runtime.restoreCpuSet()
        if (!cpuRestored.ok || !cpuRestored.verified) {
          throw errorFrom('cpu-set-restore-failed', JSON.stringify(cpuRestored), { cpuRestored })
        }
        cpuSetApplied = { ...cpuRestored, applied: false }
      }
      stopLag()
      // v2.6: leaving hibernate releases the queue only after workers are ready.
      let workerResume = null
      if (target === 'standard' && modeBefore !== 'standard') {
        workerResume = await resumeWorkers(operationId, 'standard-commit')
      }
      if (target === 'hibernate') {
        if (workerPause?.ok === true && (workerPause.paused ?? []).length > 0) hibernateSession.enter('paused')
        startHibernateHeartbeat()
        hibernateClosure.record('win32', '进入休眠', 'pass', { operationId, workerPause })
      }
      state.mode = target
      process.env.JIAOSHOUJIA_MODE = target
      state.phase = 'idle'
      state.lastError = null
      recoveryPending = false
      recordCommit(target, operationId)
      // Notify the trains only after the commit is durable: a train must never
      // observe a mode that the journal has not accepted yet.
      trainRuntime.modeChanged(target, trainContext())
      stage = 'done'
      progress.phase = 'idle'
      progress.done = progress.total
      persist()
      traceRegistry.close(operationId, { ok: true, target })
      const result = { ...status(), phase: state.phase, pendingMode: null, ok: true, stopped, prioritized, applied, workerPause, workerResume }
      audit('dsh-mode-change', { ok: true, target, operationId, stopped, applied, workerPause, workerResume, progress: { ...progress } })
      return result
    } catch (error) {
      stopLag()
      if (error?.code === 'cancelled') return await rollbackToStandard('cancelled', operationId)
      let compensation = { ok: true, resumed: [] }
      if (cpuSetApplied?.applied && v22Runtime) {
        let cpuRestored
        try { cpuRestored = await v22Runtime.restoreCpuSet() } catch (_cpuRestoreFailed) { /* the journal replay below is the primary compensation */ }
        if (cpuRestored !== undefined) cpuSetApplied = { ...cpuRestored, applied: false }
      }
      try { compensation = await replayJournal() } catch (replayError) { compensation = { ok: false, error: replayError?.code ?? 'recovery-failed' } }
      let workerResume = null
      try { workerResume = await resumeWorkers(operationId, 'failure-compensation') } catch (error) { workerResume = { ok: false, code: error?.code ?? 'worker-resume-failed' } }
      state.mode = 'standard'
      process.env.JIAOSHOUJIA_MODE = 'standard'
      state.phase = 'degraded'
      state.lastError = error?.code ?? 'mode-change-failed'
      recoveryPending = !compensation.ok
      progress.phase = 'idle'
      persist()
      traceRegistry.close(operationId, { ok: false, target, error: state.lastError })
      audit('dsh-mode-change', { ok: false, target, operationId, error: state.lastError, compensation, workerResume })
      return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: state.lastError, detail: String(error?.message ?? error), compensation, workerResume }
    } finally {
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null }
      busy = false
      state.pendingMode = null
      stage = state.phase === 'degraded' ? 'degraded' : 'idle'
      try { persist() } catch (_persistFailed) { /* status already records a failed operation */ }
      // One terminal event per operation, even on rollback/cancel. The snapshot
      // in status() stays authoritative if a listener missed this.
      emitProgress()
    }
  }

  /**
   * Legacy blocking entry point: validates, runs to completion and returns the
   * final status. Kept for the startup path and for callers that genuinely need
   * the terminal result.
   */
  async function setMode(target) {
    const rejection = await preflight(target)
    if (rejection) return rejection
    const operationId = reserveOperation(target)
    if (!operationId) return { ...status(), ok: false, error: 'operation-in-progress' }
    traceRegistry.open(operationId, target)
    traceRegistry.record(operationId, 'accepted', { source: 'setMode' })
    return await executeOperation(target, operationId)
  }

  /**
   * v2.1.1 accepting entry point: returns `accepted + operationId` as soon as
   * the request is legal, then executes asynchronously. The acknowledgement is
   * never a success claim; callers must poll status or await the operation.
   */
  /**
   * Start the next queued intent if the slot is free. Called after every
   * terminal state so a queued request can never be stranded by an early
   * return inside executeOperation.
   */
  function drainQueue() {
    if (busy || pendingQueue.length === 0) return
    const next = pendingQueue.shift()
    const operationId = reserveOperation(next.mode, next.operationId)
    if (!operationId) {
      pendingQueue.unshift(next)
      return
    }
    audit('dsh-mode-queue-start', { operationId, requestId: next.requestId, remaining: pendingQueue.length })
    void executeOperation(next.mode, operationId).then(
      () => drainQueue(),
      () => drainQueue(),
    )
  }

  async function beginMode(payload) {
    const parsed = parseModeIntent(payload)
    if (!parsed.ok) {
      audit('dsh-mode-begin-rejected', { code: parsed.code, issues: parsed.issues })
      return { ...status(), ok: false, accepted: false, error: parsed.code, issues: parsed.issues }
    }
    const prior = requestLedger.get(parsed.intent.requestId)
    if (prior) {
      if (prior.mode !== parsed.intent.mode) {
        audit('dsh-mode-request-conflict', { requestId: parsed.intent.requestId, priorMode: prior.mode, mode: parsed.intent.mode })
        return { ...status(), ok: false, accepted: false, error: 'request-conflict', requestId: parsed.intent.requestId }
      }
      return {
        ...acceptedEnvelope({ operationId: prior.operationId, requestId: parsed.intent.requestId, mode: parsed.intent.mode }),
        duplicate: true,
        phase: status().phase,
      }
    }
    // `allowBusy` lets a deliberate second request join the queue instead of
    // being rejected; all other checks still run before acceptance.
    const rejection = await preflight(parsed.intent.mode, { allowBusy: true })
    if (rejection) return { ...rejection, accepted: false }

    const operationId = reserveOperation(parsed.intent.mode)
    if (!operationId) {
      if (pendingQueue.length >= MAX_PENDING_QUEUE) {
        return { ...status(), ok: false, accepted: false, error: 'queue-full' }
      }
      const queuedId = randomUUID()
      pendingQueue.push({ operationId: queuedId, mode: parsed.intent.mode, requestId: parsed.intent.requestId })
      traceRegistry.open(queuedId, parsed.intent.mode)
      traceRegistry.record(queuedId, 'queued', { position: pendingQueue.length, requestId: parsed.intent.requestId })
      rememberRequest(parsed.intent.requestId, queuedId, parsed.intent.mode)
      audit('dsh-mode-queued', { operationId: queuedId, requestId: parsed.intent.requestId, position: pendingQueue.length })
      return acceptedEnvelope({
        operationId: queuedId,
        requestId: parsed.intent.requestId,
        mode: parsed.intent.mode,
        queued: true,
        position: pendingQueue.length,
      })
    }

    traceRegistry.open(operationId, parsed.intent.mode)
    traceRegistry.record(operationId, 'accepted', { requestId: parsed.intent.requestId })

    void executeOperation(parsed.intent.mode, operationId).then(
      () => drainQueue(),
      () => drainQueue(),
    )
    rememberRequest(parsed.intent.requestId, operationId, parsed.intent.mode)
    return acceptedEnvelope({
      operationId,
      requestId: parsed.intent.requestId,
      mode: parsed.intent.mode,
    })
  }

  async function dispose() {
    if (!supported) return { ok: true }
    await initialize()
    stopHibernateHeartbeat()
    const result = await replayJournal()
    state.mode = 'standard'
    process.env.JIAOSHOUJIA_MODE = 'standard'
    state.phase = result.ok ? 'idle' : 'degraded'
    state.lastError = result.ok ? null : 'shutdown-recovery-incomplete'
    persist()
    try { await workerChannel.stop() } catch (_workerChannelStopFailed) { /* the pipe dies with the process anyway */ }
    trainRuntime.dispose(trainContext())
    try { externalWatchdog.stop() } catch (_watchdogStopFailed) { /* a missing daemon is not a shutdown failure */ }
    watchdogOwnership.release(`main:${process.pid}`)
    return result
  }

  return { status, initialize, setMode, beginMode, cancel, undoLast, dispose, replayJournal, subscribeProgress, setFreezeSelections }
}
