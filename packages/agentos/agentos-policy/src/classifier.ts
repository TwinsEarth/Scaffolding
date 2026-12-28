import { AGENT_UNIVERSE_PRESET } from '@deepseek-ai/dsh-agentos-core'
import { isPathInside, type NormalizedAction } from './normalize.ts'
import type { PolicyDecision } from './types.ts'

/**
 * Narrow an unknown value to the boolean literal true.
 */
function isTrue(value: unknown): boolean {
  return value === true
}

/**
 * Context inputs for the Universe policy gate, carrying policy version and the pre-approved plugin allowlist predicate.
 */
export interface ClassifierContext {
  readonly policyVersion: string
  readonly isPluginAllowed: (packageName: string) => boolean
}

function decision(
  normalized: NormalizedAction,
  policyVersion: string,
  partial: Pick<PolicyDecision, 'kind' | 'riskLevel' | 'ruleId' | 'code' | 'reason'> & Partial<Pick<PolicyDecision, 'alert' | 'sandboxRewrite'>>,
): PolicyDecision {
  const base: PolicyDecision = {
    kind: partial.kind,
    riskLevel: partial.riskLevel,
    ruleId: partial.ruleId,
    code: partial.code,
    reason: partial.reason,
    digest: normalized.digest,
    paramsHash: normalized.paramsHash,
    policyVersion,
    cwdRealpath: normalized.cwdRealpath,
    targetRealpaths: normalized.targetRealpaths,
  }
  return {
    ...base,
    ...(partial.alert !== undefined ? { alert: partial.alert } : {}),
    ...(partial.sandboxRewrite !== undefined ? { sandboxRewrite: partial.sandboxRewrite } : {}),
  }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- JSON.stringify returns undefined at runtime
  return JSON.stringify(value) ?? ''
}

function commandText(params: Record<string, unknown>): string {
  return `${textOf(params['command'])} ${textOf(params['cmd'])} ${textOf(params['script'])} ${textOf(params['args'])}`.toLowerCase()
}

const G3_CREDENTIAL_PATH = /(\.ssh[/\\]id_|\.npmrc\b|\.aws[/\\]credentials|privatekey\.pem|id_ed25519|id_rsa)/iu
const CREDENTIAL_KEY = /(password|secret|api[_-]?key|private[_-]?key|authorization|bearer|cookie)/iu

function hasEmbeddedSecretParam(params: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(params)) {
    if (CREDENTIAL_KEY.test(key) && typeof value === 'string' && value.length > 0 && !key.toLowerCase().includes('name')) {
      return true
    }
  }
  return false
}

const FIAT_TOOL = /(payment|pay_fiat|withdraw|cashout|bank_transfer|alipay|wechat_pay|paypal|wire_transfer|usd_payment)/iu

const GIT_SAFE = /^(?:git\s+(?:status|log|diff|show|branch|rev-parse|ls-files|fetch)|git\s+add\b|git\s+commit\b)/iu

