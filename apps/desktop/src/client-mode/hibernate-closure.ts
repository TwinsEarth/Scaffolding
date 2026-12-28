/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.9 dual-platform hibernate closure. The gate stays closed while any
// platform step is NOT_RUN or failed.

export const HIBERNATE_STEPS = ['进入休眠', '退出休眠', '睡眠唤醒', '长任务续跑', 'UI 通信']

export function createHibernateClosure(platforms = ['win32', 'darwin']) {
  const rows = new Map()
  for (const platform of platforms) {
    rows.set(platform, HIBERNATE_STEPS.map(step => ({ step, status: 'NOT_RUN', evidence: null })))
  }
  function entry(platform, step) {
    return (rows.get(platform) ?? []).find(row => row.step === step)
  }
  return {
    record(platform, step, status, evidence = null) {
      const row = entry(platform, step)
      if (!row) return { ok: false, code: 'unknown-cell', platform, step }
      if (!['pass', 'fail', 'NOT_RUN'].includes(status)) return { ok: false, code: 'invalid-status' }
      row.status = status
      row.evidence = evidence
      return { ok: true }
    },
    closure() {
      const gaps = []
      for (const [platform, steps] of rows) {
        for (const row of steps) if (row.status !== 'pass') gaps.push({ platform, step: row.step, status: row.status })
      }
      return { closed: gaps.length === 0, gaps, platforms: [...rows.keys()] }
    },
    render() {
      const lines = []
      for (const [platform, steps] of rows) {
        lines.push(`[${platform}]`)
        for (const row of steps) lines.push(`  ${row.step}: ${row.status}`)
      }
      return lines.join('\n')
    },
  }
}
