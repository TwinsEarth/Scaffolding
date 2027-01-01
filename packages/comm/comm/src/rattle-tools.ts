/**
 * Standard `ctx.tools` definitions for the Rattle trust gate and comm layer.
 *
 * The definitions are plain objects matching DSH's `ToolDefinition` shape so
 * the comm package needs no runtime dependency on `@deepseek-ai/dsh-tools`.
 * Every result is the real subprocess outcome; the provider never invents a
 * successful proof.
 *
 * @module @deepseek-ai/dsh-comm/rattle-tools
 */
/* oxlint-disable typescript/no-unnecessary-condition -- tool arguments are untyped records validated at runtime. */
import type { RattleProveResult, RattleCompileResult, RattleAnttResult, RattleX86Result } from './rattle.ts'
import type { ProofObligation } from './proof-gate.ts'
import type { CommService } from './index.ts'

/** Names of tools registered by the comm layer. */
export const RATTLE_TOOL_NAMES = [
  'rattle_status',
  'rattle_contract',
  'rattle_compile',
  'antt_check',
  'x86_model_check',
  'rattle_prove',
] as const

/** Names of comm messaging tools registered by the comm layer. */
export const COMM_TOOL_NAMES = ['comm_send', 'comm_peers'] as const

/** All tool names owned by the comm layer. */
export const COMM_LAYER_TOOL_NAMES = [...RATTLE_TOOL_NAMES, ...COMM_TOOL_NAMES] as const

/** Names whose result is inspected by the proof post-execute gate. */
export const PROOF_GATED_TOOL_NAMES = new Set<string>(['rattle_prove'])

type JsonSchema = Record<string, unknown>

function renderJson(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  let text: string
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return [{ type: 'text', text: text ?? 'null' }]
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  }
}

const obligationsSchema = {
  type: 'array',
  items: objectSchema({
    id: { type: 'string' },
    statement: { type: 'string' },
  }, ['id', 'statement']),
}

const outputBase = {
  type: 'object',
  additionalProperties: true,
}

function asRecord(value: unknown, tool: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: arguments must be a JSON object`)
  }
  return value as Record<string, unknown>
}

function requireString(args: Record<string, unknown>, key: string, tool: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: "${key}" must be a non-empty string`)
  }
  return value
}

