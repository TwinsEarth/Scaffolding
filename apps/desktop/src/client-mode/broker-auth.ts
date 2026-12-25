/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.4 caller authentication: instance token, one-time nonce with a replay
// window, and a small rate limit. Errors never echo the token back.

export function createBrokerAuth(options = {}) {
  const {
    token,
    now = Date.now,
    nonceTtlMs = 30_000,
    windowMs = 1_000,
    maxRequestsPerWindow = 10,
  } = options
  if (typeof token !== 'string' || token.length < 16) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('broker token must be at least 16 characters')

  const nonces = new Map()
  const hits = []

  function prune(at) {
    for (const [nonce, expiry] of nonces) if (expiry <= at) nonces.delete(nonce)
    while (hits.length > 0 && hits[0] <= at - windowMs) hits.shift()
  }

  return {
    authorize(request = {}) {
      const at = now()
      prune(at)
      if (typeof request.token !== 'string' || request.token !== token) {
        return { ok: false, code: 'invalid-token', caller: request.caller ?? 'unknown' }
      }
      const nonce = String(request.nonce ?? '')
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return { ok: false, code: 'invalid-nonce' }
      if (nonces.has(nonce)) return { ok: false, code: 'replay-detected' }
      if (hits.length >= maxRequestsPerWindow) return { ok: false, code: 'rate-limited', retryAfterMs: windowMs }
      nonces.set(nonce, at + nonceTtlMs)
      hits.push(at)
      return { ok: true, nonce, caller: request.caller ?? 'unknown', expiresAt: at + nonceTtlMs }
    },

    /** Test/diagnostic view only; never includes the token. */
    stats() { return { nonces: nonces.size, hitsInWindow: hits.length } },
  }
}

export function redactAuthError(error) {
  const safe = { ok: false, code: String(error?.code ?? 'auth-failed') }
  if (error?.retryAfterMs) safe.retryAfterMs = Number(error.retryAfterMs)
  return safe
}
