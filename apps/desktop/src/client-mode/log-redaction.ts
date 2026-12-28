/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.2 log redaction. Only allowlisted fields leave the process; argv, paths,
// tokens and free text are replaced with a marker.

export const LOG_ALLOWLIST = ['event', 'mode', 'operationId', 'errorCode', 'stage', 'durationMs', 'phase']

const SENSITIVE_PATTERNS = [
  /(token|secret|password|api[-_]?key)=/i,
  /[A-Za-z]:\\[^\s]+/,
  /\/Users\/[^\s]+/,
]

export function redactLogRecord(record = {}) {
  const output = {}
  const removed = []
  for (const [key, value] of Object.entries(record)) {
    if (!LOG_ALLOWLIST.includes(key)) { removed.push(key); continue }
    if (typeof value === 'string' && SENSITIVE_PATTERNS.some(pattern => pattern.test(value))) {
      output[key] = '[redacted]'
      removed.push(key)
      continue
    }
    output[key] = value
  }
  return { record: output, removed }
}

export function scanLogRecord(record = {}) {
  const encoded = JSON.stringify(record)
  return {
    ok: !SENSITIVE_PATTERNS.some(pattern => pattern.test(encoded)),
    fields: Object.keys(record),
  }
}
