/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.9 platform matrix closure. Every cell is either backed by evidence or
// explicitly reported as a gap; a missing cell can never be read as a pass.

export const OS_VALUES = ['win10', 'win11']
export const TOPOLOGY_VALUES = ['hybrid', 'homogeneous']
export const ADMIN_VALUES = [true, false]

export function matrixCells() {
  const cells = []
  for (const os of OS_VALUES) {
    for (const topology of TOPOLOGY_VALUES) {
      for (const admin of ADMIN_VALUES) cells.push({ os, topology, admin })
    }
  }
  return cells
}

function cellKey(cell) {
  return `${cell.os}|${cell.topology}|${cell.admin ? 'admin' : 'nonadmin'}`
}

export function evaluateMatrix(evidence) {
  const byKey = new Map()
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (!item) continue
    byKey.set(cellKey(item), {
      ...item,
      status: item.status === 'pass' || item.status === 'fail' ? item.status : 'not-run',
    })
  }
  const cells = matrixCells().map((cell) => {
    const found = byKey.get(cellKey(cell))
    return {
      ...cell,
      status: found?.status ?? 'not-run',
      evidence: found?.evidence ?? null,
    }
  })
  const missing = cells.filter(cell => cell.status === 'not-run')
  const failed = cells.filter(cell => cell.status === 'fail')
  return {
    ok: missing.length === 0 && failed.length === 0,
    cells,
    missing: missing.map(cellKey),
    failed: failed.map(cellKey),
    passed: cells.filter(cell => cell.status === 'pass').length,
    total: cells.length,
  }
}

export function renderMatrix(result) {
  const lines = ['| OS | 拓扑 | 权限 | 结论 | 证据 |', '|---|---|---|---|---|']
  for (const cell of result.cells) {
    let label = 'NOT_RUN'
    if (cell.status === 'pass') label = 'PASS'
    else if (cell.status === 'fail') label = 'FAIL'
    lines.push(`| ${cell.os} | ${cell.topology} | ${cell.admin ? '管理员' : '非管理员'} | ${label} | ${cell.evidence ?? '—'} |`)
  }
  if (result.missing.length > 0) lines.push(`\n缺口：${result.missing.length} 格未执行`)
  if (result.failed.length > 0) lines.push(`失败：${result.failed.join('，')}`)
  return lines.join('\n')
}