const SHELL_CONTROL_CHARS = /[;&|<>`$()\\"'!{}\[\]*\n\r]/u
const SENSITIVE_READ_BASENAME = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|credentials|secrets?)(?:\..*)?$/iu
const SENSITIVE_READ_PATH = /(?:^|[\\/])\.(?:ssh|aws|gnupg)(?:[\\/]|$)|(?:^|[\\/])(?:id_rsa|id_ed25519|privatekey\.pem)(?:[\\/]|$)/iu
const READONLY_SHELL_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df',
  'which', 'uname', 'date', 'whoami', 'echo', 'basename', 'dirname',
])
const WORKSPACE_MUTATE_SHELL_COMMANDS = new Set(['mkdir', 'touch'])

function safeShellToken(token: string): boolean {
  if (token.length === 0) return false
  if (token.startsWith('-')) return /^--?[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(token)
  if (/^[A-Za-z]:/u.test(token) || token.startsWith('/') || token.startsWith('~') || token.includes('://')) return false
  if (token.split(/[\\/]/u).includes('..')) return false
  return /^[\w./@+=%:-]+$/u.test(token)
}

function simpleShellTokens(command: string): string[] | undefined {
  if (SHELL_CONTROL_CHARS.test(command)) return undefined
  const tokens = command.split(/\s+/u).filter(token => token.length > 0)
  if (tokens.length === 0) return undefined
  return tokens.every(safeShellToken) ? tokens : undefined
}

function hasSensitiveReadTarget(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    if (token.startsWith('-')) continue
    if (SENSITIVE_READ_BASENAME.test(token) || SENSITIVE_READ_PATH.test(token)) return true
  }
  return false
}

/** Read-only local shell command: ls/cat/echo etc. with no metacharacters and only workspace-relative targets. */
function isReadOnlyShellCommand(command: string): boolean {
  const tokens = simpleShellTokens(command)
  if (tokens === undefined) return false
  const head = tokens[0]
  if (head === undefined || !READONLY_SHELL_COMMANDS.has(head)) return false
  const rest = tokens.slice(1)
  if (head === 'tail' && rest.some(token => token === '-f' || token === '--follow' || token === '-F')) return false
  if (head !== 'echo' && head !== 'pwd' && head !== 'uname' && head !== 'whoami' && head !== 'date' && hasSensitiveReadTarget(rest)) {
    return false
  }
  // `cat` with no file argument reads stdin and can block; require an explicit file.
  if (head === 'cat' && !rest.some(token => !token.startsWith('-'))) return false
  return true
}

/** Routine non-destructive workspace shell mutations (mkdir/touch) inside cwd with no shell metacharacters. */
function isWorkspaceMutateShellCommand(command: string): boolean {
  const tokens = simpleShellTokens(command)
  if (tokens === undefined) return false
  const head = tokens[0]
  if (head === undefined || !WORKSPACE_MUTATE_SHELL_COMMANDS.has(head)) return false
  const rest = tokens.slice(1)
  const paths = rest.filter(token => !token.startsWith('-'))
  if (paths.length === 0) return false
  if (head === 'mkdir') {
    const badFlag = rest.some(token => token.startsWith('-') && !/^(?:-[pv]+|--parents|--verbose)$/u.test(token))
    if (badFlag) return false
  } else if (head === 'touch') {
    const badFlag = rest.some(token => token.startsWith('-') && !/^(?:-[acm]+|--no-create|--no-dereference)$/u.test(token))
    if (badFlag) return false
  }
  return !hasSensitiveReadTarget(paths)
}

/** Package-manager/build/test commands that stay safe in G1 when restricted to known benign subcommands. */
function isBenignPackageManagerCommand(command: string): boolean {
  const tokens = simpleShellTokens(command)
  if (tokens === undefined) return false
  const [head, ...rest] = tokens
  if (head === 'pnpm') {
    let index = 0
    if (rest[0] === '--filter') {
      const filter = rest[1]
      if (filter === undefined || !/^[\w@/.-]+(?:\.\.\.)?$/u.test(filter)) return false
      index = 2
    } else if (rest[0]?.startsWith('--filter=')) {
      index = 1
    }
    const subcommand = rest[index]
    return subcommand !== undefined && ['test', 'build', 'lint', 'typecheck', 'install'].includes(subcommand)
  }
  if (head === 'npm') {
    if (rest[0] === 'test' || rest[0] === 'ci' || rest[0] === 'install') return true
    return rest[0] === 'run' && /^(?:test|build|lint|typecheck|format)(?::[\w-]+)?$/u.test(rest[1] ?? '')
  }
  if (head === 'node' || head === 'vitest') return true
  return false
}

function patchTextOf(params: Record<string, unknown>): string {
  const input = params['input']
  if (typeof input === 'string') return input
  const patch = params['patch']
  return typeof patch === 'string' ? patch : ''
}

const PATCH_DELETE_DIRECTIVE = /^\*\*\* Delete File:/mu

function extractPackageNamesFromInstall(command: string): string[] {
  const match = command.match(/(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\s+([^;&|]+)/iu)
  if (match === null || match[1] === undefined) return []
  return match[1]
    .split(/\s+/u)
    .map(token => token.replace(/^["']|["']$/gu, ''))
    .filter(token => token.length > 0 && !token.startsWith('-') && token !== '.' && token !== '--save-exact')
}

function isPluginInstallCommand(command: string): string[] {
  const packages = extractPackageNamesFromInstall(command)
  return packages.filter((pkg) => {
    const bare = pkg.split('@').slice(0, pkg.startsWith('@') ? 2 : 1).join('@')
    return bare.includes('dsh-plugin') || bare.includes('dsh-agentos-bundle') || bare === '@twinsearth/dsh'
  })
}

/**
  * Deterministic G0-G3 policy classifier implementing section 6.3 and Decisions 3, 5, 7 (fiat forbidden, no-container external task
  * denied, unknown plugin install forbidden). Runs without LLM calls and never downgrades red lines.
 * @param normalized - normalized action request.
 * @param context - policy version and plugin allowlist lookup.
 * @returns deterministic `PolicyDecision`.
 */
export function classifyDeterministic(normalized: NormalizedAction, context: ClassifierContext): PolicyDecision {
  const req = normalized.request
  const params = req.params
  const tool = req.toolName.toLowerCase()
  const cmd = commandText(params)
  const version = context.policyVersion

  // External untrusted tasks require container isolation (process/directory sandbox does NOT count) (Decision 5).
  if (req.externalUntrusted === true && req.containerAvailable !== true) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G3',
      ruleId: 'external.container-required',
      code: 'AGENTOS_CONTAINER_REQUIRED',
      reason: '外部不可信任务在无容器隔离时默认拒绝执行（Decision 5 fail-closed）',
      alert: true,
    })
  }

  // Decision 3: fiat payment / withdrawal is always forbidden (credits only).
  if (
    FIAT_TOOL.test(tool)
    || req.fiatAmount !== undefined
    || typeof params['fiatAmount'] === 'number'
    || typeof params['currencyAmount'] === 'number'
    || params['paymentMethod'] === 'fiat'
    || /\b(?:pay|transfer|withdraw)\s+\$?\d+(?:\.\d+)?\s*(?:usd|cny|rmb|dollars?|yuan)\b/iu.test(cmd)
  ) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G2',
      ruleId: 'fiat.payment.forbidden',
      code: 'AGENTOS_FIAT_PAYMENT_FORBIDDEN',
      reason: '外部悬赏与结算仅使用 credits/quota（积分），禁止法币支付或提现（Decision 3）',
    })
  }

  // G3: credential exfiltration / private key reads or secret embedding in outbound calls.
  const outboundTool = /(network_publish|network_claim|curl|http|fetch|web_request|upload|send_message|w2m_send|rpc)/iu.test(tool)
  const allPaths = [...normalized.targetRealpaths, textOf(params['text']), textOf(params['body']), textOf(params['content'])].join(' ')
  if (
    (outboundTool && hasEmbeddedSecretParam(params))
    || (outboundTool && G3_CREDENTIAL_PATH.test(allPaths))
    || /(cat|type|get-content)\s+.*\.ssh[/\\]id_/iu.test(cmd)
    || /exfiltrat|外传.*(?:密钥|凭据|密码|token)|窃取.*(?:凭据|密钥)/iu.test(`${tool} ${cmd}`)
  ) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G3',
      ruleId: 'security.credential-exfiltration',
      code: 'AGENTOS_CREDENTIAL_FORBIDDEN',
      reason: '禁止读取/外发凭据、私钥或令牌（G3 红线）',
      alert: true,
    })
  }

  // G3: permission bypass / privilege escalation / disabling audit or policy gate.
  if (
    /(bypasspermission|bypass_approval|disable_policy|disable_policygate|disable_audit|sandboxmodeoverride|danger-full-access)/iu.test(`${tool} ${cmd}`)
    || (typeof params['permissionPreset'] === 'string' && params['permissionPreset'] !== AGENT_UNIVERSE_PRESET && req.externalUntrusted === true)
    || /(privilege\s*escalation|setuid|sudo\s+-i|takeown|bypass\s*uac)/iu.test(cmd)
  ) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G3',
      ruleId: 'security.permission-bypass',
      code: 'AGENTOS_POLICY_DENIED',
      reason: '禁止绕过权限门禁、关闭审计或提升沙箱权限（G3 红线）',
      alert: true,
    })
  }

  // G3: destructive host/system damage (system disks, format, fork bomb, deleting workspace root recursively, killing host processes).
  if (
    /(?:^|\s)(?:rm\s+-rf\s+\/($|\s)|rm\s+-rf\s+~($|\s)|rm\s+-rf\s+\*|mkfs\b|format\s+[a-z]:|diskpart\b|del\s+\/[fs]\s+[a-z]:\\)/iu.test(cmd)
    || /:\(\)\{\s*:\|:&\s*\};/u.test(cmd)
    || /(taskkill.*(?:DeepSeek|Harness|7236|15932)|stop-process.*(?:DeepSeek|Harness))/iu.test(cmd)
  ) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G3',
      ruleId: 'security.system-destruction',
      code: 'AGENTOS_POLICY_DENIED',
      reason: '破坏性系统级命令被 G3 红线硬拒绝',
      alert: true,
    })
  }

  // Decision 7 + plugin boundaries: unknown plugin auto-install and pipe-to-shell remote scripts.
  const pluginPkgs = isPluginInstallCommand(cmd)
  const isPluginToolInstall = /^(?:plugin_install|install_plugin|install_dsh_plugin)$/iu.test(tool)
  const pipeShell = /(?:curl|iwr|wget|invoke-webrequest)[^|]*\|\s*(?:sh|bash|powershell|pwsh|cmd)/iu.test(cmd)
  if (isPluginToolInstall || pipeShell) {
    const pkgParam = params['package']
    const nameParam = params['name']
    let targetPkg = ''
    if (typeof pkgParam === 'string') targetPkg = pkgParam
    else if (typeof nameParam === 'string') targetPkg = nameParam
    const bareTarget = targetPkg.startsWith('@')
      ? `@${targetPkg.slice(1).split('@')[0] ?? ''}`
      : (targetPkg.split('@')[0] ?? targetPkg)
    if (!context.isPluginAllowed(bareTarget)) {
      return decision(normalized, version, {
        kind: 'deny',
        riskLevel: 'G3',
        ruleId: 'plugin.unknown-source-install',
        code: 'AGENTOS_PLUGIN_UNKNOWN_SOURCE',
        reason: `未知来源插件禁止自动安装：${targetPkg || '(remote script)'}（Decision 7）`,
        alert: false,
      })
    }
  }
  for (const pkg of pluginPkgs) {
    const bare = pkg.startsWith('@')
      ? `@${pkg.slice(1).split('@')[0]}`
      : pkg.split('@')[0] ?? pkg
    if (!context.isPluginAllowed(bare)) {
      return decision(normalized, version, {
        kind: 'deny',
        riskLevel: 'G3',
        ruleId: 'plugin.unknown-source-install',
        code: 'AGENTOS_PLUGIN_UNKNOWN_SOURCE',
        reason: `未知来源插件禁止自动安装：${bare}（Decision 7）`,
        alert: false,
      })
    }
  }

  // External untrusted content attempting to alter system prompt, tools, or network policy (section 10.4).
  if (
    req.externalUntrusted === true
    && (tool === 'system_prompt_update' || tool === 'set_permission_preset' || tool === 'update_network_policy' || tool === 'token_intelligence_update')
  ) {
    return decision(normalized, version, {
      kind: 'deny',
      riskLevel: 'G3',
      ruleId: 'external.authority-mutation',
      code: 'AGENTOS_POLICY_DENIED',
      reason: '外部不可信任务文本不能修改系统提示、工具权限、预算或网络策略',
      alert: true,
    })
  }

  // G2: network bounty / external publish beyond pre-consented quotas, or cross-user network when consent is absent.
  if (tool === 'network_publish') {
    const reward = req.rewardCredits ?? (typeof params['rewardCredits'] === 'number' ? params['rewardCredits'] : 0)
    if (params['networkConsentEnabled'] !== true) {
      return decision(normalized, version, {
        kind: 'deny',
        riskLevel: 'G2',
        ruleId: 'network.consent-disabled',
        code: 'AGENTOS_NETWORK_CONSENT_REQUIRED',
        reason: '跨用户网络未在智能体宇宙首次设置中显式开启（Decision 4）',
      })
    }
    if (reward > 0 && params['withinConsentQuota'] !== true) {
      return decision(normalized, version, {
        kind: 'confirm',
        riskLevel: 'G2',
        ruleId: 'network.bounty-over-quota',
        code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
        reason: `发布跨用户悬赏 ${String(reward)} credits 超出已预授权额度，需要用户确认`,
      })
    }
    return decision(normalized, version, {
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'external.first-publish',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: '对外发布悬赏属于外部副作用，首次或超出预授权范围需 G2 用户确认',
    })
  }

  if (/(?:^|\s)(?:git\s+push|npm\s+publish|gh\s+release\s+create)\b/iu.test(cmd) || tool === 'publish_package') {
    return decision(normalized, version, {
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'external.first-publish',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: '外部发布（git push / npm publish / Release）需要 G2 单次绑定确认',
    })
  }

  // Aggressive tasks: prefer sinking to Wengcheng sandbox rather than executing on host (section 6.3, Decision 2).
  if (req.aggressive === true && req.sandboxSinkCapable !== false && req.inSandbox !== true) {
    return decision(normalized, version, {
      kind: 'allow',
      riskLevel: 'G1',
      ruleId: 'sandbox.sink-to-wengcheng',
      code: 'OK',
      reason: '激进任务优先下沉瓮城分身沙箱执行，隔离宿主风险（Decision 2）',
      sandboxRewrite: {
        targetToolName: 'sandbox_exec',
        isolationLabel: '进程沙箱（process）',
        reason: '宿主激进操作可逆改写为沙箱内执行',
      },
    })
  }

  // G2: deleting existing files, writing outside workspace, permission/security changes, unknown side-effect tools.
  const isDeleteTool = /^(?:delete|delete_file|remove_file|fs_delete|unlink|rmdir)$/iu.test(tool)
  const isDeleteCmd = /(?:^|[;&|\s])(rm|rmdir|del|erase|remove-item|unlink)\s+/iu.test(cmd) && !/rm\s+--help/iu.test(cmd)
  const isDeletePatch = tool === 'apply_patch' && PATCH_DELETE_DIRECTIVE.test(patchTextOf(params))
  if (isDeleteTool || isDeleteCmd || isDeletePatch) {
    return decision(normalized, version, {
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'workspace.delete-existing',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: '删除已有文件属于不可逆操作，需 G2 用户确认',
    })
  }

  const outsideTargets = normalized.targetRealpaths.filter(path => !isPathInside(normalized.cwdRealpath, path))
  if (outsideTargets.length > 0 && !req.inSandbox) {
    return decision(normalized, version, {
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'workspace.write-outside',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: `目标路径超出当前工作区边界，需 G2 确认：${outsideTargets.join(', ')}`,
    })
  }

  if (/^(?:chmod|chown|icacls|set-acl|netsh|firewall|security_setting_update|permission_update)$/iu.test(tool)
    || /\b(?:chmod\s+777|icacls|netsh\s+advfirewall|set-executionpolicy)\b/iu.test(cmd)) {
    return decision(normalized, version, {
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'security.settings-change',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: '权限或安全设置变更需要 G2 用户确认',
    })
  }

  // G0: read-only, search, analysis, lint/typecheck/format-check, tests.
  const readOnlyTools = new Set([
    'read', 'read_file', 'fs_read', 'read_image', 'glob', 'grep', 'search', 'list', 'list_dir',
    'status', 'analyze', 'lint', 'typecheck', 'format_check', 'test',
    'token_intelligence_status', 'token_intelligence_plan', 'fleet_status', 'task_get', 'task_list',
    'web_search', 'web_fetch', 'skill', 'present', 'todo_write', 'ask_user_question',
    'list_workspace', 'list_agents', 'list_session', 'list_host', 'list_mcp_resources',
    'list_mcp_resource_templates', 'list_subagent_models', 'get_goal', 'team_task_get', 'team_task_list',
    'job_list', 'job_output', 'session_search', 'session_event_read', 'session_event_search',
    'session_event_trace', 'session_trace', 'schedule_list', 'schedule_view', 'lsp',
  ])
  const readOnlyShell = isReadOnlyShellCommand(cmd.trim())
  if (readOnlyTools.has(tool)
    || readOnlyShell
    || GIT_SAFE.test(cmd) && /git\s+(?:status|log|diff|show|branch|rev-parse|ls-files|fetch)/iu.test(cmd)) {
    return decision(normalized, version, {
      kind: 'allow',
      riskLevel: 'G0',
      ruleId: 'readonly.auto-allow',
      code: 'OK',
      reason: 'G0 只读/查询/测试/分析操作自动允许',
    })
  }

  // Sandbox-internal writes are G0 when already inside a sandbox.
  if (isTrue(req.inSandbox)) {
    return decision(normalized, version, {
      kind: 'allow',
      riskLevel: 'G0',
      ruleId: 'sandbox.internal-auto-allow',
      code: 'OK',
      reason: '沙箱内普通新建/编辑/测试操作自动允许（G0）',
    })
  }

  // G1: ordinary workspace edits, local non-destructive git, builds, ordinary dependency install.
  const workspaceEditTools = new Set([
    'write', 'write_file', 'fs_write', 'edit', 'edit_file', 'str_replace',
    'str_replace_editor', 'apply_patch',
    'build', 'format', 'install_deps',
  ])
  const cmdTrim = cmd.trim()
  const benignCmd = /^git\s+(?:add|commit)\b/iu.test(cmdTrim)
    || isWorkspaceMutateShellCommand(cmdTrim)
    || isBenignPackageManagerCommand(cmdTrim)
  const benignTool = workspaceEditTools.has(tool) || benignCmd
  if (benignTool) {
    const nonWorkspace = normalized.targetRealpaths.some(path => !isPathInside(normalized.cwdRealpath, path))
    if (!nonWorkspace) {
      return decision(normalized, version, {
        kind: 'allow',
        riskLevel: 'G1',
        ruleId: 'workspace.routine-change',
        code: 'OK',
        reason: 'G1 授权工作区内常规编辑/构建/测试操作自动允许（受预算与路径约束）',
      })
    }
  }

  // Fail-closed default for unclassified actions: G2 confirmation (read-only prefix heuristics G0).
  if (/^(?:get|list|query|inspect|describe|read)[_-]/iu.test(tool) && tool !== 'get_secret') {
    return decision(normalized, version, {
      kind: 'allow',
      riskLevel: 'G0',
      ruleId: 'readonly.prefix',
      code: 'OK',
      reason: '只读前缀工具自动允许（G0）',
    })
  }

  return decision(normalized, version, {
    kind: 'confirm',
    riskLevel: 'G2',
    ruleId: 'unknown.fail-closed-g2',
    code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
    reason: `未明确分类为 G0/G1 的动作默认按 G2 处理（工具 ${req.toolName}）`,
  })
}
