/**
 * Process-level helpers for the LayerFS 2.0 CLI: binary resolution, a minimal child
 * environment, and one-shot JSON invocation with stable failure classification.
 * @module @deepseek-ai/dsh-agentos/layerfs/cli
 */

import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord } from '@deepseek-ai/dsh-agentos-core'
import type { LayerFsBinary, LayerFsResult, LayerFsRunner, LayerFsRunnerInput } from './types.ts'

/** Environment variables forwarded to the LayerFS child process (everything else is dropped). */
const FORWARDED_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LAYERFS_SANDBOX', 'LAYERFS_SANDBOX_HELPER'] as const

/** Relative path of the development binary inside a Scaffold checkout's sibling `.tools` directory. */
const DEV_BINARY_SEGMENTS = ['.tools', 'layerfs', 'target', 'release', 'layerfs'] as const

/** Maximum directory hops when searching for a development binary from a starting directory. */
const MAX_DEV_SEARCH_DEPTH = 8

/**
 * Test whether a path is a regular executable file.
 * @param candidate - absolute candidate path.
 * @returns whether the candidate exists, is a file, and is executable.
 */
function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK)
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * Walk from a starting directory upward looking for `.tools/layerfs/target/release/layerfs`.
 * @param start - directory to start from.
 * @returns the executable binary when found.
 */
