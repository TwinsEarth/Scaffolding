/**
 * TeamAgent directory: local account/password authentication (scrypt hashes and
 * hashed session tokens), projects, members, roles, capabilities and themes.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/directory
 */

import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { sha256Hex, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText } from './errors.ts'
import { TeamStateFile } from './io.ts'

/** Supported UI themes. */
export type TeamTheme = 'light' | 'dark' | 'system'

/** Supported admin languages. */
export type TeamLocale = 'zh-CN' | 'en-US'

/** Project member roles. */
export type TeamProjectRole =
  | 'owner'
  | 'maintainer'
  | 'tech-lead'
  | 'qa-lead'
  | 'design-lead'
  | 'product-lead'
  | 'developer'
  | 'product'
  | 'designer'
  | 'reviewer'
  | 'viewer'

/** Capabilities checked by project-scoped domain services. */
export type TeamProjectCapability =
  | 'chat'
  | 'workspace'
  | 'run'
  | 'approve'
  | 'merge'
  | 'schedule'
  | 'settings'
  | 'manageMembers'

/** Local team account. */
export interface TeamAccount {
  /** Account identifier. */
  readonly id: string
  /** Unique username. */
  readonly username: string
  /** Display name. */
  readonly displayName: string
  /** scrypt password hash (hex). */
  readonly passwordHash: string
  /** Per-account password salt (hex). */
  readonly passwordSalt: string
  /** Preferred admin language. */
  readonly locale: TeamLocale
  /** Preferred theme. */
  readonly theme: TeamTheme
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Account view without password hash fields. */
export type TeamPublicAccount = Omit<TeamAccount, 'passwordHash' | 'passwordSalt'>

/** Durable session record storing only a token hash. */
export interface TeamSession {
  /** Session identifier. */
  readonly id: string
  /** Owning account identifier. */
  readonly accountId: string
  /** SHA-256 of the opaque session token. */
  readonly tokenHash: string
  /** Creation time. */
  readonly createdAt: string
  /** Expiry time. */
  readonly expiresAt: string
}

/** Project member binding. */
export interface TeamProjectMember {
  /** Project identifier. */
  readonly projectId: string
  /** Member/account identifier. */
  readonly memberId: string
  /** Display name. */
  readonly name: string
  /** Project role. */
  readonly role: TeamProjectRole
  /** Join time. */
  readonly addedAt: string
}

/** Team project. */
export interface TeamProject {
  /** Project identifier. */
  readonly id: string
  /** Project name. */
  readonly name: string
  /** Description. */
  readonly description: string
  /** Optional repository URL. */
  readonly repoUrl?: string | undefined
  /** Optional default branch. */
  readonly repoRef?: string | undefined
  /** Default branch for delivery and merge. */
  readonly defaultBranch: string
  /** Project members. */
  readonly members: readonly TeamProjectMember[]
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input to register a local account. */
export interface TeamAccountInput {
  /** Unique username. */
  readonly username: string
  /** Plain password (minimum 8 chars; never logged or stored). */
  readonly password: string
  /** Optional display name. */
  readonly displayName?: string
  /** Optional locale. */
  readonly locale?: TeamLocale
  /** Optional theme. */
  readonly theme?: TeamTheme
}

/** Login result containing an opaque bearer token. */
export interface TeamLoginResult {
  /** Opaque bearer token (returned once; only its hash is stored). */
  readonly token: string
  /** Authenticated account. */
  readonly account: TeamPublicAccount
  /** Session expiry ISO time. */
  readonly expiresAt: string
}

/** Input to create a project. */
export interface TeamProjectInput {
  /** Project identifier. */
  readonly id: string
  /** Project name. */
  readonly name: string
  /** Optional description. */
  readonly description?: string
  /** Optional repository URL. */
  readonly repoUrl?: string
  /** Optional default branch/ref. */
  readonly repoRef?: string
  /** Default branch (defaults to `main`). */
  readonly defaultBranch?: string
  /** Initial owner member identifier. */
  readonly ownerId: string
  /** Optional initial owner display name. */
  readonly ownerName?: string
}

/** Input to add or update a project member. */
export interface TeamMemberInput {
  /** Member identifier. */
  readonly memberId: string
  /** Display name. */
  readonly name: string
  /** Project role. */
  readonly role: TeamProjectRole
}

const THEMES: readonly TeamTheme[] = ['light', 'dark', 'system']
const LOCALES: readonly TeamLocale[] = ['zh-CN', 'en-US']
const ROLES: readonly TeamProjectRole[] = [
  'owner', 'maintainer', 'tech-lead', 'qa-lead', 'design-lead', 'product-lead',
  'developer', 'product', 'designer', 'reviewer', 'viewer',
]

const ROLE_CAPABILITIES: Readonly<Record<TeamProjectRole, readonly TeamProjectCapability[]>> = {
  owner: ['chat', 'workspace', 'run', 'approve', 'merge', 'schedule', 'settings', 'manageMembers'],
  maintainer: ['chat', 'workspace', 'run', 'approve', 'merge', 'schedule', 'settings'],
  'tech-lead': ['chat', 'workspace', 'run', 'approve', 'merge'],
  'qa-lead': ['chat', 'run', 'approve'],
  'design-lead': ['chat', 'approve'],
  'product-lead': ['chat', 'approve', 'schedule'],
  developer: ['chat', 'workspace', 'run', 'approve'],
  product: ['chat'],
  designer: ['chat'],
  reviewer: ['chat', 'approve'],
  viewer: ['chat'],
}

function passwordDigest(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString('hex')
}

function safePasswordEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'hex')
  const rightBuffer = Buffer.from(right, 'hex')
  if (leftBuffer.length !== rightBuffer.length) return false
  return timingSafeEqual(leftBuffer, rightBuffer)
}