function optionalStringArray(args: Record<string, unknown>, key: string, tool: string): string[] {
  const value = args[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: "${key}" must be an array of strings`)
  }
  return value as string[]
}

function optionalObligations(args: Record<string, unknown>, tool: string): Array<{ id: string; statement: string }> {
  const value = args.obligations
  if (value === undefined) return []
  if (!Array.isArray(value)) throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: "obligations" must be an array`)
  return value.map((item, index) => {
    if (typeof item !== 'object' || item === null) throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: obligations[${index}] must be an object`)
    const record = item as Record<string, unknown>
    const id = record.id
    const statement = record.statement
    if (typeof id !== 'string' || id.length === 0 || typeof statement !== 'string' || statement.length === 0) {
      throw /* plain-error: tool argument validation TypeError is converted to model-facing tool feedback by toolFailureText. */ new TypeError(`${tool}: obligations[${index}] needs non-empty id and statement`)
    }
    return { id, statement }
  })
}

function agentIdOf(exec: unknown): string {
  const agent = (exec as { agent?: { id?: unknown } } | undefined)?.agent
  return typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : 'unknown'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${(error as { code?: string }).code ?? 'ERROR'}: ${error.message}` : String(error)
}

/**
 * Build one plain DSH-compatible ToolDefinition.
 * @param input - Input payload.
 * @returns The resulting record.
 */
export function makeToolDefinition(input: {
  name: string
  description: string
  parameters: JsonSchema
  outputSchema?: JsonSchema
  execute: (args: unknown, exec: { agent?: { id?: string }; signal?: AbortSignal }) => Promise<unknown>
}): Record<string, unknown> {
  return {
    name: input.name,
    description: input.description,
    parameters: input.parameters,
    output: {
      schema: input.outputSchema ?? outputBase,
      render: renderJson,
    },
    execute: input.execute,
  }
}

/**
 * Create the Rattle and comm tool definitions bound to a live CommService.
 * Registration is done by the service when `ctx.tools` is available.
 * @param service - Service instance.
 * @returns The resulting record.
 */
export function createCommTools(service: CommService): Array<Record<string, unknown>> {
  const rattle = service.rattle
  const statusTool = makeToolDefinition({
    name: 'rattle_status',
    description: 'Inspect Rattle readiness and the calling Agent proof-gate state without mutating anything: configured worker environment, per-tool version probe results, active mathematical contracts, unresolved proof failures, and the last gate decision. Missing or unconfigured toolchains are reported as unavailable (fail-closed).',
    parameters: objectSchema({}, []),
    outputSchema: outputBase,
    execute: async (_rawArgs, exec) => await service.rattleStatus(agentIdOf(exec)),
  })
  const contractTool = makeToolDefinition({
    name: 'rattle_contract',
    description: 'Register a Rattle mathematical contract (id, statement, proof obligations) for the calling Agent or a target subagent. Registered contracts are injected into the agent/pre-step context as immovable constraints before implementation.',
    parameters: objectSchema({
      contractId: { type: 'string' },
      statement: { type: 'string' },
      obligations: obligationsSchema,
      targetAgentId: { type: 'string' },
    }, ['contractId', 'statement']),
    outputSchema: outputBase,
    // oxlint-disable-next-line typescript/require-await -- execute API is async; this handler is synchronous.
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'rattle_contract')
      const record = service.registerContract(agentIdOf(exec), {
        contractId: requireString(args, 'contractId', 'rattle_contract'),
        statement: requireString(args, 'statement', 'rattle_contract'),
        ...(args.obligations === undefined ? {} : { obligations: optionalObligations(args, 'rattle_contract') }),
        ...(args.targetAgentId === undefined ? {} : { targetAgentId: requireString(args, 'targetAgentId', 'rattle_contract') }),
      })
      return {
        registered: true,
        contractId: record.contractId,
        statement: record.statement,
        agentId: record.agentId,
        obligations: record.obligations,
      }
    },
  })
  const compileTool = makeToolDefinition({
    name: 'rattle_compile',
    description: 'Compile a Rattle source file or directory with the real Rattle toolchain. mode="proved" (default) runs full proof checking; mode="unproved" is for isolated development only and its result can never pass the promotion gate. A missing toolchain fails closed.',
    parameters: objectSchema({
      contractId: { type: 'string' },
      sourcePath: { type: 'string' },
      mode: { type: 'string', enum: ['proved', 'unproved'] },
      obligations: obligationsSchema,
      args: { type: 'array', items: { type: 'string' } },
    }, ['contractId', 'sourcePath']),
    outputSchema: outputBase,
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'rattle_compile')
      const result = await service.compileRattle({
        contractId: requireString(args, 'contractId', 'rattle_compile'),
        sourcePath: requireString(args, 'sourcePath', 'rattle_compile'),
        ...(args.mode === undefined ? {} : { mode: args.mode as 'proved' | 'unproved' }),
        ...(args.obligations === undefined ? {} : { obligations: optionalObligations(args, 'rattle_compile') }),
        ...(args.args === undefined ? {} : { args: optionalStringArray(args, 'args', 'rattle_compile') }),
        signal: exec?.signal ?? new AbortController().signal,
      }, agentIdOf(exec), false)
      return toCompileJson(result)
    },
  })

  const anttTool = makeToolDefinition({
    name: 'antt_check',
    description: 'Check AnTT proofs in a file or directory using the real AnTT assistant and the shared ANTT_CACHE_DIR proof cache. With no configured AnTT binary the call fails closed.',
    parameters: objectSchema({
      targetPath: { type: 'string' },
      contractId: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } },
    }, ['targetPath']),
    outputSchema: outputBase,
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'antt_check')
      const result = await service.checkAntt({
        targetPath: requireString(args, 'targetPath', 'antt_check'),
        ...(args.contractId === undefined ? {} : { contractId: requireString(args, 'contractId', 'antt_check') }),
        ...(args.args === undefined ? {} : { args: optionalStringArray(args, 'args', 'antt_check') }),
        signal: exec?.signal ?? new AbortController().signal,
      }, agentIdOf(exec), false)
      return toAnttJson(result)
    },
  })

  const x86Tool = makeToolDefinition({
    name: 'x86_model_check',
    description: 'Run a lowered Rattle binary under the real x86-model runner (x86-run) and report whether its machine code preserved source semantics in the declared x86-64 Linux environment.',
    parameters: objectSchema({
      binaryPath: { type: 'string' },
      runArgs: { type: 'array', items: { type: 'string' } },
      args: { type: 'array', items: { type: 'string' } },
    }, ['binaryPath']),
    outputSchema: outputBase,
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'x86_model_check')
      const result = await service.checkX86Model({
        binaryPath: requireString(args, 'binaryPath', 'x86_model_check'),
        ...(args.runArgs === undefined ? {} : { runArgs: optionalStringArray(args, 'runArgs', 'x86_model_check') }),
        ...(args.args === undefined ? {} : { args: optionalStringArray(args, 'args', 'x86_model_check') }),
        signal: exec?.signal ?? new AbortController().signal,
      }, agentIdOf(exec), false)
      return toX86Json(result)
    },
  })

  const proveTool = makeToolDefinition({
    name: 'rattle_prove',
    description: 'Run the full promotion proof pipeline: Rattle compile (proved), AnTT check, x86-model verification, bundle hash and proof-gate evaluation. Only a gate-passing result (allowed=true) may be used to promote code back to the parent. Missing stages fail closed.',
    parameters: objectSchema({
      contractId: { type: 'string' },
      sourcePath: { type: 'string' },
      obligations: obligationsSchema,
      compileArgs: { type: 'array', items: { type: 'string' } },
      anttTargetPath: { type: 'string' },
      anttArgs: { type: 'array', items: { type: 'string' } },
      binaryPath: { type: 'string' },
      x86RunArgs: { type: 'array', items: { type: 'string' } },
      x86Args: { type: 'array', items: { type: 'string' } },
    }, ['contractId', 'sourcePath']),
    outputSchema: outputBase,
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'rattle_prove')
      const result = await service.proveRattle({
        contractId: requireString(args, 'contractId', 'rattle_prove'),
        sourcePath: requireString(args, 'sourcePath', 'rattle_prove'),
        ...(args.obligations === undefined ? {} : { obligations: optionalObligations(args, 'rattle_prove') }),
        ...(args.compileArgs === undefined ? {} : { compileArgs: optionalStringArray(args, 'compileArgs', 'rattle_prove') }),
        ...(args.anttTargetPath === undefined ? {} : { anttTargetPath: requireString(args, 'anttTargetPath', 'rattle_prove') }),
        ...(args.anttArgs === undefined ? {} : { anttArgs: optionalStringArray(args, 'anttArgs', 'rattle_prove') }),
        ...(args.binaryPath === undefined ? {} : { binaryPath: requireString(args, 'binaryPath', 'rattle_prove') }),
        ...(args.x86RunArgs === undefined ? {} : { x86RunArgs: optionalStringArray(args, 'x86RunArgs', 'rattle_prove') }),
        ...(args.x86Args === undefined ? {} : { x86Args: optionalStringArray(args, 'x86Args', 'rattle_prove') }),
        signal: exec?.signal ?? new AbortController().signal,
      }, agentIdOf(exec), false)
      return toProveJson(result)
    },
  })

  const sendTool = makeToolDefinition({
    name: 'comm_send',
    description: 'Send a typed message over the internal Agent communication protocol (direct Agent-to-Agent, parent↔child, sibling↔sibling, or external ingress via the hub). The sender peer is derived from the calling Agent; authorization and audit apply.',
    parameters: objectSchema({
      to: { type: 'string' },
      type: { type: 'string' },
      kind: { type: 'string', enum: ['event', 'request'] },
      channel: { type: 'string' },
      payload: {},
      ttlMs: { type: 'number' },
      timeoutMs: { type: 'number' },
    }, ['to', 'type']),
    outputSchema: outputBase,
    execute: async (rawArgs, exec) => {
      const args = asRecord(rawArgs, 'comm_send')
      return await service.sendCommFromAgent({
        to: requireString(args, 'to', 'comm_send'),
        type: requireString(args, 'type', 'comm_send'),
        ...(args.kind === undefined ? {} : { kind: args.kind as 'event' | 'request' }),
        ...(args.channel === undefined ? {} : { channel: requireString(args, 'channel', 'comm_send') }),
        ...(args.payload === undefined ? {} : { payload: args.payload }),
        ...(args.ttlMs === undefined ? {} : { ttlMs: Number(args.ttlMs) }),
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: Number(args.timeoutMs) }),
        agentId: agentIdOf(exec),
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      })
    },
  })

  const peersTool = makeToolDefinition({
    name: 'comm_peers',
    description: 'List currently registered Agent communication peers (lead, subagent, external) and their parent/tree relationships.',
    parameters: objectSchema({}, []),
    outputSchema: outputBase,
    // oxlint-disable-next-line typescript/require-await -- execute API is async; listing peers is synchronous.
    execute: async () => ({ peers: service.listPeers() }),
  })

  // Keep `rattle` referenced so a future refactor cannot silently drop provider binding.
  void rattle
  return [statusTool, contractTool, compileTool, anttTool, x86Tool, proveTool, sendTool, peersTool]
}

