/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-call -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.5 scheduling quota with a token bucket. Bursts are capped, refill is
// monotonic, and a starved class is surfaced instead of silently queued.

export function createQuotaBucket(options = {}) {
  const capacity = Math.max(1, Number(options.capacity ?? 10))
  const refillPerSecond = Math.max(0, Number(options.refillPerSecond ?? 1))
  const now = options.now ?? Date.now
  let tokens = capacity
  let last = now()
  let starved = 0

  function refill() {
    const at = now()
    const elapsed = Math.max(0, at - last) / 1000
    tokens = Math.min(capacity, tokens + elapsed * refillPerSecond)
    last = at
  }

  return {
    tryTake(count = 1, burstLimit = capacity) {
      const want = Math.max(0, Number(count))
      if (want === 0) return { ok: true, taken: 0 }
      if (want > Math.min(capacity, burstLimit)) return { ok: false, code: 'burst-exceeds-cap', want, cap: Math.min(capacity, burstLimit) }
      refill()
      if (tokens < want) { starved += 1; return { ok: false, code: 'quota-exhausted', remaining: Number(tokens.toFixed(3)) } }
      tokens -= want
      return { ok: true, taken: want, remaining: Number(tokens.toFixed(3)) }
    },
    available() { refill(); return Number(tokens.toFixed(3)) },
    get starvedCount() { return starved },
  }
}
