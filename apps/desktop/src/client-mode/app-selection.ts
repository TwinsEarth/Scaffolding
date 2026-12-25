/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.0 application-selection model. The UI selects applications, never PIDs:
// a name alone is ambiguous, so identity is image + normalized path hash, with
// publisher and a per-app neverFreeze flag.

export const SELECTION_SCHEMA_VERSION = '2.3.0'
export const FORBIDDEN_SELECTION_FIELDS = ['pid', 'pids', 'processId', 'processIds', 'process', 'processes']

export function normalizeImageName(image) {
  const value = String(image ?? '').trim().toLowerCase()
  return value.replace(/^.*[\\/]/, '')
}

export function normalizeSelection(input = {}) {
  for (const field of FORBIDDEN_SELECTION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      return { ok: false, code: 'pid-field-forbidden', field }
    }
  }
  const image = normalizeImageName(input.image)
  if (image === '' || !image.includes('.')) return { ok: false, code: 'invalid-image' }
  const pathHash = String(input.pathHash ?? '').toLowerCase()
  if (!/^[0-9a-f]{16,64}$/.test(pathHash)) return { ok: false, code: 'invalid-path-hash' }
  return {
    ok: true,
    selection: {
      image,
      pathHash,
      publisher: input.publisher ? String(input.publisher).trim().slice(0, 200) : null,
      neverFreeze: input.neverFreeze === true,
    },
  }
}

export function selectionKey(selection) {
  return `${normalizeImageName(selection?.image)}|${String(selection?.pathHash ?? '').toLowerCase()}`
}

export function sameApplication(a, b) {
  return selectionKey(a) === selectionKey(b)
}

/**
 * Legacy lists carried only names. Migration must resolve each name to a path
 * hash; unresolved names are reported instead of being silently trusted.
 */
export function migrateLegacySelection(names, resolver) {
  const selections = []
  const unresolved = []
  for (const name of Array.isArray(names) ? names : []) {
    const resolved = resolver?.(name)
    if (!resolved?.pathHash) { unresolved.push({ name, reason: 'path-hash-unresolved' }); continue }
    const normalized = normalizeSelection({ image: name, pathHash: resolved.pathHash, publisher: resolved.publisher })
    if (!normalized.ok) { unresolved.push({ name, reason: normalized.code }); continue }
    selections.push(normalized.selection)
  }
  return { ok: unresolved.length === 0, selections, unresolved }
}
