/**
 * TeamAgent Executor registry: the ten built-in coding CLIs plus host-registered
 * custom executors, their protocol metadata and command resolution.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/executors
 */

import { type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import { TeamStateFile } from './io.ts'

/** Built-in coding CLI executor identifiers. */
export type TeamBuiltinExecutorId =
  | 'codebuddy'
  | 'codex'
  | 'claude-code'
  | 'opencode'
  | 'cursor-cli'
  | 'antigravity'
  | 'kimi-code'
  | 'pi'
  | 'deepseek-harness'
  | 'zcode'

/** How a TeamAgent worker drives an executor. */
export type TeamExecutorProtocol = 'stdin-prompt' | 'argv-prompt' | 'acp' | 'sdk' | 'pty'

/** Executor definition stored in the TeamAgent registry. */
export interface TeamExecutorDefinition {
  /** Stable executor identifier (built-in id or custom slug). */
  readonly id: string
  /** Human-readable name shown in the workbench. */
  readonly displayName: string
  /** Short capability description. */
  readonly description: string
  /** Executable invoked on the worker. */
  readonly command: string
  /** Fixed leading arguments passed before prompt arguments. */
  readonly args: readonly string[]
  /** Prompt delivery protocol. */
  readonly protocol: TeamExecutorProtocol
  /** Whether the executor accepts MCP server configuration. */
  readonly supportsMcp: boolean
  /** Whether the executor accepts Skill packages. */
  readonly supportsSkills: boolean
  /** Whether the executor ships with TeamAgent. */
  readonly builtin: boolean
  /** Optional environment variable hints (never secret values). */
  readonly envHints: readonly string[]
  /** Optional executable version probe arguments. */
  readonly versionArgs: readonly string[]
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input required to register or update a custom executor. */
export interface TeamExecutorInput {
  /** Unique executor identifier. */
  readonly id: string
  /** Display name. */
  readonly displayName: string
  /** Capability description. */
  readonly description?: string
  /** Executable name or path. */
  readonly command: string
  /** Fixed leading arguments. */
  readonly args?: readonly string[]
  /** Prompt delivery protocol (defaults to `argv-prompt`). */
  readonly protocol?: TeamExecutorProtocol
  /** Whether MCP configuration is supported. */
  readonly supportsMcp?: boolean
  /** Whether Skills are supported. */
  readonly supportsSkills?: boolean
  /** Optional environment variable hints. */
  readonly envHints?: readonly string[]
  /** Optional version probe arguments. */
  readonly versionArgs?: readonly string[]
}

/** Resolved command and prompt transport for one invocation. */
export interface TeamResolvedExecutorCommand {
  /** Executor identifier. */
  readonly executorId: string
  /** Executable command. */
  readonly command: string
  /** Full argument vector including prompt arguments when applicable. */
  readonly args: readonly string[]
  /** Delivery protocol. */
  readonly protocol: TeamExecutorProtocol
  /** Prompt delivered through stdin for `stdin-prompt` executors. */
  readonly stdin?: string
}

const BUILTIN_SPECS: readonly Omit<TeamExecutorDefinition, 'createdAt' | 'updatedAt'>[] = [
  {
    id: 'codebuddy', displayName: 'CodeBuddy', description: 'CodeBuddy coding CLI executor.',
    command: 'codebuddy', args: ['--print'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['CODEBUDDY_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'codex', displayName: 'Codex', description: 'OpenAI Codex CLI executor.',
    command: 'codex', args: ['exec'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['OPENAI_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'claude-code', displayName: 'Claude Code', description: 'Anthropic Claude Code CLI executor.',
    command: 'claude', args: ['--print'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['ANTHROPIC_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'opencode', displayName: 'OpenCode', description: 'OpenCode terminal coding agent.',
    command: 'opencode', args: ['run'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: [], versionArgs: ['--version'],
  },
  {
    id: 'cursor-cli', displayName: 'Cursor CLI', description: 'Cursor command-line coding agent.',
    command: 'cursor-agent', args: ['-p'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['CURSOR_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'antigravity', displayName: 'Antigravity', description: 'Antigravity coding CLI executor.',
    command: 'antigravity', args: [], protocol: 'stdin-prompt', supportsMcp: true, supportsSkills: false,
    builtin: true, envHints: [], versionArgs: ['--version'],
  },
  {
    id: 'kimi-code', displayName: 'Kimi Code', description: 'Kimi Code CLI executor.',
    command: 'kimi', args: ['--print'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['KIMI_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'pi', displayName: 'Pi', description: 'Pi coding agent CLI executor.',
    command: 'pi', args: [], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: [], versionArgs: ['--version'],
  },
  {
    id: 'deepseek-harness', displayName: 'DeepSeek Harness', description: 'DeepSeek Harness (`dsh`) profile-backed executor.',
    command: 'dsh', args: ['--profile', 'headless'], protocol: 'argv-prompt', supportsMcp: true, supportsSkills: true,
    builtin: true, envHints: ['DEEPSEEK_API_KEY'], versionArgs: ['--version'],
  },
  {
    id: 'zcode', displayName: 'ZCode', description: 'ZCode coding CLI executor.',
    command: 'zcode', args: [], protocol: 'stdin-prompt', supportsMcp: true, supportsSkills: false,
    builtin: true, envHints: [], versionArgs: ['--version'],
  },
]

/** Built-in executor identifier list in stable display order. */
export const BUILTIN_TEAM_EXECUTOR_IDS: readonly TeamBuiltinExecutorId[] = [
  'codebuddy', 'codex', 'claude-code', 'opencode', 'cursor-cli',
  'antigravity', 'kimi-code', 'pi', 'deepseek-harness', 'zcode',
]

function isExecutorProtocol(value: unknown): value is TeamExecutorProtocol {
  return typeof value === 'string' && ['stdin-prompt', 'argv-prompt', 'acp', 'sdk', 'pty'].includes(value)
}

/**
 * Registry of built-in and custom coding CLI executors with JSON persistence.
 */
export class TeamExecutorRegistry {
  private readonly state: TeamStateFile<{ items: TeamExecutorDefinition[] }>
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private items: TeamExecutorDefinition[]

  /**
   * Open the executor registry, seeding the ten built-ins on first use.
   * @param filePath - JSON state file path.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   */
  constructor(filePath: string, audit?: AuditLedger, now: () => number = Date.now) {
    this.state = new TeamStateFile(filePath, 'teamagent.executors', () => ({ items: [] }))
    this.audit = audit
    this.now = now
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
    let seeded = false
    for (const spec of BUILTIN_SPECS) {
      if (!this.items.some(item => item.id === spec.id)) {
        const stamp = new Date(this.now()).toISOString()
        this.items.push({ ...spec, createdAt: stamp, updatedAt: stamp })
        seeded = true
      }
    }
    if (seeded) this.persist()
  }

  /**
   * List all executors in stable order.
   * @returns executor definitions.
   */
  list(): readonly TeamExecutorDefinition[] {
    return [...this.items]
  }

  /**
   * Get one executor by identifier.
   * @param id - executor identifier.
   * @returns matching definition.
   */
  get(id: string): TeamExecutorDefinition {
    const found = this.items.find(item => item.id === id)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `执行器不存在：${id}`, { executorId: id })
    return found
  }

  /**
   * Whether an executor identifier is registered.
   * @param id - executor identifier.
   * @returns true when registered.
   */
  has(id: string): boolean {
    return this.items.some(item => item.id === id)
  }

  /**
   * Register or replace a custom executor.
   * @param input - custom executor definition.
   * @returns persisted executor definition.
   */
  register(input: TeamExecutorInput): TeamExecutorDefinition {
    const id = requireText(input.id, 'executor.id')
    if (BUILTIN_TEAM_EXECUTOR_IDS.includes(id as TeamBuiltinExecutorId)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `内置执行器不可覆盖：${id}`, { executorId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const existing = this.items.find(item => item.id === id)
    const protocol = input.protocol ?? 'argv-prompt'
    if (!isExecutorProtocol(protocol)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的执行器协议：${String(protocol)}`)
    const next: TeamExecutorDefinition = {
      id,
      displayName: requireText(input.displayName, 'executor.displayName'),
      description: input.description?.trim() ?? '',
      command: requireText(input.command, 'executor.command'),
      args: uniqueTextList(input.args ?? [], 'executor.args'),
      protocol,
      supportsMcp: input.supportsMcp ?? false,
      supportsSkills: input.supportsSkills ?? false,
      builtin: false,
      envHints: uniqueTextList(input.envHints ?? [], 'executor.envHints'),
      versionArgs: uniqueTextList(input.versionArgs ?? ['--version'], 'executor.versionArgs'),
      createdAt: existing?.createdAt ?? stamp,
      updatedAt: stamp,
    }
    if (existing === undefined) this.items.push(next)
    else this.items = this.items.map(item => (item.id === id ? next : item))
    this.persist()
    this.audit?.append('teamagent.executor.register', { executorId: id, protocol, command: next.command }, 'system')
    return next
  }

  /**
   * Resolve the command line for one executor invocation.
   * @param id - executor identifier.
   * @param prompt - instruction text delivered via argv or stdin.
   * @returns resolved executable and argument vector.
   */
  resolveCommand(id: string, prompt: string): TeamResolvedExecutorCommand {
    const executor = this.get(id)
    if (executor.protocol === 'stdin-prompt') {
      return {
        executorId: id,
        command: executor.command,
        args: [...executor.args],
        protocol: executor.protocol,
        stdin: prompt,
      }
    }
    if (executor.protocol === 'argv-prompt') {
      return {
        executorId: id,
        command: executor.command,
        args: [...executor.args, prompt],
        protocol: executor.protocol,
      }
    }
    return {
      executorId: id,
      command: executor.command,
      args: [...executor.args],
      protocol: executor.protocol,
      stdin: prompt,
    }
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }
}
