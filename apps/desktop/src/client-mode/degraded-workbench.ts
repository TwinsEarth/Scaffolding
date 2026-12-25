/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.8 degraded recovery workbench. Residual items are visible, retries are
// keyed and bounded, and there is no loop that retries forever.

export const MAX_WORKBENCH_ATTEMPTS = 3

export function createDegradedWorkbench(options = {}) {
  const now = options.now ?? Date.now
  const items = new Map()
  const results = new Map()

  return {
    setItems(list) {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id) continue
        items.set(String(item.id), {
          id: String(item.id),
          reason: String(item.reason ?? 'unknown'),
          attempts: Number(item.attempts ?? 0),
          status: item.status ?? 'pending',
        })
      }
    },
    list() { return [...items.values()].map(item => ({ ...item })) },
    pending() { return this.list().filter(item => item.status !== 'recovered') },

    async retry(id, fn) {
      const key = String(id)
      const item = items.get(key)
      if (!item) return { ok: false, code: 'unknown-item' }
      if (results.has(key)) return { ...results.get(key), cached: true }
      if (item.attempts >= MAX_WORKBENCH_ATTEMPTS) {
        item.status = 'manual-intervention'
        return { ok: false, code: 'manual-intervention', id: key, attempts: item.attempts }
      }
      item.attempts += 1
      try {
        await fn(key)
        item.status = 'recovered'
        const result = { ok: true, id: key, attempts: item.attempts }
        results.set(key, result)
        return result
      } catch (error) {
        item.status = item.attempts >= MAX_WORKBENCH_ATTEMPTS ? 'manual-intervention' : 'pending'
        return { ok: false, code: 'retry-failed', id: key, attempts: item.attempts, detail: String(error?.message ?? error) }
      }
    },

    async recoverAll(fn) {
      const ids = this.pending().map(item => item.id)
      const outcomes = []
      for (const id of ids) outcomes.push(await this.retry(id, fn))
      return { ok: outcomes.every(outcome => outcome.ok), outcomes }
    },

    exportEvidence() {
      return {
        generatedAt: new Date(now()).toISOString(),
        items: this.list(),
        note: '未恢复项保留原始原因与尝试次数，供人工处理',
      }
    },
  }
}
