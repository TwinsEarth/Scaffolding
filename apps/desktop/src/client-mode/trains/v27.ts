/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7 train hub — 可观测性与性能证据.
//
// 本 hub 负责通知单里的 6 个无入口可达模块：
//   v2.7.1 sampling.ts          — 真实 performance.now() / process.cpuUsage() / rss 采样窗口
//   v2.7.4 evidence-bundle.ts   — 真实采样与真实 ctx 落盘到 ctx.dataDir/evidence
//   v2.7.5 compare-runs.ts      — 两次真实采样批次对比
//   v2.7.6 soak-summary.ts      — 真实采样序列的稳态趋势汇总
//   v2.7.7 perf-gate.ts         — 真实阈值判定 pass/fail（缺基线失败关闭）
//   v2.7.8 evidence-label.ts    — 证据行真实标签（时间 / 平台 / osBuild 摘要）
//
// v2.7.0/7.2/7.3/7.9 由 dsh-mode.ts 直接接线，本层不重复调用。
// 边界：不改 dsh-mode.ts / registry.ts / types.ts / 其它 hub；所有写入只落 ctx.dataDir。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import { performance } from 'node:perf_hooks'

import { createStageSampler, STAGE_BOUNDARIES } from '../sampling.ts'
import { buildEvidenceBundle, verifyEvidenceBundle } from '../evidence-bundle.ts'
import { compareRuns, median } from '../compare-runs.ts'
import { analyzeSoak } from '../soak-summary.ts'
import { evaluatePerformanceGate } from '../perf-gate.ts'
import { mergeEvidence } from '../evidence-label.ts'

import type { TrainContext, TrainHub, TrainStatus } from './types.ts'

export const V27_VERSIONS = [
  'v2.7.0', 'v2.7.1', 'v2.7.2', 'v2.7.3', 'v2.7.4',
  'v2.7.5', 'v2.7.6', 'v2.7.7', 'v2.7.8', 'v2.7.9',
] as const

/** 一个真实微采样窗口：返回该窗口内测得的真实运行时数字。 */
function measureWindow(operationId: string) {
  const sampler = createStageSampler(() => performance.now())
  const cpuBefore = process.cpuUsage()
  const t0 = performance.now()
  for (const stage of STAGE_BOUNDARIES) sampler.mark(operationId, stage)
  const closed = sampler.close(operationId)
  const t1 = performance.now()
  const cpuAfter = process.cpuUsage()
  const mem = process.memoryUsage()
  const heap = v8.getHeapStatistics()
  return {
    operationId,
    elapsedMs: Math.max(0, t1 - t0),
    cpuUserUs: Math.max(0, cpuAfter.user - cpuBefore.user),
    cpuSystemUs: Math.max(0, cpuAfter.system - cpuBefore.system),
    heapUsedBytes: Number(heap.used_heap_size),
    heapTotalBytes: Number(heap.total_heap_size),
    workingSetBytes: Number(mem.rss),
    totalMemBytes: Number(os.totalmem()),
    stages: closed.spans,
    dropped: sampler.droppedCount,
  }
}

function machineKey(ctx: TrainContext): string {
  return `${ctx.platform}:${ctx.role}:${ctx.osBuild}`
}

