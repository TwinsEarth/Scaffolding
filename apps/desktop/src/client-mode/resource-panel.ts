/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.7 Top-5 resource panel from one snapshot. Working-set reduction is not
// presented as free RAM, and an exited process becomes unknown rather than 0.

export function buildResourcePanel(snapshot, options = {}) {
  const at = snapshot?.at ?? null
  const rows = Array.isArray(snapshot?.processes) ? snapshot.processes : []
  const ranked = rows
    .map(row => ({
      pid: Number(row.pid),
      image: String(row.image ?? ''),
      workingSetBytes: Number.isFinite(row.workingSetBytes) ? row.workingSetBytes : null,
      cpuPercent: Number.isFinite(row.cpuPercent) ? row.cpuPercent : null,
      commitBytes: Number.isFinite(row.commitBytes) ? row.commitBytes : null,
      running: row.running !== false,
    }))
    .sort((a, b) => {
      if (a.workingSetBytes === null && b.workingSetBytes === null) return a.pid - b.pid
      if (a.workingSetBytes === null) return 1
      if (b.workingSetBytes === null) return -1
      return b.workingSetBytes - a.workingSetBytes
    })
    .slice(0, Number(options.limit ?? 5))

  return {
    at,
    rows: ranked,
    unknownCount: ranked.filter(row => row.workingSetBytes === null || row.running === false).length,
    sampledAtConsistent: rows.every(row => row.at === undefined || row.at === at),
  }
}

export function renderResourcePanel(panel) {
  const lines = [`采样时刻：${panel.at ?? 'unknown'}`]
  for (const row of panel.rows) {
    const ws = row.running === false || row.workingSetBytes === null ? 'unknown' : `${(row.workingSetBytes / (1024 ** 3)).toFixed(2)} GiB`
    lines.push(`${row.image || 'unknown'} (${row.pid}): 工作集 ${ws}`)
  }
  lines.push('说明：工作集减少不代表可用物理内存增加。')
  return lines.join('\n')
}
