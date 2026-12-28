/** Semantic-version ordering for the public Scaffolding release feed. */

export interface ParsedClientVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u

/** Parse `X.Y.Z` and `X.Y.Z-beta` style versions; other tags (nightly dates) are not versions. */
export function parseClientVersion(version: string): ParsedClientVersion | undefined {
  const match = VERSION.exec(version.trim())
  if (match === null) return undefined
  const prerelease = match[4] === undefined
    ? []
    : match[4].split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part))
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

/** Whether the version carries a prerelease suffix such as `-beta` or `-rc.1`. */
export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseClientVersion(version)
  return parsed !== undefined && parsed.prerelease.length > 0
}

/**
 * SemVer 2.0 precedence: a prerelease ranks below its own release, and
 * prerelease identifiers compare numerically, then lexically.
 * @returns Positive when `left` is newer than `right`, zero when equal (or unparsable).
 */
export function compareClientVersions(left: string, right: string): number {
  const a = parseClientVersion(left)
  const b = parseClientVersion(right)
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