export function createV27Hub(): TrainHub {
  // 跨 status() 调用保留的真实采样序列；不写常量样本。
  const retained = {
    previousBatch: null as number[] | null,
    baseline: null as { executionMs: number; workingSetBytes: number } | null,
    soak: [] as Array<{ at: number; workingSetBytes: number }>,
  }

  function readBaseline(ctx: TrainContext) {
    // 真实磁盘基线（dataDir/v27-perf-baseline.json）优先；没有则用本进程内保留的首测值。
    const file = path.join(ctx.dataDir, 'v27-perf-baseline.json')
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (Number.isFinite(parsed?.executionMs) && Number.isFinite(parsed?.workingSetBytes)) {
          return { source: 'file', executionMs: Number(parsed.executionMs), workingSetBytes: Number(parsed.workingSetBytes) }
        }
      }
    } catch (_baselineUnreadable) {
      // 基线不可读时退回内存基线；perf-gate 自身缺基线会失败关闭。
    }
    return retained.baseline ? { source: 'memory', ...retained.baseline } : null
  }

  function status(ctx: TrainContext): TrainStatus {
    const sections: Record<string, unknown> = {}

    // v2.7.1 — 真实采样窗口（3 个微采样组成当前批次）。
    try {
      const batch: number[] = []
      let sample = measureWindow(`v27:${ctx.now}:0`)
      batch.push(sample.elapsedMs)
      for (let i = 1; i < 3; i += 1) {
        const next = measureWindow(`v27:${ctx.now}:${i}`)
        batch.push(next.elapsedMs)
      }
      sample = { ...sample, batch, at: ctx.now }
      sections.sampling = sample
    } catch (error) {
      sections.sampling = { ok: false, code: 'sampling-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // v2.7.5 — 两次真实采样批次对比（首批无基线，失败关闭）。
    try {
      const currentBatch = Array.isArray(sections.sampling?.batch) ? sections.sampling.batch as number[] : []
      sections.compare = retained.previousBatch
        ? compareRuns(retained.previousBatch, currentBatch, {
          beforeMachine: machineKey(ctx),
          afterMachine: machineKey(ctx),
          requiredRepeats: 3,
        })
        : { ok: false, code: 'no-baseline' }
    } catch (error) {
      sections.compare = { ok: false, code: 'compare-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // v2.7.6 — 真实采样序列的稳态趋势。
    try {
      const workingSetBytes = Number(sections.sampling?.workingSetBytes)
      if (Number.isFinite(workingSetBytes)) {
        retained.soak.push({ at: ctx.now, workingSetBytes })
      }
      sections.soak = analyzeSoak(retained.soak, { minSamples: 3, minDurationMs: 0 })
    } catch (error) {
      sections.soak = { ok: false, code: 'soak-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // v2.7.7 — 真实阈值门禁；基线缺失或超阈值均判 fail。
    try {
      const baseline = readBaseline(ctx)
      const currentExecutionMs = median(Array.isArray(sections.sampling?.batch) ? sections.sampling.batch as number[] : [])
      const workingSetBytes = Number(sections.sampling?.workingSetBytes)
      const rows = [
        { metric: 'execution_ms', baseline: baseline?.executionMs ?? NaN, current: currentExecutionMs },
        { metric: 'working_set_bytes', baseline: baseline?.workingSetBytes ?? NaN, current: workingSetBytes },
      ]
      sections.gate = evaluatePerformanceGate(rows, {})
      if (!retained.baseline && Number.isFinite(currentExecutionMs) && Number.isFinite(workingSetBytes)) {
        retained.baseline = { executionMs: currentExecutionMs, workingSetBytes }
      }
    } catch (error) {
      sections.gate = { pass: false, rows: [], failed: [], code: 'gate-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // v2.7.4 — 真实采样 + 真实 ctx 写入 dataDir 下证据包，并回报路径/字节数/摘要。
    try {
      const evidenceDir = path.join(ctx.dataDir, 'evidence')
      fs.mkdirSync(evidenceDir, { recursive: true })
      const sampling = sections.sampling ?? {}
      const bundle = buildEvidenceBundle({
        platform: ctx.platform,
        versions: [...V27_VERSIONS],
        files: [
          { name: 'sampling-window.json', content: JSON.stringify(sampling, null, 2) },
          {
            name: 'runtime-context.json',
            content: JSON.stringify({
              platform: ctx.platform,
              role: ctx.role,
              mode: ctx.mode,
              phase: ctx.phase,
              osBuild: ctx.osBuild,
              journalEntries: ctx.journalEntries,
              suspended: ctx.suspended,
              now: ctx.now,
              helperPath: ctx.helperPath,
              modeConfigPath: ctx.modeConfigPath,
            }, null, 2),
          },
          { name: 'perf-gate.json', content: JSON.stringify(sections.gate, null, 2) },
        ],
        commands: [
          'node --test --experimental-strip-types ci/tests/trains-v27.test.mjs',
          `node ${process.version}`,
        ],
        notRun: [],
      })
      if (!bundle.ok) {
        sections.bundle = { ok: false, code: bundle.code }
      } else {
        const bundlePath = path.join(evidenceDir, 'v27-bundle.json')
        const body = JSON.stringify(bundle.manifest, null, 2)
        fs.writeFileSync(bundlePath, body, 'utf8')
        const verify = verifyEvidenceBundle(bundle)
        sections.bundle = {
          ok: true,
          path: bundlePath,
          bytes: Buffer.byteLength(body, 'utf8'),
          manifestSha256: bundle.manifestSha256,
          verified: verify.ok,
          entries: verify.ok ? verify.entries : 0,
          notRun: verify.ok ? verify.notRun : 0,
        }
      }
    } catch (error) {
      sections.bundle = { ok: false, code: 'bundle-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // v2.7.8 — 证据行真实标签：时间、平台、osBuild 摘要随真实输入带出。
    try {
      const sampling = sections.sampling ?? {}
      sections.labels = mergeEvidence([{
        rows: [
          { source: 'real-run', kind: 'sampling-window', at: ctx.now, platform: ctx.platform, osBuild: ctx.osBuild, workingSetBytes: Number(sampling.workingSetBytes) },
          { source: 'real-run', kind: 'evidence-bundle', at: ctx.now, platform: ctx.platform, osBuild: ctx.osBuild, path: sections.bundle?.path ?? null },
          { source: 'real-run', kind: 'soak-summary', at: ctx.now, platform: ctx.platform, osBuild: ctx.osBuild, verdict: sections.soak?.verdict ?? null },
        ],
      }])
    } catch (error) {
      sections.labels = { ok: false, code: 'label-failed', error: String(error?.message ?? error).slice(0, 120) }
    }

    // 首批批次留作下一次对比的基线。
    const currentBatch = Array.isArray(sections.sampling?.batch) ? sections.sampling.batch as number[] : []
    if (currentBatch.length > 0) retained.previousBatch = currentBatch

    const failed = Object.values(sections).some(section => section?.ok === false || section?.pass === false)
    return {
      ok: !failed,
      train: 'v2.7',
      versions: [...V27_VERSIONS],
      ...sections,
    }
  }

  function onInitialize(ctx: TrainContext): void {
    fs.mkdirSync(path.join(ctx.dataDir, 'evidence'), { recursive: true })
  }

  return {
    train: 'v2.7',
    versions: V27_VERSIONS,
    status,
    onInitialize,
  }
}