/**
 * Durable account, session, project and membership directory.
 */
export class TeamDirectory {
  private readonly state: TeamStateFile<{ accounts: TeamAccount[]; sessions: TeamSession[]; projects: TeamProject[] }>
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly sessionTtlMs: number
  private data: { accounts: TeamAccount[]; sessions: TeamSession[]; projects: TeamProject[] }

  /**
   * Open the directory.
   * @param filePath - JSON state file path.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   * @param sessionTtlMs - session lifetime in milliseconds (default 24h).
   */
  constructor(filePath: string, audit?: AuditLedger, now: () => number = Date.now, sessionTtlMs = 24 * 60 * 60 * 1000) {
    this.state = new TeamStateFile(filePath, 'teamagent.directory', () => ({ accounts: [], sessions: [], projects: [] }))
    this.audit = audit
    this.now = now
    this.sessionTtlMs = sessionTtlMs
    const loaded = this.state.load()
    this.data = {
      accounts: Array.isArray(loaded.accounts) ? loaded.accounts : [],
      sessions: Array.isArray(loaded.sessions) ? loaded.sessions : [],
      projects: Array.isArray(loaded.projects) ? loaded.projects : [],
    }
  }

  /**
   * Register a local account with a scrypt-hashed password.
   * @param input - username, password and optional preferences.
   * @returns sanitized account record (hash fields are retained in storage only).
   */
  registerAccount(input: TeamAccountInput): TeamPublicAccount {
    const username = requireText(input.username, 'account.username')
    if (username.length < 3) failTeam('AGENTOS_TEAMAGENT_INVALID', '用户名至少需要 3 个字符')
    if (this.data.accounts.some(account => account.username.toLowerCase() === username.toLowerCase())) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `用户名已被使用：${username}`)
    }
    if (typeof input.password !== 'string' || input.password.length < 8) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', '密码至少需要 8 个字符')
    }
    const locale = input.locale ?? 'zh-CN'
    const theme = input.theme ?? 'system'
    if (!LOCALES.includes(locale)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的语言：${locale}`)
    if (!THEMES.includes(theme)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的主题：${theme}`)
    const stamp = new Date(this.now()).toISOString()
    const salt = randomBytes(16).toString('hex')
    const account: TeamAccount = {
      id: `acc_${randomUUID()}`,
      username,
      displayName: input.displayName?.trim() || username,
      passwordHash: passwordDigest(input.password, salt),
      passwordSalt: salt,
      locale,
      theme,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.accounts.push(account)
    this.persist()
    this.audit?.append('teamagent.account.register', { accountId: account.id, username }, account.id)
    return this.sanitize(account)
  }

  /**
   * Verify username/password and issue an opaque session token.
   * @param username - account username.
   * @param password - plain password.
   * @returns login result with token.
   */
  login(username: string, password: string): TeamLoginResult {
    const normalized = username.trim().toLowerCase()
    const account = this.data.accounts.find(item => item.username.toLowerCase() === normalized)
    if (account === undefined) {
      this.audit?.append('teamagent.account.login_failed', { username: normalized, reason: 'unknown_account' }, 'system')
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '用户名或密码错误')
    }
    const candidate = passwordDigest(password, account.passwordSalt)
    if (!safePasswordEquals(candidate, account.passwordHash)) {
      this.audit?.append('teamagent.account.login_failed', { username: normalized, reason: 'bad_password' }, account.id)
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '用户名或密码错误')
    }
    const token = randomBytes(32).toString('hex')
    const stampMs = this.now()
    const session: TeamSession = {
      id: `ses_${randomUUID()}`,
      accountId: account.id,
      tokenHash: sha256Hex(token),
      createdAt: new Date(stampMs).toISOString(),
      expiresAt: new Date(stampMs + this.sessionTtlMs).toISOString(),
    }
    this.data.sessions.push(session)
    this.persist()
    this.audit?.append('teamagent.account.login', { accountId: account.id, sessionId: session.id }, account.id)
    return { token, account: this.sanitize(account), expiresAt: session.expiresAt }
  }

  /**
   * Authenticate an opaque session token.
   * @param token - bearer token previously returned by login.
   * @returns owning account.
   */
  authenticate(token: string): TeamPublicAccount {
    const hash = sha256Hex(token)
    const session = this.data.sessions.find(item => item.tokenHash === hash)
    if (session === undefined) failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '会话无效或已过期')
    if (this.now() > Date.parse(session.expiresAt)) {
      this.data.sessions = this.data.sessions.filter(item => item.id !== session.id)
      this.persist()
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '会话无效或已过期')
    }
    const account = this.data.accounts.find(item => item.id === session.accountId)
    if (account === undefined) failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '账号不存在')
    return this.sanitize(account)
  }

  /**
   * Revoke a session token.
   * @param token - bearer token.
   */
  logout(token: string): void {
    const hash = sha256Hex(token)
    const session = this.data.sessions.find(item => item.tokenHash === hash)
    if (session === undefined) return
    this.data.sessions = this.data.sessions.filter(item => item.id !== session.id)
    this.persist()
    this.audit?.append('teamagent.account.logout', { accountId: session.accountId, sessionId: session.id }, session.accountId)
  }

  /**
   * List accounts with hash fields omitted.
   * @returns sanitized accounts.
   */
  listAccounts(): readonly TeamPublicAccount[] {
    return this.data.accounts.map(account => this.sanitize(account))
  }

  /**
   * Update an account's theme.
   * @param accountId - account identifier.
   * @param theme - theme preference.
   * @returns updated sanitized account.
   */
  setAccountTheme(accountId: string, theme: TeamTheme): TeamPublicAccount {
    if (!THEMES.includes(theme)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的主题：${theme}`)
    const account = this.getAccount(accountId)
    const next: TeamAccount = { ...account, theme, updatedAt: new Date(this.now()).toISOString() }
    this.data.accounts = this.data.accounts.map(item => (item.id === accountId ? next : item))
    this.persist()
    return this.sanitize(next)
  }

  /**
   * Update an account's admin language.
   * @param accountId - account identifier.
   * @param locale - language preference.
   * @returns updated sanitized account.
   */
  setAccountLocale(accountId: string, locale: TeamLocale): TeamPublicAccount {
    if (!LOCALES.includes(locale)) failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的语言：${locale}`)
    const account = this.getAccount(accountId)
    const next: TeamAccount = { ...account, locale, updatedAt: new Date(this.now()).toISOString() }
    this.data.accounts = this.data.accounts.map(item => (item.id === accountId ? next : item))
    this.persist()
    return this.sanitize(next)
  }

  /**
   * Create a project with an owner member.
   * @param input - project fields.
   * @returns created project.
   */
  createProject(input: TeamProjectInput): TeamProject {
    const id = requireText(input.id, 'project.id')
    if (this.data.projects.some(project => project.id === id)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `项目标识已存在：${id}`, { projectId: id })
    }
    const ownerId = requireText(input.ownerId, 'project.ownerId')
    const stamp = new Date(this.now()).toISOString()
    const ownerName = input.ownerName?.trim() || this.data.accounts.find(account => account.id === ownerId)?.displayName || ownerId
    const project: TeamProject = {
      id,
      name: requireText(input.name, 'project.name'),
      description: input.description?.trim() ?? '',
      ...(input.repoUrl !== undefined ? { repoUrl: input.repoUrl.trim() } : {}),
      ...(input.repoRef !== undefined ? { repoRef: input.repoRef.trim() } : {}),
      defaultBranch: input.defaultBranch?.trim() || 'main',
      members: [{ projectId: id, memberId: ownerId, name: ownerName, role: 'owner', addedAt: stamp }],
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.data.projects.push(project)
    this.persist()
    this.audit?.append('teamagent.project.create', { projectId: id, ownerId }, ownerId)
    return project
  }

  /**
   * List all projects.
   * @returns projects.
   */
  listProjects(): readonly TeamProject[] {
    return [...this.data.projects]
  }

  /**
   * Get a project by identifier.
   * @param projectId - project identifier.
   * @returns project.
   */
  getProject(projectId: string): TeamProject {
    const found = this.data.projects.find(project => project.id === projectId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `项目不存在：${projectId}`, { projectId })
    return found
  }

  /**
   * Add or update a project member.
   * @param projectId - project identifier.
   * @param input - member binding.
   * @returns updated project.
   */
  upsertMember(projectId: string, input: TeamMemberInput): TeamProject {
    const project = this.getProject(projectId)
    const memberId = requireText(input.memberId, 'member.memberId')
    if (!ROLES.includes(input.role)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的项目角色：${input.role}`, { projectId })
    }
    const name = input.name.trim() || this.data.accounts.find(account => account.id === memberId)?.displayName || memberId
    const stamp = new Date(this.now()).toISOString()
    const existing = project.members.find(member => member.memberId === memberId)
    if (existing?.role === 'owner' && input.role !== 'owner' && project.members.filter(member => member.role === 'owner').length <= 1) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', '项目至少保留一名 owner', { projectId })
    }
    const members = existing === undefined
      ? [...project.members, { projectId, memberId, name, role: input.role, addedAt: stamp }]
      : project.members.map(member => (member.memberId === memberId ? { ...member, name, role: input.role } : member))
    const next: TeamProject = { ...project, members, updatedAt: stamp }
    this.data.projects = this.data.projects.map(item => (item.id === projectId ? next : item))
    this.persist()
    this.audit?.append('teamagent.project.member', { projectId, memberId, role: input.role }, memberId)
    return next
  }

  /**
   * Remove a project member (never the last owner).
   * @param projectId - project identifier.
   * @param memberId - member identifier.
   * @returns updated project.
   */
  removeMember(projectId: string, memberId: string): TeamProject {
    const project = this.getProject(projectId)
    const target = project.members.find(member => member.memberId === memberId)
    if (target === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `项目成员不存在：${memberId}`, { projectId, memberId })
    if (target.role === 'owner' && project.members.filter(member => member.role === 'owner').length <= 1) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', '项目至少保留一名 owner', { projectId })
    }
    const next: TeamProject = {
      ...project,
      members: project.members.filter(member => member.memberId !== memberId),
      updatedAt: new Date(this.now()).toISOString(),
    }
    this.data.projects = this.data.projects.map(item => (item.id === projectId ? next : item))
    this.persist()
    this.audit?.append('teamagent.project.member_remove', { projectId, memberId }, memberId)
    return next
  }

  /**
   * Require project membership.
   * @param projectId - project identifier.
   * @param memberId - member identifier.
   * @returns member binding.
   */
  requireMember(projectId: string, memberId: string): TeamProjectMember {
    const project = this.getProject(projectId)
    const member = project.members.find(item => item.memberId === memberId)
    if (member === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', `用户不是项目成员：${memberId}`, { projectId, memberId })
    }
    return member
  }

  /**
   * Check whether a member holds a project capability.
   * @param projectId - project identifier.
   * @param memberId - member identifier.
   * @param capability - required capability.
   * @returns true when allowed.
   */
  can(projectId: string, memberId: string, capability: TeamProjectCapability): boolean {
    const project = this.getProject(projectId)
    const member = project.members.find(item => item.memberId === memberId)
    if (member === undefined) return false
    return ROLE_CAPABILITIES[member.role].includes(capability)
  }

  /**
   * Require a project capability or throw `AGENTOS_TEAMAGENT_SCOPE_DENIED`.
   * @param projectId - project identifier.
   * @param memberId - member identifier.
   * @param capability - required capability.
   * @returns member binding.
   */
  requireCapability(projectId: string, memberId: string, capability: TeamProjectCapability): TeamProjectMember {
    const member = this.requireMember(projectId, memberId)
    if (!ROLE_CAPABILITIES[member.role].includes(capability)) {
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', `用户角色 ${member.role} 缺少能力：${capability}`, { projectId, memberId, capability })
    }
    return member
  }

  /**
   * Check whether an actor is a project member with the `approve` capability and matches an approver list.
   * An empty approver list still requires project membership and the `approve` capability; non-members never pass.
   * @param projectId - project identifier.
   * @param actorId - actor identifier.
   * @param approvers - allowed identifiers or role names.
   * @returns true when allowed.
   */
  canApprove(projectId: string, actorId: string, approvers: readonly string[]): boolean {
    const project = this.getProject(projectId)
    const member = project.members.find(item => item.memberId === actorId)
    if (member === undefined) return false
    if (!ROLE_CAPABILITIES[member.role].includes('approve')) return false
    if (approvers.length === 0) return true
    return approvers.includes(actorId) || approvers.includes(member.role)
  }

  /**
   * List supported admin languages.
   * @returns locales.
   */
  supportedLocales(): readonly TeamLocale[] {
    return [...LOCALES]
  }

  private getAccount(accountId: string): TeamAccount {
    const account = this.data.accounts.find(item => item.id === accountId)
    if (account === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `账号不存在：${accountId}`, { accountId })
    return account
  }

  private sanitize(account: TeamAccount): TeamPublicAccount {
    return {
      id: account.id,
      username: account.username,
      displayName: account.displayName,
      locale: account.locale,
      theme: account.theme,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  private persist(): void {
    this.state.save(this.data)
  }
}