function toCompileJson(result: RattleCompileResult): Record<string, unknown> {
  return {
    ok: result.ok,
    status: result.status,
    mode: result.mode,
    contractId: result.contractId,
    sourceHash: result.sourceHash,
    toolVersion: result.toolVersion,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    cacheHit: result.cacheHit,
    obligations: result.obligations.map(item => ({ id: item.id, statement: item.statement, status: item.status })),
    output: result.output,
  }
}

function toAnttJson(result: RattleAnttResult): Record<string, unknown> {
  return {
    ok: result.ok,
    status: result.status,
    targetPath: result.targetPath,
    toolVersion: result.toolVersion,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    output: result.output,
  }
}

function toX86Json(result: RattleX86Result): Record<string, unknown> {
  return {
    ok: result.ok,
    status: result.status,
    binaryPath: result.binaryPath,
    toolVersion: result.toolVersion,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    output: result.output,
  }
}

function toProveJson(result: RattleProveResult): Record<string, unknown> {
  return {
    allowed: result.allowed,
    bundle: result.bundle,
    gate: result.gate,
    outputs: result.outputs,
  }
}

/**
 * Extract the first error text from a tool rejection value.
 * @param error - Error to classify.
 * @returns The resulting string.
 */
export function toolFailureText(error: unknown): string {
  return errorMessage(error)
}

/** Re-exported for callers that want the obligation type without importing proof-gate. */
export type { ProofObligation }
