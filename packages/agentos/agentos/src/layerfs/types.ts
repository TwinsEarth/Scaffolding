/**
 * Shared types for the macOS/Linux Beta LayerFS 2.0 integration.
 * @module @deepseek-ai/dsh-agentos/layerfs/types
 */

/** Exact ordered list of the LayerFS 2.0 tool names registered on macOS hosts. */
export const LAYERFS_TOOL_NAMES = [
  'layerfs_status',
  'layerfs_init',
  'layerfs_branch',
  'layerfs_file',
  'layerfs_history',
  'layerfs_workspace',
  'layerfs_checkpoint',
] as const

/** One LayerFS tool name. */
export type LayerFsToolName = (typeof LAYERFS_TOOL_NAMES)[number]

/** Structured LayerFS failure carried in a tool result. */
export interface LayerFsError {
  /** Stable `LAYERFS_*` machine code. */
  readonly code: string
  /** Human-readable reason (CLI stderr or validation message). */
  readonly message: string
}

/** Result of one LayerFS CLI invocation or service operation. */
export interface LayerFsResult {
  /** Whether the operation completed with exit code 0. */
  readonly ok: boolean
  /** CLI exit code when a process ran. */
  readonly exitCode?: number
  /** Wall-clock duration of the CLI invocation in milliseconds. */
  readonly durationMs?: number
  /** Parsed JSON answer (or raw text under `text` for non-JSON answers). */
  readonly data?: Record<string, unknown>
  /** Raw stdout text. */
  readonly stdout?: string
  /** Raw stderr text. */
  readonly stderr?: string
  /** Structured failure when `ok` is false. */
  readonly error?: LayerFsError
}

/** Where the `layerfs` executable was resolved from. */
export interface LayerFsBinary {
  /** Absolute path to the `layerfs` executable. */
  readonly path: string
  /** Resolution source: `option`, `env`, `resources`, or `dev-tools`. */
  readonly source: string
}

/** One low-level CLI runner input. */
export interface LayerFsRunnerInput {
  /** Absolute path to the `layerfs` executable. */
  readonly binPath: string
  /** Full positional and option arguments, without the program name. */
  readonly args: readonly string[]
  /** Minimal child process environment carrying `LAYERFS_ROOT` and `LAYERFS_CALLER`. */
  readonly env: Record<string, string>
  /** Content passed over stdin, when the call reads it. */
  readonly stdin?: string
  /** Process timeout in milliseconds. */
  readonly timeoutMs: number
}

/** Low-level CLI runner; production spawns `layerfs`, tests may inject a fake. */
export type LayerFsRunner = (input: LayerFsRunnerInput) => Promise<LayerFsResult>

/** Caller attribution derived from the executing tool context. */
export interface LayerFsCaller {
  /** Session id of the calling agent, when present. */
  readonly sessionId: string
}

/**
 * Minimal JSON Schema builder for LayerFS tool parameters.
 * @param properties - parameter property schemas.
 * @param required - required property names.
 * @returns object JSON Schema with no additional properties.
 */
export function objectSchema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required: [...required] } : {}),
  }
}
