/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.8 fixed-load performance sampling. A percentage is only produced when a
// comparable baseline exists; otherwise the report carries raw samples and an
// explicit `insufficient-baseline` code.
import os from 'node:os'

export const PERF_LOAD_VERSION = 'weng-perf-load-v1'

export function median(values) {
  const list = values.map(Number).filter(value => Number.isFinite(value)).sort((a, b) => a - b)
  if (list.length === 0) return null
  const middle = Math.floor(list.length / 2)
  return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle]
}

export function machineKey() {
  const cpus = os.cpus()
  return `${os.platform()}-${os.arch()}-${cpus.length}-${cpus[0]?.model ?? 'unknown'}`
}

export function createPerfCollector(options = {}) {
  const {
    now = () => performance.now(),
    readLag = () => null,
    readCpu = () => null,
    readMemory = () => null,
    loadVersion = PERF_LOAD_VERSION,
    machine = machineKey(),
  } = options
  const samples = []

  return {
    record(label = 'sample') {
      const sample = {
        label,
        atMs: now(),
        lagMs: readLag(),
        cpuPercent: readCpu(),
        workingSetMB: readMemory(),
      }
      samples.push(sample)
      return sample
    },

    raw() { return samples.map(sample => ({ ...sample })) },

    summarize(baseline) {
      const context = { loadVersion, machine, repeats: samples.length }
      if (!baseline) {
        return { ok: false, code: 'insufficient-baseline', context, samples: this.raw(), percent: null, deltaMs: null }
      }
      if (baseline.loadVersion !== loadVersion) {
        return { ok: false, code: 'baseline-version-mismatch', context, samples: this.raw(), percent: null, deltaMs: null }
      }
      if (baseline.machine !== machine) {
        return { ok: false, code: 'baseline-machine-mismatch', context, samples: this.raw(), percent: null, deltaMs: null }
      }
      if (Number(baseline.repeats) !== samples.length) {
        return { ok: false, code: 'baseline-repeat-mismatch', context, samples: this.raw(), percent: null, deltaMs: null }
      }
      const currentMedian = median(samples.map(sample => sample.lagMs))
      const baselineMedian = median(baseline.samples.map(sample => sample.lagMs))
      if (currentMedian === null || baselineMedian === null || baselineMedian <= 0) {
        return { ok: false, code: 'baseline-unusable', context, samples: this.raw(), percent: null, deltaMs: null }
      }
      const deltaMs = currentMedian - baselineMedian
      return {
        ok: true,
        context,
        samples: this.raw(),
        baselineMedianMs: baselineMedian,
        currentMedianMs: currentMedian,
        deltaMs,
        percent: Math.round((deltaMs / baselineMedian) * 1000) / 10,
      }
    },
  }
}
