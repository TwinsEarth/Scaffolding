/**
 * Tool specifications exposing LayerFS 2.0 to the main Agent on macOS and Linux. Each tool maps one
 * typed action group to `LayerFsService`; all mutations go through the CLI with caller
 * attribution so one tool call produces one attributable Commit where applicable.
 * @module @deepseek-ai/dsh-agentos/layerfs/tools
 */

import { AgentOsError, isRecord } from '@deepseek-ai/dsh-agentos-core'
import type { ToolCallerContext } from '@deepseek-ai/dsh-agentos-universe'
import { objectSchema, type LayerFsToolName } from './types.ts'
import type {
  LayerFsBranchAction,
  LayerFsCheckpointAction,
  LayerFsFileAction,
  LayerFsHistoryAction,
  LayerFsService,
  LayerFsWorkspaceAction,
} from './service.ts'

/** One LayerFS tool registered with the host tool service. */
export interface LayerFsToolSpec {
  /** Tool name from {@link import('./types.ts').LAYERFS_TOOL_NAMES}. */
  readonly name: LayerFsToolName
  /** Model-facing description with actions, constraints, and macOS/Linux Beta scope. */
  readonly description: string
  /** JSON Schema for the tool arguments. */
  readonly parameters: Record<string, unknown>
  /** Execute the typed service action for one tool call. */
  readonly execute: (args: Record<string, unknown>, caller: ToolCallerContext) => Promise<Record<string, unknown>>
}

/** Supported branch action names. */
const BRANCH_ACTIONS: readonly LayerFsBranchAction[] = ['fork', 'publish', 'list', 'get']

/** Supported file action names. */
const FILE_ACTIONS: readonly LayerFsFileAction[] = ['write', 'read', 'history']

/** Supported history action names. */
const HISTORY_ACTIONS: readonly LayerFsHistoryAction[] = ['commits', 'diff', 'get']

/** Supported workspace action names. */
const WORKSPACE_ACTIONS: readonly LayerFsWorkspaceAction[] = ['mount', 'exec', 'status', 'changes', 'commit', 'unmount', 'list']

/** Supported checkpoint action names. */
const CHECKPOINT_ACTIONS: readonly LayerFsCheckpointAction[] = ['save', 'restore', 'list']

/** Raised when a tool argument is missing or has the wrong JSON type. */
function invalidArgument(message: string): never {
  throw new AgentOsError('LAYERFS_INVALID_ARGUMENT', message)
}

/**
 * Read a string argument.
 * @param args - raw tool arguments.
 * @param key - argument name.
 * @param required - whether absence is an error.
 * @param allowEmpty - whether an empty string is accepted (used for file content).
 * @returns the string, or undefined when optional and absent.
 */
function readString(args: Record<string, unknown>, key: string, required: boolean, allowEmpty = false): string | undefined {
  const value = args[key]
  if (value === undefined) {
    if (required) invalidArgument(`缺少必填参数 ${key}`)
    return undefined
  }
  if (typeof value !== 'string') invalidArgument(`参数 ${key} 必须是字符串`)
  if (!allowEmpty && value.trim() === '') {
    if (required) invalidArgument(`参数 ${key} 不能为空`)
    return undefined
  }
  return value
}

/**
 * Read a boolean argument.
 * @param args - raw tool arguments.
 * @param key - argument name.
 * @returns the boolean, or undefined when absent.
 */
function readBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalidArgument(`参数 ${key} 必须是布尔值`)
  return value
}

/**
 * Read an integer argument.
 * @param args - raw tool arguments.
 * @param key - argument name.
 * @returns the integer, or undefined when absent.
 */
function readInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) invalidArgument(`参数 ${key} 必须是整数`)
  return value
}

/**
 * Read a string array argument.
 * @param args - raw tool arguments.
 * @param key - argument name.
 * @returns the array, or undefined when absent.
 */
function readStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    invalidArgument(`参数 ${key} 必须是字符串数组`)
  }
  return value as string[]
}

/**
 * Read a required enum argument.
 * @param args - raw tool arguments.
 * @param key - argument name.
 * @param allowed - allowed enum values.
 * @returns the validated enum value.
 */
function readEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = args[key]
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalidArgument(`参数 ${key} 必须是 ${allowed.join(' / ')} 之一`)
  }
  return value as T
}

/**
 * Convert a `LayerFsResult` into a plain tool result record.
 * @param result - service result.
 * @returns JSON-safe record returned to the tool renderer.
 */
function toolRecord(result: unknown): Record<string, unknown> {
  return isRecord(result) ? { ...result } : { value: result }
}

/**
 * Build the seven LayerFS tool specifications backed by one service.
 * @param service - LayerFS service for the current AgentOS runtime.
 * @returns tool specifications in canonical {@link import('./types.ts').LAYERFS_TOOL_NAMES} order.
 */
export function createLayerFsToolSpecs(service: LayerFsService): LayerFsToolSpec[] {
  const status: LayerFsToolSpec = {
    name: 'layerfs_status',
    description: '检查 LayerFS 2.0 面向 Agent 的文件系统状态（macOS 与 Linux Beta 可用，Windows 暂不支持）。返回内置 CLI 版本、home 是否已初始化；doctor=true 时运行环境体检并分离核心 home/health 与可选 provider 可用性（缺少 Docker 时仅标记 warning/degraded，界面提示「host 模式可用，容器/瓮城不可用」，本机模式仍可用）。',
    parameters: objectSchema({
      doctor: { type: 'boolean', description: '是否运行 home doctor 环境体检' },
      full: { type: 'boolean', description: '与 doctor 一起使用时运行全量逐级体检' },
    }),
    execute: async (args, caller) => {
      const doctor = readBoolean(args, 'doctor')
      const full = readBoolean(args, 'full')
      return toolRecord(await service.status(
        { ...(doctor === true || full === true ? { doctor: true } : {}), ...(full === undefined ? {} : { full }) },
        caller.callerSessionId,
      ))
    },
  }

  const init: LayerFsToolSpec = {
    name: 'layerfs_init',
    description: '初始化 LayerFS 2.0（macOS 与 Linux Beta）：创建或确认 home，创建 Store，将本机绝对路径 folder 导入为 project 项目，并可 fork 一个 Agent 分支。已存在的 home/Store/项目/分支会自动跳过，可安全重复调用。',
    parameters: objectSchema({
      store: { type: 'string', description: 'Store 名称，如 shop' },
      project: { type: 'string', description: '项目名称（项目引用为 <store>/<project>）' },
      folder: { type: 'string', description: '要导入的本机目录绝对路径；首次创建 project 时必填' },
      branch: { type: 'string', description: '要创建的 Agent 分支名，如 agent' },
      from: { type: 'string', description: 'fork 的源分支，省略时为 main' },
      at: { type: 'string', description: '从指定 Commit 而非源分支头 fork' },
      doctor: { type: 'boolean', description: '完成后运行 home doctor' },
    }, ['store']),
    execute: async (args, caller) => {
      const project = readString(args, 'project', false)
      const folder = readString(args, 'folder', false, true)
      const branch = readString(args, 'branch', false)
      const from = readString(args, 'from', false)
      const at = readString(args, 'at', false)
      const doctor = readBoolean(args, 'doctor')
      return toolRecord(await service.init({
        store: readString(args, 'store', true) ?? '',
        ...(project === undefined ? {} : { project }),
        ...(folder === undefined ? {} : { folder }),
        ...(branch === undefined ? {} : { branch }),
        ...(from === undefined ? {} : { from }),
        ...(at === undefined ? {} : { at }),
        ...(doctor === undefined ? {} : { doctor }),
      }, caller.callerSessionId))
    },
  }

  const branch: LayerFsToolSpec = {
    name: 'layerfs_branch',
    description: '管理 LayerFS 项目分支：fork 从 main 或指定分支/Commit 创建 Agent 分支；publish 将分支发布为 main 新提交（可带 expected 防冲突）；list 列出分支；get 查看分支头 Commit。',
    parameters: objectSchema({
      action: { type: 'string', enum: BRANCH_ACTIONS },
      project: { type: 'string', description: '项目引用 <store>/<project>' },
      branch: { type: 'string', description: '分支名；fork/publish/get 必填' },
      from: { type: 'string', description: 'fork 的源分支，省略为 main' },
      at: { type: 'string', description: 'fork 或 publish 的目标 Commit' },
      expected: { type: 'string', description: 'publish 时要求 main 头等于该 Commit，否则冲突' },
      force: { type: 'boolean', description: 'publish 时强制覆盖 main 自 fork 后的新提交' },
    }, ['action', 'project']),
    execute: async (args, caller) => {
      const action = readEnum(args, 'action', BRANCH_ACTIONS)
      const inner = readString(args, 'branch', false)
      const from = readString(args, 'from', false)
      const at = readString(args, 'at', false)
      const expected = readString(args, 'expected', false)
      const force = readBoolean(args, 'force')
      return toolRecord(await service.branch({
        action,
        project: readString(args, 'project', true) ?? '',
        ...(inner === undefined ? {} : { branch: inner }),
        ...(from === undefined ? {} : { from }),
        ...(at === undefined ? {} : { at }),
        ...(expected === undefined ? {} : { expected }),
        ...(force === undefined ? {} : { force }),
      }, caller.callerSessionId))
    },
  }

  const file: LayerFsToolSpec = {
    name: 'layerfs_file',
    description: '操作 LayerFS 分支文件：write 写入文件并生成一次 Commit（内容来自 content，调用者记为 Commit 作者，单次上限 1MiB）；read 读取文本或行窗口；history 查看某路径的变更提交。path 必须是以 / 开头的项目内绝对路径。',
    parameters: objectSchema({
      action: { type: 'string', enum: FILE_ACTIONS },
      project: { type: 'string', description: '项目引用 <store>/<project>' },
      branch: { type: 'string', description: '分支名' },
      path: { type: 'string', description: '项目内绝对路径，如 /notes.md' },
      content: { type: 'string', description: 'write 时的文件文本内容' },
      message: { type: 'string', description: 'write 的 Commit 说明' },
      create: { type: 'boolean', description: 'write 时要求路径不存在，否则冲突' },
      expected: { type: 'string', description: 'write 时要求分支头等于该 Commit，否则冲突' },
      at: { type: 'string', description: 'read/history 查看的 Commit' },
      line: { type: 'integer', description: 'read 的起始行号（从 1 开始）' },
      limit: { type: 'integer', description: 'read/history 的最大返回条数或行数' },
      offset: { type: 'integer', description: 'read 在指定 at 下的字节偏移' },
      cursor: { type: 'string', description: 'file history 翻页游标' },
    }, ['action', 'project', 'branch', 'path']),
    execute: async (args, caller) => {
      const action = readEnum(args, 'action', FILE_ACTIONS)
      const content = readString(args, 'content', action === 'write', true)
      const message = readString(args, 'message', false, true)
      const create = readBoolean(args, 'create')
      const expected = readString(args, 'expected', false)
      const at = readString(args, 'at', false)
      const line = readInteger(args, 'line')
      const limit = readInteger(args, 'limit')
      const offset = readInteger(args, 'offset')
      const cursor = readString(args, 'cursor', false)
      return toolRecord(await service.file({
        action,
        project: readString(args, 'project', true) ?? '',
        branch: readString(args, 'branch', true) ?? '',
        path: readString(args, 'path', true) ?? '',
        ...(content === undefined ? {} : { content }),
        ...(message === undefined ? {} : { message }),
        ...(create === undefined ? {} : { create }),
        ...(expected === undefined ? {} : { expected }),
        ...(at === undefined ? {} : { at }),
        ...(line === undefined ? {} : { line }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
        ...(cursor === undefined ? {} : { cursor }),
      }, caller.callerSessionId))
    },
  }

  const history: LayerFsToolSpec = {
    name: 'layerfs_history',
    description: '查询 LayerFS 提交历史：commits 列出分支提交（工具调用即 Commit，含 caller 归因）；diff 对比两个 Commit/分支的差异（patch=true 返回补丁）；get 查看单个 Commit。',
    parameters: objectSchema({
      action: { type: 'string', enum: HISTORY_ACTIONS },
      project: { type: 'string', description: '项目引用 <store>/<project>' },
      branch: { type: 'string', description: 'commits 的分支名' },
      ref: { type: 'string', description: 'diff/get 的目标分支或 Commit；commits 时作为 --at 起点' },
      from: { type: 'string', description: 'diff 的起点 Commit/分支，省略为 fork 点或父提交' },
      path: { type: 'string', description: 'diff 只看该项目内绝对路径' },
      limit: { type: 'integer', description: '每页条数 1-1000' },
      cursor: { type: 'string', description: '上一页返回的 next_cursor' },
      patch: { type: 'boolean', description: 'diff 时返回 patch 内容' },
    }, ['action', 'project']),
    execute: async (args, caller) => {
      const action = readEnum(args, 'action', HISTORY_ACTIONS)
      const branch = readString(args, 'branch', false)
      const ref = readString(args, 'ref', false)
      const from = readString(args, 'from', false)
      const path = readString(args, 'path', false)
      const limit = readInteger(args, 'limit')
      const cursor = readString(args, 'cursor', false)
      const patch = readBoolean(args, 'patch')
      return toolRecord(await service.history({
        action,
        project: readString(args, 'project', true) ?? '',
        ...(branch === undefined ? {} : { branch }),
        ...(ref === undefined ? {} : { ref }),
        ...(from === undefined ? {} : { from }),
        ...(path === undefined ? {} : { path }),
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(patch === undefined ? {} : { patch }),
      }, caller.callerSessionId))
    },
  }

  const workspace: LayerFsToolSpec = {
    name: 'layerfs_workspace',
    description: '管理 LayerFS Workspace 与 Sandbox：mount 将分支挂载到 sandbox 或 host（需 sandbox 或 host:true）；exec 在 workspace（形如 tests:agent）执行一条命令并返回 exit_code/stdout/stderr；status/changes 查看未提交变化；commit 将变化提交到分支；unmount 结束 Workspace；list 列出已挂载 Workspace。',
    parameters: objectSchema({
      action: { type: 'string', enum: WORKSPACE_ACTIONS },
      project: { type: 'string', description: '项目引用 <store>/<project>；mount 必填' },
      branch: { type: 'string', description: '分支名；mount 必填' },
      sandbox: { type: 'string', description: 'Sandbox 名称；mount 或 list 使用' },
      name: { type: 'string', description: 'Workspace 名称，省略为分支名' },
      workspace: { type: 'string', description: 'Workspace 引用 <sandbox>:<name>；exec/status/changes/commit/unmount 必填' },
      host: { type: 'boolean', description: 'mount 时直接挂载到本机（不需要 Sandbox）' },
      path: { type: 'string', description: 'host 挂载的空目录绝对路径，或 status 限定的项目内路径' },
      command: { type: 'string', description: 'exec 要执行的 bash 命令行' },
      cwd: { type: 'string', description: 'exec 在 Workspace 内的相对起始目录' },
      env: { type: 'array', items: { type: 'string' }, description: 'exec 的环境变量 KEY=VALUE 列表' },
      message: { type: 'string', description: 'commit 的 Commit 说明' },
      expected: { type: 'string', description: 'commit 时要求分支头等于该 Commit' },
      discard: { type: 'boolean', description: 'unmount 时丢弃未提交变化' },
      force: { type: 'boolean', description: 'commit 强制覆盖/省略或 unmount 取消运行中命令' },
      timeoutMs: { type: 'integer', description: 'exec 超时毫秒数 1000-1800000，默认 600000' },
      limit: { type: 'integer', description: 'list 每页条数 1-1000' },
      cursor: { type: 'string', description: 'list 翻页游标' },
    }, ['action']),
    execute: async (args, caller) => {
      const action = readEnum(args, 'action', WORKSPACE_ACTIONS)
      const project = readString(args, 'project', false)
      const branch = readString(args, 'branch', false)
      const sandbox = readString(args, 'sandbox', false)
      const name = readString(args, 'name', false)
      const workspaceRef = readString(args, 'workspace', false)
      const host = readBoolean(args, 'host')
      const path = readString(args, 'path', false)
      const command = readString(args, 'command', false, true)
      const cwd = readString(args, 'cwd', false)
      const env = readStringArray(args, 'env')
      const message = readString(args, 'message', false, true)
      const expected = readString(args, 'expected', false)
      const discard = readBoolean(args, 'discard')
      const force = readBoolean(args, 'force')
      const timeoutMs = readInteger(args, 'timeoutMs')
      const limit = readInteger(args, 'limit')
      const cursor = readString(args, 'cursor', false)
      return toolRecord(await service.workspace({
        action,
        ...(project === undefined ? {} : { project }),
        ...(branch === undefined ? {} : { branch }),
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(name === undefined ? {} : { name }),
        ...(workspaceRef === undefined ? {} : { workspace: workspaceRef }),
        ...(host === undefined ? {} : { host }),
        ...(path === undefined ? {} : { path }),
        ...(command === undefined ? {} : { command }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined ? {} : { env }),
        ...(message === undefined ? {} : { message }),
        ...(expected === undefined ? {} : { expected }),
        ...(discard === undefined ? {} : { discard }),
        ...(force === undefined ? {} : { force }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      }, caller.callerSessionId))
    },
  }

  const checkpoint: LayerFsToolSpec = {
    name: 'layerfs_checkpoint',
    description: '持久化或恢复 Agent 状态（LayerFS 2.0）：save 将 state 序列化写入 /.agentos/agents/<agentId>/state.json 并生成 Commit，可同时保存具名 label 快照；restore 读取 state（或指定 label 快照）并解析返回；list 返回状态文件历史与 checkpoint 列表。',
    parameters: objectSchema({
      action: { type: 'string', enum: CHECKPOINT_ACTIONS },
      project: { type: 'string', description: '项目引用 <store>/<project>' },
      branch: { type: 'string', description: '保存或读取状态的 Agent 分支' },
      agentId: { type: 'string', description: 'Agent 标识，用作状态目录名' },
      label: { type: 'string', description: '可选具名 checkpoint 快照名' },
      state: { description: 'save 时要持久化的 JSON 状态值' },
      message: { type: 'string', description: 'save 的 Commit 说明' },
    }, ['action', 'project', 'branch', 'agentId']),
    execute: async (args, caller) => {
      const action = readEnum(args, 'action', CHECKPOINT_ACTIONS)
      const label = readString(args, 'label', false)
      const message = readString(args, 'message', false, true)
      let state: unknown
      if (action === 'save') {
        if (!('state' in args) || args.state === undefined) invalidArgument('checkpoint save 需要 state')
        state = args.state
      }
      return toolRecord(await service.checkpoint({
        action,
        project: readString(args, 'project', true) ?? '',
        branch: readString(args, 'branch', true) ?? '',
        agentId: readString(args, 'agentId', true) ?? '',
        ...(label === undefined ? {} : { label }),
        ...(state === undefined ? {} : { state }),
        ...(message === undefined ? {} : { message }),
      }, caller.callerSessionId))
    },
  }

  return [status, init, branch, file, history, workspace, checkpoint]
}
