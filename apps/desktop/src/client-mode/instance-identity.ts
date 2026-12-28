/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.7 instance identity and process-tree boundary. A mode operation may
// only target the instance that asked for it: PID alone is not an identity,
// environment variables are not evidence, and ancestors are discovered rather
// than assumed.

export function normalizeImagePath(image, platform = process.platform) {
  const value = String(image ?? '').trim()
  if (value === '') return ''
  const slashed = value.replace(/\\/g, '/')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

export function buildIdentity(input = {}) {
  const { pid, startTicks, image, platform = process.platform } = input
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return null
  const imagePath = normalizeImagePath(image, platform)
  if (imagePath === '') return null
  if (startTicks === undefined || startTicks === null || String(startTicks) === '') return null
  return { pid: Number(pid), startTicks: String(startTicks), image: imagePath }
}

export function sameIdentity(a, b, platform = process.platform) {
  if (!a || !b) return false
  if (Number(a.pid) !== Number(b.pid)) return false
  if (String(a.startTicks) !== String(b.startTicks)) return false
  return normalizeImagePath(a.image, platform) === normalizeImagePath(b.image, platform)
}

/**
 * Environment values are untrusted input. They may confirm the current
 * instance only; they can never redirect the target to another PID.
 */
export function resolveSelfTarget(input = {}) {
  const { self, candidatePid, envPid, platform = process.platform } = input
  const selfIdentity = buildIdentity({ ...self, platform })
  if (!selfIdentity) return { ok: false, code: 'invalid-self-identity' }
  if (envPid !== undefined && Number(envPid) !== selfIdentity.pid) {
    return { ok: true, target: selfIdentity, ignoredEnv: { pid: Number(envPid), reason: 'env-spoof-ignored' } }
  }
  if (candidatePid !== undefined && Number(candidatePid) !== selfIdentity.pid) {
    return { ok: false, code: 'foreign-process-target' }
  }
  return { ok: true, target: selfIdentity }
}

/** Walks the parent chain with a hard depth cap and cycle guard. */
export function isDescendant(input = {}) {
  const { pid, ancestorPid, parentOf, maxDepth = 64 } = input
  let current = Number(pid)
  const ancestor = Number(ancestorPid)
  const seen = new Set()
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (!Number.isInteger(current) || current <= 0) return { ok: true, descendant: false }
    if (current === ancestor) return { ok: true, descendant: true }
    if (seen.has(current)) return { ok: false, code: 'parent-cycle' }
    seen.add(current)
    const parent = parentOf?.(current)
    if (parent === undefined || parent === null) return { ok: true, descendant: false }
    current = Number(parent)
  }
  return { ok: false, code: 'parent-depth-exceeded' }
}

export function describeIdentity(identity) {
  if (!identity) return '身份未知'
  return `PID ${identity.pid} @ ${identity.startTicks} (${identity.image})`
}
