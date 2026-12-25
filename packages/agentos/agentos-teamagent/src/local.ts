/**
 * TeamAgent Local: installs the built-in delivery workflow into coding-agent
 * host adapters (Claude Code, CodeBuddy, Codex, Cursor, Pi, DeepSeek Harness,
 * Hermes Agent) and exposes the `/start-devflow "需求"` trigger.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/local
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText } from './errors.ts'
import { writeTextAtomic } from './io.ts'

/** Supported local coding-agent hosts. */
export type TeamLocalHostId = 'claude' | 'codebuddy' | 'codex' | 'cursor' | 'pi' | 'deepseek-harness' | 'hermes'

/** Host adapter definition. */
export interface TeamLocalHostDefinition {
  /** Canonical host identifier. */
  readonly id: TeamLocalHostId
  /** Display name. */
  readonly name: string
  /** Accepted aliases. */
  readonly aliases: readonly string[]
  /** Project-local adapter directory. */
  readonly rootDir: string
  /** Subdirectory holding slash commands/prompts. */
  readonly commandDir: string
  /** Skill subdirectory name. */
  readonly skillDir: string
}

/** Built-in host adapter table. */
export const TEAM_LOCAL_HOSTS: readonly TeamLocalHostDefinition[] = [
  { id: 'claude', name: 'Claude Code', aliases: ['claude-code'], rootDir: '.claude', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
  { id: 'codebuddy', name: 'CodeBuddy', aliases: [], rootDir: '.codebuddy', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
  { id: 'codex', name: 'Codex', aliases: [], rootDir: '.codex', commandDir: 'prompts', skillDir: 'skills/loopforge-delivery' },
  { id: 'cursor', name: 'Cursor', aliases: ['cursor-cli'], rootDir: '.cursor', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
  { id: 'pi', name: 'Pi', aliases: [], rootDir: '.pi', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', aliases: ['dsh'], rootDir: '.dsh', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
  { id: 'hermes', name: 'Hermes Agent', aliases: ['hermes-agent'], rootDir: '.hermes', commandDir: 'commands', skillDir: 'skills/loopforge-delivery' },
]

/** npm invocation descriptor for LoopForge Local. */
export const TEAM_LOCAL_CLI_DESCRIPTOR = {
  packageName: 'loopforge-cli',
  bin: 'loopforge-cli',
  npxCommand: 'npx loopforge-cli install',
  trigger: '/start-devflow "需求"',
} as const

/** Local install options. */
export interface TeamLocalInstallOptions {
  /** Host identifier or alias. */
  readonly host: string
  /** Project directory where adapter directories are written. */
  readonly targetDir: string
  /** Overwrite conflicting existing files when true. */
  readonly force?: boolean
  /** Compute plan without writing. */
  readonly dryRun?: boolean
}

/** One planned/installed file record. */
export interface TeamLocalFileResult {
  /** Path relative to the target directory. */
  readonly relativePath: string
  /** Absolute destination path. */
  readonly path: string
  /** Operation performed or planned. */
  readonly action: 'create' | 'update' | 'skip'
  /** SHA-256 of the desired content. */
  readonly digest: string
  /** Whether an existing file differed from the desired content. */
  readonly conflict: boolean
  /** Optional explanation when skipped. */
  readonly reason?: string
}

/** Install result. */
export interface TeamLocalInstallResult {
  /** Canonical host identifier. */
  readonly host: TeamLocalHostId
  /** Host display name. */
  readonly hostName: string
  /** Target project directory. */
  readonly targetDir: string
  /** Planned/installed file list. */
  readonly files: readonly TeamLocalFileResult[]
  /** Whether any write happened (false for dryRun or no changes). */
  readonly installed: boolean
  /** Whether this was a dry run. */
  readonly dryRun: boolean
  /** Command that triggers the flow after install. */
  readonly runCommand: string
}

/** Uninstall result. */
export interface TeamLocalUninstallResult {
  /** Canonical host identifier. */
  readonly host: TeamLocalHostId
  /** Target project directory. */
  readonly targetDir: string
  /** Removed (or to-be-removed) file paths. */
  readonly removed: readonly string[]
  /** Missing/already absent file paths. */
  readonly missing: readonly string[]
  /** Whether this was a dry run. */
  readonly dryRun: boolean
}

/**
 * Resolve a host identifier or alias to its definition.
 * @param host - host id or alias.
 * @returns host definition.
 */
export function resolveTeamLocalHost(host: string): TeamLocalHostDefinition {
  const normalized = requireText(host, 'local.host').toLowerCase()
  for (const candidate of TEAM_LOCAL_HOSTS) {
    if (candidate.id === normalized) return candidate
    if (candidate.aliases.some(alias => alias === normalized)) return candidate
  }
  failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的本地宿主：${host}`, { host, supported: TEAM_LOCAL_HOSTS.map(item => item.id) })
}

/**
 * List supported host definitions.
 * @returns host table.
 */
export function listTeamLocalHosts(): readonly TeamLocalHostDefinition[] {
  return TEAM_LOCAL_HOSTS
}

/**
 * Detect hosts whose adapter root directories already exist under a project.
 * @param targetDir - project directory to inspect.
 * @returns matching host definitions.
 */
export function detectTeamLocalHosts(targetDir: string): readonly TeamLocalHostDefinition[] {
  const root = resolve(requireText(targetDir, 'local.targetDir'))
  return TEAM_LOCAL_HOSTS.filter(host => existsSync(resolve(root, host.rootDir)))
}

/**
 * Build the built-in delivery skill markdown installed into hosts.
 * @returns skill markdown.
 */
export function buildTeamLocalSkillMarkdown(): string {
  return [
    '---',
    'name: loopforge-delivery',
    'description: LoopForge 内置交付流程：需求澄清、方案设计、最小实现、客观验证门禁、评审批次与人工验收。',
    '---',
    '',
    '# LoopForge Delivery Flow',
    '',
    '本技能把交付流程固化为可重复执行的工程 SOP，触发命令：`/start-devflow "需求"`。',
    '',
    '## 节点与职责',
    '',
    '1. **clarify（规划）**：复述需求、列出验收标准、未知项与假设；有阻塞性不确定先提问。',
    '2. **design（架构）**：说明改动边界、接口/数据变化、回退方式与风险点。',
    '3. **implement（实现）**：最小完整改动，不扩大范围，不顺手重构无关代码。',
    '4. **verify（客观门禁）**：运行真实可用的 typecheck / lint / test / build 命令；只认退出码 0，不通过必须修复或如实报告。',
    '5. **review（评审）**：按需求验收标准逐条核对改动与验证证据，指出缺口。',
    '6. **approve（人工验收）**：发布、合并、关单等不可逆动作必须等待人工明确批准。',
    '',
    '## 产物与交接',
    '',
    '- `plan.md`：范围、验收标准、假设。',
    '- `design.md`：改动点、风险、回退路径。',
    '- `changes`：代码改动清单与关键文件。',
    '- `test-report`：执行的命令、退出码、摘要。',
    '- `review`：验收结论与未验证项。',
    '',
    '## 不可逆红线',
    '',
    '- 不擅自合入主干、不关闭 Issue、不直推 main、不修改同事分支。',
    '- 不伪造验证结果；未执行的检查写“未执行”并说明原因。',
    '- 凭据、密钥、Cookie、密码不外传，不写入产物。',
    '',
  ].join('\n')
}

/**
 * Build the `/start-devflow` command/prompt markdown for a host.
 * @param host - resolved host definition.
 * @returns command markdown.
 */
export function buildTeamLocalCommandMarkdown(host: TeamLocalHostDefinition): string {
  return [
    '---',
    `description: 启动 LoopForge 内置交付流程（${host.name} 适配）`,
    '---',
    '',
    '# /start-devflow "需求"',
    '',
    '收到命令后加载 `loopforge-delivery` 技能，按以下顺序执行：',
    '',
    '1. 解析双引号中的需求文本；为空时先询问需求。',
    '2. 先只读检查仓库与现有约定，再输出 clarify 结论与验收标准。',
    '3. 按 design → implement → verify → review 顺序推进；每个阶段保留明确产物。',
    '4. verify 阶段只依据真实命令退出码，失败时修复并重跑。',
    '5. 结束前汇总改动文件、验证命令与退出码、未验证项，并等待人工验收。',
    '',
    '红线：不合入、不关单、不直推 main、不碰同事分支、不伪造验证结果。',
    '',
  ].join('\n')
}

function safeTarget(root: string, relativePath: string): string {
  const absolute = resolve(root, relativePath)
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  if (absolute !== root && !absolute.startsWith(prefix)) {
    failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', `本地安装目标越界：${relativePath}`, { relativePath })
  }
  return absolute
}

function buildHostFiles(host: TeamLocalHostDefinition): Array<{ readonly relativePath: string; readonly content: string }> {
  return [
    {
      relativePath: `${host.rootDir}/skills/loopforge-delivery/SKILL.md`,
      content: buildTeamLocalSkillMarkdown(),
    },
    {
      relativePath: `${host.rootDir}/${host.commandDir}/start-devflow.md`,
      content: buildTeamLocalCommandMarkdown(host),
    },
  ]
}

/**
 * Install the built-in delivery flow into one host adapter under `targetDir`.
 * Existing differing files are never overwritten unless `force` is true.
 * @param options - host, target directory, force/dry-run flags.
 * @returns per-file install result.
 */
export function installTeamLocalFlow(options: TeamLocalInstallOptions): TeamLocalInstallResult {
  const host = resolveTeamLocalHost(options.host)
  const root = resolve(requireText(options.targetDir, 'local.targetDir'))
  const dryRun = options.dryRun === true
  const force = options.force === true
  const files: TeamLocalFileResult[] = []
  let changed = false
  for (const file of buildHostFiles(host)) {
    const absolute = safeTarget(root, file.relativePath)
    const digest = sha256Hex(file.content)
    if (!existsSync(absolute)) {
      files.push({ relativePath: file.relativePath, path: absolute, action: 'create', digest, conflict: false })
      if (!dryRun) writeTextAtomic(absolute, file.content)
      changed = true
      continue
    }
    const existing = readFileSync(absolute, 'utf8')
    if (existing === file.content) {
      files.push({ relativePath: file.relativePath, path: absolute, action: 'skip', digest, conflict: false, reason: 'already up to date' })
      continue
    }
    if (!force) {
      files.push({ relativePath: file.relativePath, path: absolute, action: 'skip', digest, conflict: true, reason: 'existing file differs; pass force to overwrite' })
      continue
    }
    files.push({ relativePath: file.relativePath, path: absolute, action: 'update', digest, conflict: true })
    if (!dryRun) writeTextAtomic(absolute, file.content)
    changed = true
  }
  return {
    host: host.id,
    hostName: host.name,
    targetDir: root,
    files,
    installed: !dryRun && changed,
    dryRun,
    runCommand: TEAM_LOCAL_CLI_DESCRIPTOR.trigger,
  }
}

/**
 * Remove only the files installed by {@link installTeamLocalFlow} for one host.
 * @param options - host, target directory and dry-run flag.
 * @returns removal result.
 */
export function uninstallTeamLocalFlow(options: {
  readonly host: string
  readonly targetDir: string
  readonly dryRun?: boolean
}): TeamLocalUninstallResult {
  const host = resolveTeamLocalHost(options.host)
  const root = resolve(requireText(options.targetDir, 'local.targetDir'))
  const dryRun = options.dryRun === true
  const removed: string[] = []
  const missing: string[] = []
  for (const file of buildHostFiles(host)) {
    const absolute = safeTarget(root, file.relativePath)
    if (!existsSync(absolute)) {
      missing.push(absolute)
      continue
    }
    removed.push(absolute)
    if (!dryRun) rmSync(absolute, { force: true })
  }
  return { host: host.id, targetDir: root, removed, missing, dryRun }
}

/**
 * Render an install summary suitable for CLI output.
 * @param result - install result.
 * @returns plain-text summary lines.
 */
export function formatTeamLocalInstallResult(result: TeamLocalInstallResult): string {
  let mode = 'no changes'
  if (result.dryRun) mode = 'dry-run'
  else if (result.installed) mode = 'installed'
  const lines = [
    `LoopForge Local · ${result.hostName} (${result.host})`,
    `target: ${result.targetDir}`,
    `mode: ${mode}`,
  ]
  for (const file of result.files) {
    const suffix = file.reason !== undefined ? ` (${file.reason})` : ''
    lines.push(`${file.action.toUpperCase().padEnd(6)} ${file.relativePath}${suffix}`)
  }
  lines.push(`trigger: ${result.runCommand}`)
  return lines.join('\n')
}

/**
 * Ensure parent directories exist for a target path (helper for CLI callers).
 * @param path - file path whose parent will be created.
 */
export function ensureTeamLocalParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}
