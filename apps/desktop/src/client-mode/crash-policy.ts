/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.4 main-process crash vs renderer crash. They are different failures:
// a dead renderer must not trigger systemic mode changes.

export function classifyCrash(input = {}) {
  const kind = input.kind
  if (kind === 'renderer') {
    return {
      ok: true,
      kind,
      actions: ['reload-window', 'preserve-mode', 'preserve-external-state'],
      restoreExternal: false,
      systemic: false,
      reason: 'ui-only-failure',
    }
  }
  if (kind === 'main') {
    return {
      ok: true,
      kind,
      actions: ['hand-recovery-to-watchdog', 'restore-external', 'keep-self-optimization'],
      restoreExternal: true,
      systemic: true,
      reason: 'mode-manager-lost',
    }
  }
  return { ok: false, code: 'unknown-crash-kind', systemic: false, restoreExternal: false }
}

export function describeCrashPolicy(policy) {
  if (!policy?.ok) return '未知崩溃类型，不做系统级动作'
  return policy.systemic ? '主进程崩溃：外部恢复交给 Watchdog，自身优化保留' : 'UI 崩溃：只重载界面，不触碰外部状态'
}
