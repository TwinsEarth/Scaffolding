/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.9 production closure. Aggregates the nine trains, keeps every gap, and
// states explicitly that nothing has been released.

export const TRAINS = Object.freeze([
  'v2.1 事务状态机与 UI 反馈闭环',
  'v2.2 Windows 自身优化与能力适配',
  'v2.3 白名单冻结与 Broker 安全硬化',
  'v2.4 Watchdog 与崩溃/断电恢复',
  'v2.5 内存预算与工作集治理',
  'v2.6 休眠与 Weng/Fang 协同',
  'v2.7 可观测性与性能证据',
  'v2.8 高级资源编排与受控策略',
  'v2.9 生产化与 LTS 收口',
])

export function createProductionClosure() {
  const state = new Map(TRAINS.map(train => [train, { train, source: false, tests: false, realRun: false }]))
  return {
    record(train, field, value = true) {
      const row = state.get(train)
      if (!row) return { ok: false, code: 'unknown-train' }
      if (!['source', 'tests', 'realRun'].includes(field)) return { ok: false, code: 'unknown-field' }
      row[field] = value === true
      return { ok: true }
    },
    closure() {
      const rows = [...state.values()]
      const gaps = []
      for (const row of rows) {
        for (const field of ['source', 'tests', 'realRun']) {
          if (!row[field]) gaps.push({ train: row.train, field })
        }
      }
      return {
        closed: gaps.length === 0,
        gaps,
        released: false,
        releaseNote: '未发布；等待用户通知后再执行发布',
      }
    },
    render() {
      return [...state.values()]
        .map(row => `${row.train}: source=${row.source} tests=${row.tests} realRun=${row.realRun}`)
        .join('\n')
    },
  }
}