function searchDevBinary(start: string): LayerFsBinary | undefined {
  let current = resolve(start)
  for (let depth = 0; depth <= MAX_DEV_SEARCH_DEPTH; depth += 1) {
    const candidate = join(current, ...DEV_BINARY_SEGMENTS)
    if (isExecutableFile(candidate)) return { path: candidate, source: 'dev-tools' }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/** Inputs used to resolve the `layerfs` executable. */
export interface ResolveLayerFsBinaryOptions {
  /** Explicit binary directory from configuration. */
  readonly binDir?: string
  /** Directory holding the packaged `layerfs/layerfs` resource, when running inside Electron. */
  readonly resourcesDir?: string
  /** Environment carrying `SCAFFOLD_LAYERFS_BIN_DIR`. */
  readonly env?: NodeJS.ProcessEnv
  /** Working directory used as the second development search root. */
  readonly cwd?: string
  /** Module URL of the running code, used as the first development search root. */
  readonly moduleUrl?: string
}

/**
 * Resolve the `layerfs` executable in priority order: explicit directory, environment
 * variable, packaged resources, then development `.tools` trees near the module and cwd.
 * @param options - resolution inputs.
 * @returns the resolved binary and its source, or undefined when none is executable.
 */
export function resolveLayerFsBinary(options: ResolveLayerFsBinaryOptions): LayerFsBinary | undefined {
  const explicitDir = options.binDir?.trim()
  if (explicitDir !== undefined && explicitDir !== '') {
    const candidate = resolve(explicitDir, 'layerfs')
    if (isExecutableFile(candidate)) return { path: candidate, source: 'option' }
  }
  const envDir = options.env?.SCAFFOLD_LAYERFS_BIN_DIR?.trim()
  if (envDir !== undefined && envDir !== '') {
    const candidate = resolve(envDir, 'layerfs')
    if (isExecutableFile(candidate)) return { path: candidate, source: 'env' }
  }
  const resourcesDir = options.resourcesDir?.trim()
  if (resourcesDir !== undefined && resourcesDir !== '') {
    const candidate = resolve(resourcesDir, 'layerfs', 'layerfs')
    if (isExecutableFile(candidate)) return { path: candidate, source: 'resources' }
  }
  const moduleUrl = options.moduleUrl ?? import.meta.url
  let moduleDir: string | undefined
  try {
    moduleDir = dirname(fileURLToPath(moduleUrl))
  } catch {
    moduleDir = undefined
  }
  const roots = [moduleDir, options.cwd].filter((value): value is string => value !== undefined && value !== '')
  for (const root of roots) {
    const found = searchDevBinary(root)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Normalize a caller label accepted by LayerFS into a bounded single token.
 * @param sessionId - calling agent session id, possibly empty.
 * @returns caller label such as `agent:<sessionId>` or `agent:scaffold`.
 */
export function normalizeLayerFsCaller(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9_.:@-]/gu, '_').slice(0, 120)
  return cleaned === '' ? 'agent:scaffold' : `agent:${cleaned}`
}

/**
 * Build the minimal child environment carrying only terminal basics plus LayerFS attribution.
 * @param baseEnv - host process environment.
 * @param input - LayerFS root directory and caller label.
 * @returns child environment for one CLI invocation.
 */
export function buildLayerFsEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  input: { readonly rootDir: string; readonly caller: string },
): Record<string, string> {
  const env: Record<string, string> = {
    LAYERFS_ROOT: input.rootDir,
    LAYERFS_CALLER: input.caller,
  }
  for (const key of FORWARDED_ENV_KEYS) {
    const value = baseEnv[key]
    if (value !== undefined && value !== '') env[key] = value
  }
  return env
}

/**
 * Parse a single-line JSON object from CLI stdout.
 * @param stdout - captured standard output.
 * @returns parsed object, or undefined when stdout is not a JSON object.
 */
function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Classify a non-zero exit code into a stable LayerFS error code.
 * @param exitCode - process exit code.
 * @returns machine-readable `LAYERFS_*` code.
 */
function failureCode(exitCode: number): string {
  if (exitCode === 1) return 'LAYERFS_DOCTOR_FAILED'
  if (exitCode === 2) return 'LAYERFS_USAGE_ERROR'
  if (exitCode === 3) return 'LAYERFS_OUTCOME_UNKNOWN'
  if (exitCode === 125) return 'LAYERFS_REFUSED'
  if (exitCode === 130) return 'LAYERFS_STOPPED'
  return 'LAYERFS_CLI_FAILED'
}

/**
 * Convert a finished invocation into a structured result.
 * @param exitCode - process exit code.
 * @param stdout - captured standard output.
 * @param stderr - captured standard error.
 * @param durationMs - elapsed wall-clock milliseconds.
 * @returns structured success or failure result.
 */
function resultFromExit(exitCode: number, stdout: string, stderr: string, durationMs: number): LayerFsResult {
  const parsed = parseJsonObject(stdout)
  const trimmedStdout = stdout.trim()
  const trimmedStderr = stderr.trim()
  if (exitCode === 0) {
    const data: Record<string, unknown> = parsed ?? (trimmedStdout === '' ? {} : { text: trimmedStdout })
    return {
      ok: true,
      exitCode: 0,
      durationMs,
      data,
      ...(trimmedStderr === '' ? {} : { stderr: trimmedStderr }),
    }
  }
  const cliError = parsed !== undefined && typeof parsed.error === 'string' ? parsed.error : undefined
  const cliMessage = parsed !== undefined && typeof parsed.message === 'string' ? parsed.message : undefined
  const message = cliMessage ?? (trimmedStderr === '' ? `layerfs exited with code ${exitCode}` : trimmedStderr)
  const code = failureCode(exitCode)
  const data: Record<string, unknown> = parsed ?? (trimmedStdout === '' ? {} : { text: trimmedStdout })
  return {
    ok: false,
    exitCode,
    durationMs,
    data: cliError === undefined ? data : { ...data, cliError },
    ...(trimmedStderr === '' ? {} : { stderr: trimmedStderr }),
    ...(trimmedStdout === '' ? {} : { stdout: trimmedStdout }),
    error: { code, message },
  }
}

/**
 * Run one `layerfs` command without a shell, capturing JSON output and classifying failures.
 * @param input - executable path, arguments, environment, optional stdin, and timeout.
 * @returns structured result; never rejects.
 */
export const runLayerFsCommand: LayerFsRunner = (input: LayerFsRunnerInput): Promise<LayerFsResult> => {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const timerRef: { handle?: ReturnType<typeof setTimeout> } = {}
    const finish = (result: LayerFsResult): void => {
      if (settled) return
      settled = true
      if (timerRef.handle !== undefined) clearTimeout(timerRef.handle)
      resolvePromise(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(input.binPath, [...input.args], {
        env: input.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A new process group lets the timeout path kill shell descendants holding stdout open.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finish({ ok: false, durationMs: Date.now() - started, error: { code: 'LAYERFS_SPAWN_FAILED', message } })
      return
    }
    timerRef.handle = setTimeout(() => {
      timedOut = true
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      } else {
        child.kill('SIGKILL')
      }
      finish({
        ok: false,
        durationMs: Date.now() - started,
        ...(stdout.trim() === '' ? {} : { stdout: stdout.trim() }),
        ...(stderr.trim() === '' ? {} : { stderr: stderr.trim() }),
        error: { code: 'LAYERFS_TIMEOUT', message: `layerfs command timed out after ${input.timeoutMs}ms` },
      })
    }, input.timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code
      const errorCode = code === 'ENOENT' ? 'LAYERFS_BIN_MISSING' : 'LAYERFS_SPAWN_FAILED'
      finish({
        ok: false,
        durationMs: Date.now() - started,
        error: { code: errorCode, message: error.message },
      })
    })
    child.on('close', (code: number | null) => {
      const durationMs = Date.now() - started
      if (timedOut) {
        finish({
          ok: false,
          exitCode: code ?? -1,
          durationMs,
          ...(stdout.trim() === '' ? {} : { stdout: stdout.trim() }),
          ...(stderr.trim() === '' ? {} : { stderr: stderr.trim() }),
          error: { code: 'LAYERFS_TIMEOUT', message: `layerfs command timed out after ${input.timeoutMs}ms` },
        })
        return
      }
      finish(resultFromExit(code ?? -1, stdout, stderr, durationMs))
    })
    child.stdin?.on('error', () => {
      // The child may exit before consuming stdin; the close handler reports the outcome.
    })
    child.stdin?.end(input.stdin ?? '')
  })
}
