/** Semantic-version ordering shared by the client update row (mirrors apps/desktop/src/client-version.ts). */

export interface VersionParts {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u

/**
 * Parse `X.Y.Z` and prerelease tags such as `X.Y.Z-beta`.
 * @param version - Version to compare.
 * @returns The result, or undefined when none applies.
 */
export function versionParts(version: string): VersionParts | undefined {
  const match = VERSION.exec(version.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined
      ? []
      : match[4].split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part)),
  }
}

/**
 * Compare version strings.
 * @returns Positive when `left` is newer than `right`, zero when equal, negative when older.
 * @param left - Left-hand operand.
 * @param right - Right-hand operand.
 */
export function compareVersionStrings(left: string, right: string): number {
  const a = versionParts(left)
  const b = versionParts(right)
  if (a === undefined || b === undefined) return 0
  for (const field of ['major', 'minor', 'patch'] as const) {
    if (a[field] !== b[field]) return a[field] - b[field]
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const shared = Math.min(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < shared; index++) {
    const leftPart = a.prerelease[index] as number | string
    const rightPart = b.prerelease[index] as number | string
    if (leftPart === rightPart) continue
    if (typeof leftPart === 'number' && typeof rightPart === 'number') return leftPart - rightPart
    if (typeof leftPart === 'number') return -1
    if (typeof rightPart === 'number') return 1
    return leftPart < rightPart ? -1 : 1
  }
  return a.prerelease.length - b.prerelease.length
}

/**
 * Whether two versions share the same `major.minor.patch` release line (3.3.3 and 3.3.3-beta).
 * @param left - Left-hand operand.
 * @param right - Right-hand operand.
 * @returns True when the condition holds.
 */
export function sameReleaseLine(left: string, right: string): boolean {
  const a = versionParts(left)
  const b = versionParts(right)
  return a !== undefined && b !== undefined
    && a.major === b.major && a.minor === b.minor && a.patch === b.patch
}
