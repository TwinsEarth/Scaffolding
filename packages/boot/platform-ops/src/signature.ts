/**
 * Artifact signature and integrity verification:
 * - macOS `.app` / `.dmg` via `codesign`, `spctl` and `xcrun stapler` (macOS hosts only,
 *   fail-closed `checked: false` on any non-macOS host so callers never mistake an
 *   unexecuted check for a passing signature).
 * - Linux AppImage via ELF magic, AppImage type magic and streamed SHA-256 digest.
 *
 * @module @deepseek-ai/dsh-platform-ops/signature
 */

import { spawnSync } from 'node:child_process'
import { createHash, type Hash } from 'node:crypto'
import { chmod, type FileHandle, open } from 'node:fs/promises'
import type {
  AppImageVerification,
  MacosSignatureVerification,
  VerifyAppImageOptions,
  VerifyMacOSBundleOptions,
} from './types.ts'
import { normalizeSha256 } from './release-gate.ts'

/** Result of one external command execution. */
export interface CommandResult {
  /** Process exit code (`null` when terminated by signal or failed to spawn). */
  readonly status: number | null
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
}

/** Injectable command runner for `codesign`/`spctl`/`stapler` invocations. */
export type CommandRunner = (command: string, args: readonly string[], timeoutMs: number) => CommandResult

/** Dependency overrides for `verifyMacOSAppBundle`. */
export interface MacOSVerifyDeps {
  /** Command runner override (tests). */
  readonly runner?: CommandRunner | undefined
  /** Host platform override (tests); defaults to `process.platform`. */
  readonly platform?: string | undefined
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Default `spawnSync`-backed command runner (bounded output and timeout, no shell).
 * @param command - executable name.
 * @param args - argument vector (never shell-quoted).
 * @param timeoutMs - timeout in milliseconds.
 * @returns command exit status, stdout and stderr.
 */
export const defaultCommandRunner: CommandRunner = (command, args, timeoutMs) => {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  })
  return {
    status: result.status,
    stdout: asText(result.stdout),
    stderr: asText(result.stderr),
  }
}

function firstMatch(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text)
  return match?.[1]
}

/**
 * Verify a macOS application bundle or disk image using Apple signing tools.
 * @param artifactPath - `.app` bundle or `.dmg` path.
 * @param options - Gatekeeper and notarization requirements (reported alongside raw results).
 * @param deps - injectable runner/platform for tests.
 * @returns verification facts; `checked: false` when not on macOS.
 */
export function verifyMacOSAppBundle(
  artifactPath: string,
  options: VerifyMacOSBundleOptions = {},
  deps: MacOSVerifyDeps = {},
): MacosSignatureVerification {
  const platform = deps.platform ?? process.platform
  if (platform !== 'darwin') {
    return {
      checked: false,
      signatureValid: false,
      gatekeeperAccepted: false,
      notarized: false,
      detail: 'macOS signature tools were not run: current host is not macOS (fail-closed)',
    }
  }
  const runner = deps.runner ?? defaultCommandRunner
  const timeoutMs = options.timeoutMs ?? 120_000

  const verify = runner('codesign', ['--verify', '--deep', '--strict', '--verbose=2', artifactPath], timeoutMs)
  const describe = runner('codesign', ['-dv', '--verbose=4', artifactPath], timeoutMs)
  const assess = runner('spctl', ['--assess', '--type', 'execute', '--verbose=2', artifactPath], timeoutMs)
  const staple = runner('xcrun', ['stapler', 'validate', artifactPath], timeoutMs)

  const describeText = `${describe.stdout}\n${describe.stderr}`
  const teamIdentifier = firstMatch(describeText, /^TeamIdentifier=(.+)$/mu)
  const authority = firstMatch(describeText, /^Authority=(.+)$/mu)
  const signatureValid = verify.status === 0
  const gatekeeperAccepted = assess.status === 0
  const notarized = staple.status === 0
  return {
    checked: true,
    signatureValid,
    gatekeeperAccepted,
    notarized,
    ...(teamIdentifier === undefined ? {} : { teamIdentifier }),
    ...(authority === undefined ? {} : { authority }),
    detail: `codesign=${String(verify.status)} spctl=${String(assess.status)} stapler=${String(staple.status)}`,
  }
}

async function hashFileChunked(handle: FileHandle, size: number, cryptoHash: Hash): Promise<void> {
  const chunk = Buffer.alloc(1024 * 1024)
  let position = 0
  while (position < size) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    cryptoHash.update(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
}

/**
 * Verify a Linux AppImage file on disk: ELF magic, AppImage `AI\x01`/`AI\x02` magic,
 * SHA-256 digest (when `expectedSha256` supplied) and executable permission.
 * @param filePath - AppImage path.
 * @param options - expected digest and chmod option.
 * @returns verification result (fail-closed `ok: false` on unreadable or invalid files).
 */
export async function verifyAppImageFile(
  filePath: string,
  options: VerifyAppImageOptions = {},
): Promise<AppImageVerification> {
  let executable = false
  let size = 0
  let sha256 = ''
  let elfHeader = false
  let appImageMagic = false
  let readable = true

  try {
    const handle = await open(filePath, 'r')
    try {
      const info = await handle.stat()
      size = info.size
      executable = (info.mode & 0o111) !== 0
      const header = Buffer.alloc(16)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      elfHeader = bytesRead >= 4 && header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46
      const magicTag = header[10]
      appImageMagic = bytesRead >= 11 && header[8] === 0x41 && header[9] === 0x49 && (magicTag === 1 || magicTag === 2)
      const hash = createHash('sha256')
      await hashFileChunked(handle, size, hash)
      sha256 = hash.digest('hex')
    } finally {
      await handle.close()
    }
  } catch {
    readable = false
  }

  if (!readable) {
    return {
      ok: false,
      path: filePath,
      sha256: '',
      size: 0,
      elfHeader: false,
      appImageMagic: false,
      executable: false,
      detail: 'AppImage file could not be read',
    }
  }

  if (!executable && options.ensureExecutable === true) {
    await chmod(filePath, 0o755)
    executable = true
  }

  const expectedInput = options.expectedSha256
  const expected = normalizeSha256(expectedInput)
  const expectedFormatOk = expectedInput === undefined || expected !== undefined
  const digestMatches = expected === undefined ? expectedInput === undefined : expected === sha256
  const ok = elfHeader && appImageMagic && expectedFormatOk && digestMatches
  const reasons: string[] = []
  if (!elfHeader) reasons.push('missing ELF header')
  if (!appImageMagic) reasons.push('missing AppImage AI magic')
  if (!expectedFormatOk) reasons.push('expectedSha256 malformed')
  if (!digestMatches) reasons.push('SHA-256 mismatch')
  if (reasons.length === 0) reasons.push('ELF, AppImage magic and digest verified')
  return {
    ok,
    path: filePath,
    sha256,
    size,
    elfHeader,
    appImageMagic,
    executable,
    detail: reasons.join('; '),
  }
}
