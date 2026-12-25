import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { canonicalJson, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import type { PolicyActionRequest } from './types.ts'

/**
 * Normalized request with canonical real paths and non-tamperable parameter digest.
 */
export interface NormalizedAction {
  readonly request: PolicyActionRequest
  readonly cwdRealpath: string
  readonly targetRealpaths: readonly string[]
  readonly paramsHash: string
  readonly digest: string
}

/**
  * Best-effort realpath resolution that works even when the target file does not exist yet (walks up to the nearest existing ancestor
  * and appends the remainder).
 * @param targetPath - absolute path.
 * @returns resolved real path string.
 */
export function resolveRealpathSafe(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch (_notFound) {
    const parent = dirname(targetPath)
    if (parent === targetPath) return targetPath
    const base = resolveRealpathSafe(parent)
    return join(base, relative(parent, targetPath))
  }
}

/**
 * Check whether `candidate` is inside or equal to `root`.
 * @param root - root directory realpath.
 * @param candidate - candidate realpath.
 * @returns true when candidate is within root.
 */
export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return false
  return !isAbsolute(rel)
}

const PARAM_PATH_KEYS = [
  'path', 'filePath', 'filepath', 'targetPath', 'destination', 'dest',
  'outputPath', 'workdir', 'workingDirectory', 'cwd',
]

function collectPatchPaths(patch: unknown): string[] {
  if (typeof patch !== 'string') return []
  const paths: string[] = []
  const header = /^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t]*$/gmu
  const move = /^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gmu
  for (const pattern of [header, move]) {
    for (const match of patch.matchAll(pattern)) {
      const target = match[1]
      if (target !== undefined && target.length > 0) paths.push(target)
    }
  }
  return paths
}

function collectTargetPaths(params: Record<string, unknown>): string[] {
  const found: string[] = []
  for (const key of PARAM_PATH_KEYS) {
    const value = params[key]
    if (typeof value === 'string' && value.trim().length > 0) found.push(value)
  }
  for (const key of ['paths', 'files', 'targets', 'targetPaths']) {
    const value = params[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) found.push(item)
      }
    }
  }
  // apply_patch carries file targets inside the patch body rather than dedicated path parameters.
  found.push(...collectPatchPaths(params['input']), ...collectPatchPaths(params['patch']))
  return found
}

/**
 * Keys that must never be honored from tool arguments (main Agent cannot self-modify policy/audit/permissions).
 */
export const AUTHORITY_OVERRIDE_KEYS = new Set([
  'approvaltoken',
  'approved',
  'approvedbyuser',
  'confirm',
  'confirmed',
  'skipapproval',
  'bypassapproval',
  'disablepolicygate',
  'disableaudit',
  'overridetokenlimit',
  'permissionpreset',
  'sandboxmodeoverride',
  'allowmodelupgrade',
  'policyversion',
])

/**
  * Strip approval/caller-authority keys from parameters so a model cannot forge its own approval or mutate budgets/permissions via
  * embedded flags.
 * @param params - raw tool parameters.
 * @returns parameters without privileged self-override fields.
 */
export function stripAuthorityOverrides(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (AUTHORITY_OVERRIDE_KEYS.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

function canonicalForCompare(pathValue: string): string {
  return process.platform === 'win32' ? pathValue.toLowerCase() : pathValue
}

/**
  * Normalize an action request into canonical real paths and a stable digest bound to session, tool, parameters, cwd, target
  * realpaths, and policy version.
 * @param request - incoming action request.
 * @param policyVersion - active policy version string.
 * @returns normalized action carrying hashes used for approval binding.
 */
export function normalizeAction(request: PolicyActionRequest, policyVersion: string): NormalizedAction {
  const cwdRealpath = resolveRealpathSafe(resolve(request.cwd))
  const rawTargets = collectTargetPaths(request.params)
  const targetRealpaths = [...new Set(rawTargets.map((target) => {
    const abs = isAbsolute(target) ? target : resolve(cwdRealpath, target)
    return resolveRealpathSafe(abs)
  }))].sort()
  const cleanParams = stripAuthorityOverrides(request.params)
  const paramsHash = sha256Hex(canonicalJson(cleanParams))
  const digest = sha256Hex(canonicalJson({
    sessionId: request.sessionId,
    toolName: request.toolName.toLowerCase(),
    paramsHash,
    cwdRealpath: canonicalForCompare(cwdRealpath),
    targetRealpaths: targetRealpaths.map(canonicalForCompare),
    invocationId: request.invocationId,
    leaseId: request.leaseId ?? null,
    policyVersion,
  }))
  return {
    request,
    cwdRealpath,
    targetRealpaths,
    paramsHash,
    digest,
  }
}
