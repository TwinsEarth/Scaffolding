/**
 * TeamAgent shared chat workbench: one Main Bot per shared conversation, per-conversation
 * executor/model/permission settings, @ mentions, FIFO queued messages, Steer interrupts,
 * generated files for sidebar preview/source/download and workspace checkpointing.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/chat
 */

import { randomUUID } from 'node:crypto'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { TeamUsage } from './artifacts.ts'
import type { TeamApprovalStore } from './approvals.ts'
import type { TeamDirectory } from './directory.ts'
import { failTeam, requireText } from './errors.ts'
import type { TeamExecutorRegistry } from './executors.ts'
import { TeamStateFile } from './io.ts'
import type { TeamPermissionGuard, TeamPermissionMode } from './permissions.ts'
import { priceExecutorUsage } from './ports.ts'
import type { TeamRoleLibrary } from './roles.ts'
import type { TeamSopRunEngine } from './runs.ts'
import type { TeamSopDesigner } from './sop.ts'
import type { TeamSandboxManager, TeamWorkspace } from './sandbox.ts'

/** Default model used when a conversation does not override one. */
export const DEFAULT_TEAM_CHAT_MODEL = 'deepseek-chat'

/** Conversation lifecycle. */
export type TeamConversationStatus = 'active' | 'archived'

/** Shared conversation settings bound to one Main Bot and optional workspace. */
export interface TeamConversation {
  /** Conversation identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Conversation title. */
  readonly title: string
  /** Creator identifier. */
  readonly createdBy: string
  /** Conversation status. */
  readonly status: TeamConversationStatus
  /** Selected coding CLI executor for Main Bot. */
  readonly executorId: string
  /** Selected model for Main Bot. */
  readonly model: string
  /** Selected permission mode for shared operations. */
  readonly permissionMode: TeamPermissionMode
  /** Bound workspace identifier (one-to-one with active workspace). */
  readonly workspaceId?: string | undefined
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input to create a shared conversation. */
export interface TeamConversationCreateInput {
  /** Project identifier. */
  readonly projectId: string
  /** Conversation title. */
  readonly title: string
  /** Creator/member identifier. */
  readonly createdBy: string
  /** Optional executor identifier (must be registered). */
  readonly executorId?: string
  /** Optional model identifier. */
  readonly model?: string
  /** Optional permission mode (defaults to `confirm`). */
  readonly permissionMode?: TeamPermissionMode
  /** Optional workspace identifier to bind one-to-one. */
  readonly workspaceId?: string
}

/** Settings patch for an existing conversation. */
export interface TeamConversationSettingsPatch {
  /** New title. */
  readonly title?: string
  /** New executor identifier. */
  readonly executorId?: string
  /** New model identifier. */
  readonly model?: string
  /** New permission mode. */
  readonly permissionMode?: TeamPermissionMode
  /** New workspace binding; `null` releases the current workspace. */
  readonly workspaceId?: string | null
}

/** Mention categories supported in shared chat. */
export type TeamMentionKind = 'role' | 'skill' | 'requirement' | 'sop' | 'repo'

/** Parsed or explicit @ mention. */
export interface TeamMention {
  /** Mention category. */
  readonly kind: TeamMentionKind
  /** Referenced identifier. */
  readonly ref: string
  /** Optional display label. */
  readonly label?: string
}

/** Generated file preview payloads stored with assistant messages. */
export interface TeamGeneratedFile {
  /** Relative file path shown in the sidebar. */
  readonly path: string
  /** Source text. */
  readonly content: string
  /** Language hint for preview/source rendering. */
  readonly language: string
  /** MIME content type for download. */
  readonly contentType: string
}

/** Message lifecycle status. */
export type TeamChatMessageStatus = 'queued' | 'processing' | 'completed' | 'interrupted' | 'failed'

/** Message roles in a shared conversation. */
export type TeamChatRole = 'user' | 'assistant' | 'system'

/** Durable chat message. */
export interface TeamChatMessage {
  /** Message identifier. */
  readonly id: string
  /** Conversation identifier. */
  readonly conversationId: string
  /** Project identifier. */
  readonly projectId: string
  /** Author identifier (`main-bot` for assistant replies). */
  readonly authorId: string
  /** Message role. */
  readonly role: TeamChatRole
  /** Message text. */
  readonly content: string
  /** Parsed and explicit mentions. */
  readonly mentions: readonly TeamMention[]
  /** Whether the message was sent as a Steer interrupt. */
  readonly steer: boolean
  /** Message status. */
  readonly status: TeamChatMessageStatus
  /** Originating user message for assistant replies. */
  readonly replyToMessageId?: string | undefined
  /** SOP run dispatched by Main Bot when applicable. */
  readonly runId?: string | undefined
  /** Approval identifier when the message produced a pending gate. */
  readonly approvalId?: string | undefined
  /** Generated files available in the sidebar preview/source/download. */
  readonly generatedFiles: readonly TeamGeneratedFile[]
  /** Model used for assistant reply token accounting. */
  readonly model?: string | undefined
  /** Priced token usage for assistant replies. */
  readonly usage?: TeamUsage | undefined
  /** Failure message when status is failed. */
  readonly error?: string | undefined
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
  /** Completion/interruption time. */
  readonly completedAt?: string | undefined
}

/** Input to send a user message into shared chat. */
export interface TeamChatSendInput {
  /** Conversation identifier. */
  readonly conversationId: string
  /** Member sending the message. */
  readonly authorId: string
  /** Message content. */
  readonly content: string
  /** Optional explicit mentions in addition to parsed `@kind:ref` tokens. */
  readonly mentions?: readonly TeamMention[]
}

/** Reply returned by a Main Bot handler. */
export interface TeamMainBotReply {
  /** Reply text. */
  readonly content: string
  /** Optional dispatched run identifier. */
  readonly runId?: string
  /** Optional created approval identifier. */
  readonly approvalId?: string
  /** Optional generated files. */
  readonly generatedFiles?: readonly TeamGeneratedFile[]
  /** Optional raw token usage reported by the handler. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
}

/** Context handed to a Main Bot handler. */
export interface TeamMainBotContext {
  /** User message being handled. */
  readonly message: TeamChatMessage
  /** Conversation settings snapshot. */
  readonly conversation: TeamConversation
  /** Abort signal triggered by Steer or cancellation. */
  readonly signal: AbortSignal
}

/** Main Bot handler port; defaults to the deterministic control-plane handler. */
export type TeamMainBotHandler = (context: TeamMainBotContext) => Promise<TeamMainBotReply>

/** Chat service options. */
export interface TeamChatServiceOptions {
  /** Team directory for membership and capability checks. */
  readonly directory: TeamDirectory
  /** Executor registry for validating selected executors. */
  readonly executors: TeamExecutorRegistry
  /** Role library for @role mentions. */
  readonly roles?: TeamRoleLibrary
  /** SOP designer for @sop mentions. */
  readonly sops?: TeamSopDesigner
  /** Run engine for dispatching SOP mentions. */
  readonly runs?: TeamSopRunEngine
  /** Approval store for permission confirmation requests. */
  readonly approvals?: TeamApprovalStore
  /** Permission guard for chat operations. */
  readonly permissionGuard?: TeamPermissionGuard
  /** Workspace manager for one-to-one conversation bindings. */
  readonly workspaces?: TeamSandboxManager
  /** Shared host audit ledger. */
  readonly audit?: AuditLedger
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
  /** Custom Main Bot handler (for tests or host integration). */
  readonly handler?: TeamMainBotHandler
}

/** Download payload returned for a generated file. */
export interface TeamGeneratedFileDownload {
  /** Download filename. */
  readonly filename: string
  /** Source/content text. */
  readonly content: string
  /** MIME content type. */
  readonly contentType: string
}

interface ActiveTurnState {
  messageId: string
  controller: AbortController
  promise: Promise<void>
}

const PERMISSION_MODES: readonly TeamPermissionMode[] = ['confirm', 'auto-review', 'full-auto']
const MENTION_PATTERN = /@(role|skill|requirement|sop|repo):([A-Za-z0-9_./:@-]+)/gu
const MENTION_KINDS: readonly string[] = ['role', 'skill', 'requirement', 'sop', 'repo']

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted')
}

function parseMentions(content: string, explicit: readonly TeamMention[] | undefined): TeamMention[] {
  const mentions: TeamMention[] = []
  const seen = new Set<string>()
  for (const mention of explicit ?? []) {
    const kind = mention.kind
    if (!MENTION_KINDS.includes(kind)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的 @ 引用类型：${kind}`)
    }
    const ref = requireText(mention.ref, 'chat.mention.ref')
    const key = `${kind}:${ref}`
    if (seen.has(key)) continue
    seen.add(key)
    mentions.push({ kind, ref, ...(mention.label !== undefined ? { label: mention.label } : {}) })
  }
  for (const match of content.matchAll(MENTION_PATTERN)) {
    const kind = match[1] as TeamMentionKind
    const ref = match[2]
    if (ref === undefined) continue
    const key = `${kind}:${ref}`
    if (seen.has(key)) continue
    seen.add(key)
    mentions.push({ kind, ref })
  }
  return mentions
}

function generatedFile(path: string, content: string, language = 'markdown'): TeamGeneratedFile {
  return {
    path,
    content,
    language,
    contentType: language === 'markdown' ? 'text/markdown' : 'text/plain',
  }
}

/**
 * Shared chat workbench coordinating Main Bot turns, queued messages, Steer
 * interrupts, per-conversation settings and generated-file access.
 */
export class TeamChatService {
  private readonly state: TeamStateFile<{ conversations: TeamConversation[]; messages: TeamChatMessage[] }>
  private readonly directory: TeamDirectory
  private readonly executors: TeamExecutorRegistry
  private readonly roles: TeamRoleLibrary | undefined
  private readonly sops: TeamSopDesigner | undefined
  private readonly runs: TeamSopRunEngine | undefined
  private readonly approvals: TeamApprovalStore | undefined
  private readonly permissionGuard: TeamPermissionGuard | undefined
  private readonly workspaces: TeamSandboxManager | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly handler: TeamMainBotHandler
  private readonly activeTurns = new Map<string, ActiveTurnState>()
  private conversations: TeamConversation[]
  private messages: TeamChatMessage[]

  /**
   * Open the chat service.
   * @param filePath - JSON state file path.
   * @param options - directory, executors, port adapters and optional integrations.
   */
  constructor(filePath: string, options: TeamChatServiceOptions) {
    this.state = new TeamStateFile(filePath, 'teamagent.chat', () => ({ conversations: [], messages: [] }))
    this.directory = options.directory
    this.executors = options.executors
    this.roles = options.roles
    this.sops = options.sops
    this.runs = options.runs
    this.approvals = options.approvals
    this.permissionGuard = options.permissionGuard
    this.workspaces = options.workspaces
    this.audit = options.audit
    this.now = options.now ?? Date.now
    this.handler = options.handler ?? (context => this.defaultHandler(context))
    const loaded = this.state.load()
    this.conversations = Array.isArray(loaded.conversations) ? loaded.conversations : []
    this.messages = Array.isArray(loaded.messages) ? loaded.messages : []
  }

  /**
   * Create a shared conversation with one Main Bot and optional workspace binding.
   * @param input - conversation settings and creator.
   * @returns created conversation.
   */
  createConversation(input: TeamConversationCreateInput): TeamConversation {
    const projectId = requireText(input.projectId, 'chat.projectId')
    const createdBy = requireText(input.createdBy, 'chat.createdBy')
    this.directory.requireCapability(projectId, createdBy, 'chat')
    const executorId = requireText(input.executorId ?? 'deepseek-harness', 'chat.executorId')
    if (!this.executors.has(executorId)) {
      failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `执行器不可用：${executorId}`, { executorId })
    }
    const model = input.model?.trim() || DEFAULT_TEAM_CHAT_MODEL
    const permissionMode = input.permissionMode ?? 'confirm'
    if (!PERMISSION_MODES.includes(permissionMode)) {
      failTeam('AGENTOS_TEAMAGENT_PERMISSION_DENIED', `不支持的权限模式：${permissionMode}`)
    }
    if (input.workspaceId !== undefined) {
      this.directory.requireCapability(projectId, createdBy, 'workspace')
      if (this.workspaces === undefined) {
        failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', '未配置工作区沙箱管理器')
      }
    }
    const stamp = new Date(this.now()).toISOString()
    const id = `conv_${randomUUID()}`
    if (input.workspaceId !== undefined && this.workspaces !== undefined) {
      const workspace = this.workspaces.get(input.workspaceId)
      if (workspace.projectId !== projectId) {
        failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '工作区不属于当前项目', { projectId, workspaceId: input.workspaceId })
      }
      this.workspaces.bindConversation(input.workspaceId, id)
    }
    const conversation: TeamConversation = {
      id,
      projectId,
      title: requireText(input.title, 'chat.title'),
      createdBy,
      status: 'active',
      executorId,
      model,
      permissionMode,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.conversations.push(conversation)
    this.persist()
    this.audit?.append('teamagent.chat.conversation_create', {
      conversationId: id,
      projectId,
      executorId,
      model,
      permissionMode,
      workspaceId: input.workspaceId,
    }, createdBy)
    return conversation
  }

  /**
   * List conversations, optionally scoped to a project.
   * @param projectId - optional project identifier.
   * @returns conversations in creation order.
   */
  listConversations(projectId?: string): readonly TeamConversation[] {
    if (projectId === undefined) return [...this.conversations]
    return this.conversations.filter(conversation => conversation.projectId === projectId)
  }

  /**
   * Get a conversation by identifier.
   * @param conversationId - conversation identifier.
   * @returns conversation.
   */
  getConversation(conversationId: string): TeamConversation {
    const found = this.conversations.find(item => item.id === conversationId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `会话不存在：${conversationId}`, { conversationId })
    return found
  }

  /**
   * Update per-conversation executor, model, permission mode, title or workspace binding.
   * @param conversationId - conversation identifier.
   * @param actorId - member performing the change.
   * @param patch - settings patch.
   * @returns updated conversation.
   */
  updateSettings(conversationId: string, actorId: string, patch: TeamConversationSettingsPatch): TeamConversation {
    const conversation = this.getConversation(conversationId)
    this.directory.requireCapability(conversation.projectId, actorId, 'chat')
    if (patch.executorId !== undefined && !this.executors.has(patch.executorId)) {
      failTeam('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE', `执行器不可用：${patch.executorId}`, { executorId: patch.executorId })
    }
    if (patch.permissionMode !== undefined && !PERMISSION_MODES.includes(patch.permissionMode)) {
      failTeam('AGENTOS_TEAMAGENT_PERMISSION_DENIED', `不支持的权限模式：${patch.permissionMode}`)
    }
    let workspaceId = conversation.workspaceId
    if (patch.workspaceId !== undefined) {
      if (patch.workspaceId !== conversation.workspaceId) {
        this.directory.requireCapability(conversation.projectId, actorId, 'workspace')
        if (this.workspaces === undefined) failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', '未配置工作区沙箱管理器')
      }
      if (patch.workspaceId !== null && patch.workspaceId !== conversation.workspaceId) {
        const workspace = this.workspaces?.get(patch.workspaceId)
        if (workspace === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `工作区不存在：${patch.workspaceId}`, { workspaceId: patch.workspaceId })
        if (workspace.projectId !== conversation.projectId) {
          failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', '工作区不属于当前项目', { workspaceId: patch.workspaceId })
        }
        this.workspaces?.bindConversation(patch.workspaceId, conversation.id)
        if (conversation.workspaceId !== undefined) this.workspaces?.unbindConversation(conversation.workspaceId)
      } else if (patch.workspaceId === null && conversation.workspaceId !== undefined) {
        this.workspaces?.unbindConversation(conversation.workspaceId)
      }
      workspaceId = patch.workspaceId ?? undefined
    }
    const next: TeamConversation = {
      ...conversation,
      ...(patch.title !== undefined ? { title: requireText(patch.title, 'chat.title') } : {}),
      ...(patch.executorId !== undefined ? { executorId: patch.executorId } : {}),
      ...(patch.model !== undefined ? { model: requireText(patch.model, 'chat.model') } : {}),
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    }
    const cleaned: TeamConversation = workspaceId === undefined
      ? this.withoutWorkspace(next)
      : next
    this.conversations = this.conversations.map(item => (item.id === conversationId ? cleaned : item))
    this.persist()
    this.audit?.append('teamagent.chat.settings', { conversationId, actorId, ...patch }, actorId)
    return cleaned
  }

  /**
   * Snapshot the conversation's bound workspace before idle reclamation or host switch.
   * @param conversationId - conversation identifier.
   * @param actorId - member requesting checkpoint.
   * @param label - snapshot label.
   * @returns workspace snapshot state.
   */
  async checkpointWorkspace(conversationId: string, actorId: string, label: string): Promise<TeamWorkspace> {
    const conversation = this.getConversation(conversationId)
    this.directory.requireCapability(conversation.projectId, actorId, 'workspace')
    if (conversation.workspaceId === undefined || this.workspaces === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', '会话未绑定工作区', { conversationId })
    }
    return this.workspaces.snapshot(conversation.workspaceId, label)
  }

  /**
   * Archive a conversation after snapshotting its workspace (when bound).
   * @param conversationId - conversation identifier.
   * @param actorId - member archiving.
   * @returns archived conversation.
   */
  async archiveConversation(conversationId: string, actorId: string): Promise<TeamConversation> {
    const conversation = this.getConversation(conversationId)
    this.directory.requireCapability(conversation.projectId, actorId, 'chat')
    if (conversation.workspaceId !== undefined && this.workspaces !== undefined) {
      const workspace = this.workspaces.get(conversation.workspaceId)
      if (workspace.status === 'ready' || workspace.status === 'paused') {
        await this.workspaces.snapshot(conversation.workspaceId, `archive-${conversation.id}`)
      }
      if (workspace.boundConversationId === conversation.id) {
        this.workspaces.unbindConversation(conversation.workspaceId)
      }
    }
    const next: TeamConversation = { ...conversation, status: 'archived', updatedAt: new Date(this.now()).toISOString() }
    this.conversations = this.conversations.map(item => (item.id === conversationId ? next : item))
    this.persist()
    this.audit?.append('teamagent.chat.archive', { conversationId, actorId }, actorId)
    return next
  }

  /**
   * Send a chat message. Processes immediately when the conversation is idle;
   * otherwise queues it behind the active turn.
   * @param input - message input.
   * @returns latest message snapshot for the sender message.
   */
  async sendMessage(input: TeamChatSendInput): Promise<TeamChatMessage> {
    const conversation = this.getConversation(input.conversationId)
    if (conversation.status !== 'active') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', '会话已归档，不能发送消息', { conversationId: conversation.id })
    }
    this.directory.requireCapability(conversation.projectId, input.authorId, 'chat')
    const content = requireText(input.content, 'chat.content')
    const mentions = this.validateMentions(parseMentions(content, input.mentions))
    const stamp = new Date(this.now()).toISOString()
    const message: TeamChatMessage = {
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      projectId: conversation.projectId,
      authorId: input.authorId,
      role: 'user',
      content,
      mentions,
      steer: false,
      status: 'queued',
      generatedFiles: [],
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.messages.push(message)
    this.touchConversation(conversation.id, stamp)
    this.persist()
    this.audit?.append('teamagent.chat.message_send', { conversationId: conversation.id, messageId: message.id, authorId: input.authorId, queuedBehind: this.activeTurns.has(conversation.id) }, input.authorId)
    if (this.activeTurns.has(conversation.id)) {
      return this.getMessage(message.id)
    }
    await this.processQueue(conversation.id)
    return this.getMessage(message.id)
  }

  /**
   * Interrupt the active Main Bot reply and immediately prioritize a new message.
   * @param input - steer message input.
   * @returns completed or queued steer message snapshot.
   */
  async steer(input: TeamChatSendInput): Promise<TeamChatMessage> {
    const conversation = this.getConversation(input.conversationId)
    this.directory.requireCapability(conversation.projectId, input.authorId, 'chat')
    const content = requireText(input.content, 'chat.content')
    const mentions = this.validateMentions(parseMentions(content, input.mentions))
    const stamp = new Date(this.now()).toISOString()
    const message: TeamChatMessage = {
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      projectId: conversation.projectId,
      authorId: input.authorId,
      role: 'user',
      content,
      mentions,
      steer: true,
      status: 'queued',
      generatedFiles: [],
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.messages.push(message)
    this.touchConversation(conversation.id, stamp)
    const active = this.activeTurns.get(conversation.id)
    if (active !== undefined && active.messageId.length > 0) {
      const activeMessage = this.messages.find(item => item.id === active.messageId)
      if (activeMessage !== undefined && (activeMessage.status === 'processing' || activeMessage.status === 'queued')) {
        this.replaceMessage({ ...activeMessage, status: 'interrupted', updatedAt: stamp, completedAt: stamp })
      }
      active.controller.abort()
    }
    this.persist()
    this.audit?.append('teamagent.chat.steer', { conversationId: conversation.id, messageId: message.id, interrupted: active?.messageId, authorId: input.authorId }, input.authorId)
    if (active !== undefined) {
      await active.promise.catch(() => undefined)
    } else {
      await this.processQueue(conversation.id)
    }
    return this.getMessage(message.id)
  }

  /**
   * Wait until all queued messages for a conversation finish processing.
   * @param conversationId - conversation identifier.
   */
  async waitForIdle(conversationId: string): Promise<void> {
    for (let guard = 0; guard < 1000; guard += 1) {
      const active = this.activeTurns.get(conversationId)
      if (active !== undefined) {
        await active.promise.catch(() => undefined)
        continue
      }
      const hasQueued = this.messages.some(item => item.conversationId === conversationId && item.status === 'queued')
      if (!hasQueued) return
      await this.processQueue(conversationId).catch(() => undefined)
    }
  }

  /**
   * Recover messages left in `processing` state after a restart and drain queues.
   */
  async recoverQueued(): Promise<void> {
    const stamp = new Date(this.now()).toISOString()
    this.messages = this.messages.map((message) => {
      if (message.status !== 'processing') return message
      return { ...message, status: 'queued', updatedAt: stamp }
    })
    this.persist()
    const conversationIds = new Set(this.messages.filter(item => item.status === 'queued').map(item => item.conversationId))
    for (const conversationId of conversationIds) {
      await this.processQueue(conversationId).catch(() => undefined)
    }
  }

  /**
   * Get a message by identifier.
   * @param messageId - message identifier.
   * @returns message.
   */
  getMessage(messageId: string): TeamChatMessage {
    const found = this.messages.find(item => item.id === messageId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `消息不存在：${messageId}`, { messageId })
    return found
  }

  /**
   * List messages for a conversation in chronological order.
   * @param conversationId - conversation identifier.
   * @returns messages.
   */
  listMessages(conversationId: string): readonly TeamChatMessage[] {
    return this.messages.filter(item => item.conversationId === conversationId)
  }

  private generatedFileOwner(messageId: string): TeamChatMessage {
    const message = this.getMessage(messageId)
    if (message.role !== 'user') return message
    const reply = this.messages
      .filter(item => item.replyToMessageId === message.id && item.role === 'assistant')
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0]
    return reply ?? message
  }

  /**
   * List generated files attached to a message.
   * @param messageId - assistant or user message identifier.
   * @returns generated files.
   */
  listGeneratedFiles(messageId: string): readonly TeamGeneratedFile[] {
    return this.generatedFileOwner(messageId).generatedFiles
  }

  /**
   * Read generated file source/preview content by path.
   * @param messageId - message identifier.
   * @param path - relative generated file path.
   * @returns generated file.
   */
  previewGeneratedFile(messageId: string, path: string): TeamGeneratedFile {
    const message = this.generatedFileOwner(messageId)
    const found = message.generatedFiles.find(item => item.path === path)
    if (found === undefined) {
      failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `生成文件不存在：${path}`, { messageId, path })
    }
    return found
  }

  /**
   * Prepare a generated file download payload.
   * @param messageId - message identifier.
   * @param path - relative generated file path.
   * @returns download payload.
   */
  downloadGeneratedFile(messageId: string, path: string): TeamGeneratedFileDownload {
    const file = this.previewGeneratedFile(messageId, path)
    const filename = file.path.split('/').at(-1) ?? file.path
    return { filename, content: file.content, contentType: file.contentType }
  }

  /**
   * Return the number of queued messages for a conversation.
   * @param conversationId - conversation identifier.
   * @returns queued count.
   */
  queuedCount(conversationId: string): number {
    return this.messages.filter(item => item.conversationId === conversationId && item.status === 'queued').length
  }

  private validateMentions(mentions: readonly TeamMention[]): TeamMention[] {
    for (const mention of mentions) {
      if (mention.kind === 'role') {
        const role = this.roles?.find(mention.ref)
        if (role === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `引用的角色不存在：${mention.ref}`, { mention })
      }
      if (mention.kind === 'sop') {
        if (this.sops === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `引用的 SOP 不存在：${mention.ref}`, { mention })
        this.sops.get(mention.ref)
      }
    }
    return [...mentions]
  }

  private async processQueue(conversationId: string): Promise<void> {
    const existing = this.activeTurns.get(conversationId)
    if (existing !== undefined) {
      await existing.promise
      return
    }
    const entry: ActiveTurnState = {
      messageId: '',
      controller: new AbortController(),
      promise: Promise.resolve(),
    }
    const promise = this.runQueue(conversationId, entry).finally(() => {
      if (this.activeTurns.get(conversationId) === entry) this.activeTurns.delete(conversationId)
    })
    entry.promise = promise
    this.activeTurns.set(conversationId, entry)
    await promise
  }

  private async runQueue(conversationId: string, entry: ActiveTurnState): Promise<void> {
    for (let guard = 0; guard < 1000; guard += 1) {
      const next = this.pickNextQueued(conversationId)
      if (next === undefined) return
      entry.messageId = next.id
      entry.controller = new AbortController()
      const signal = entry.controller.signal
      const stamp = new Date(this.now()).toISOString()
      this.replaceMessage({ ...next, status: 'processing', updatedAt: stamp })
      this.persist()
      let reply: TeamMainBotReply | undefined
      let failure: string | undefined
      try {
        const conversation = this.getConversation(conversationId)
        reply = await this.handler({ message: this.getMessage(next.id), conversation, signal })
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          const current = this.getMessage(next.id)
          if (current.status !== 'interrupted') {
            this.replaceMessage({ ...current, status: 'interrupted', updatedAt: new Date(this.now()).toISOString(), completedAt: new Date(this.now()).toISOString() })
          }
        } else {
          failure = errorMessage(error)
        }
      }
      const finishedAt = new Date(this.now()).toISOString()
      if (signal.aborted || this.getMessage(next.id).status === 'interrupted') {
        const current = this.getMessage(next.id)
        if (current.status !== 'interrupted') {
          this.replaceMessage({ ...current, status: 'interrupted', updatedAt: finishedAt, completedAt: finishedAt })
        }
        this.persist()
        this.audit?.append('teamagent.chat.turn_interrupted', { conversationId, messageId: next.id }, next.authorId)
        continue
      }
      if (failure !== undefined) {
        this.replaceMessage({ ...this.getMessage(next.id), status: 'failed', error: failure, updatedAt: finishedAt, completedAt: finishedAt })
        this.audit?.append('teamagent.chat.turn_failed', { conversationId, messageId: next.id, error: failure }, next.authorId)
        this.persist()
        continue
      }
      const replyValue = reply ?? { content: '' }
      const files = replyValue.generatedFiles ?? []
      const replyModel = this.getConversation(conversationId).model
      const estimatedTokens = replyValue.usage ?? {
        inputTokens: Math.max(1, Math.ceil((next.content.length + JSON.stringify(files).length) / 4)),
        outputTokens: Math.max(1, Math.ceil(replyValue.content.length / 4)),
      }
      const replyUsage = priceExecutorUsage(replyModel, estimatedTokens)
      this.replaceMessage({ ...this.getMessage(next.id), status: 'completed', updatedAt: finishedAt, completedAt: finishedAt })
      const assistant: TeamChatMessage = {
        id: `msg_${randomUUID()}`,
        conversationId,
        projectId: next.projectId,
        authorId: 'main-bot',
        role: 'assistant',
        content: replyValue.content,
        mentions: [],
        steer: false,
        status: 'completed',
        replyToMessageId: next.id,
        ...(replyValue.runId !== undefined ? { runId: replyValue.runId } : {}),
        ...(replyValue.approvalId !== undefined ? { approvalId: replyValue.approvalId } : {}),
        generatedFiles: files,
        model: replyModel,
        usage: replyUsage,
        createdAt: finishedAt,
        updatedAt: finishedAt,
        completedAt: finishedAt,
      }
      this.messages.push(assistant)
      this.persist()
      this.audit?.append('teamagent.chat.reply', {
        conversationId,
        userMessageId: next.id,
        assistantMessageId: assistant.id,
        runId: assistant.runId,
        approvalId: assistant.approvalId,
        files: files.map(file => file.path),
      }, 'main-bot')
    }
  }

  private pickNextQueued(conversationId: string): TeamChatMessage | undefined {
    const queued = this.messages.filter(item => item.conversationId === conversationId && item.status === 'queued' && item.role === 'user')
    return queued.find(item => item.steer) ?? queued[0]
  }

  private async defaultHandler(context: TeamMainBotContext): Promise<TeamMainBotReply> {
    const { message, conversation, signal } = context
    const sopMention = message.mentions.find(mention => mention.kind === 'sop')
    if (sopMention !== undefined) {
      if (this.runs === undefined) failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', '未配置 SOP 运行引擎，无法派发 SOP')
      const run = await this.runs.start({
        projectId: conversation.projectId,
        sopId: sopMention.ref,
        conversationId: conversation.id,
        ...(conversation.workspaceId !== undefined ? { workspaceId: conversation.workspaceId } : {}),
        input: message.content,
        actorId: message.authorId,
        permissionMode: conversation.permissionMode,
        executorId: conversation.executorId,
        model: conversation.model,
      })
      if (signal.aborted) failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', 'aborted')
      const waitingNode = run.nodes.find(node => node.approvalId !== undefined)
      const content = `已将需求派发到 SOP ${run.sopId}@${run.sopVersion}，运行 ${run.id}，当前状态：${run.status}。`
      return {
        content,
        runId: run.id,
        ...(waitingNode?.approvalId !== undefined ? { approvalId: waitingNode.approvalId } : {}),
      }
    }
    const roleMention = message.mentions.find(mention => mention.kind === 'role')
    if (roleMention !== undefined) {
      const role = this.roles?.find(roleMention.ref)
      if (role === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `引用的角色不存在：${roleMention.ref}`)
      const content = [
        `【只读角色咨询】${role.name}（${role.id}）`,
        `执行器：${role.executorId}；模型：${role.model ?? DEFAULT_TEAM_CHAT_MODEL}`,
        role.systemPrompt,
        '说明：角色咨询为只读输出，不直接修改代码；需要落地请派发 SOP 或由 Main Bot 统筹。',
      ].join('\n\n')
      return {
        content,
        generatedFiles: [generatedFile(`consultations/${message.id}.md`, content)],
      }
    }
    const summaryLines = [
      '# Main Bot 回复',
      '',
      `- 会话：${conversation.title}（${conversation.id}）`,
      `- 执行器：${conversation.executorId}`,
      `- 模型：${conversation.model}`,
      `- 权限模式：${conversation.permissionMode}`,
      '',
      '## 请求',
      '',
      message.content,
      '',
    ]
    if (this.permissionGuard !== undefined) {
      const assessment = await this.permissionGuard.evaluate({
        projectId: conversation.projectId,
        conversationId: conversation.id,
        actorId: message.authorId,
        operation: `edit code: ${message.content}`,
        mode: conversation.permissionMode,
        authorized: this.directory.can(conversation.projectId, message.authorId, 'workspace'),
      })
      if (signal.aborted) failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', 'aborted')
      if (assessment.decision === 'deny') {
        const content = `权限拒绝：当前用户 ${message.authorId} 缺少工作区修改能力，操作未执行（${assessment.reasons.join('; ')}）。`
        summaryLines.push('## 权限拒绝', '', content, '')
        return {
          content,
          generatedFiles: [generatedFile(`denied/${message.id}.md`, summaryLines.join('\n'))],
        }
      }
      if (assessment.decision !== 'allow') {
        if (this.approvals !== undefined) {
          const approval = this.approvals.request({
            projectId: conversation.projectId,
            kind: 'permission',
            title: `共享会话操作确认：${conversation.title}`,
            instructions: `${assessment.summary}\n${assessment.reasons.join('; ')}`,
            conversationId: conversation.id,
            requestedBy: message.authorId,
            subject: { operation: message.content, messageId: message.id, risk: assessment.risk, mode: conversation.permissionMode },
          })
          const content = `该操作在当前权限模式（${conversation.permissionMode}）下需要人工确认，已生成审批 ${approval.id}（风险：${assessment.risk}）。`
          summaryLines.push('## 待确认', '', content, '')
          return {
            content,
            approvalId: approval.id,
            generatedFiles: [generatedFile(`drafts/${message.id}.md`, summaryLines.join('\n'))],
          }
        }
        const content = `该操作在当前权限模式（${conversation.permissionMode}）下需要人工确认，但未配置审批队列。`
        return { content }
      }
    }
    const mentionNotes = message.mentions.length > 0
      ? `\n\n引用：${message.mentions.map(mention => `@${mention.kind}:${mention.ref}`).join('、')}`
      : ''
    const content = `Main Bot 已按 ${conversation.executorId} / ${conversation.model} / ${conversation.permissionMode} 处理：${message.content}${mentionNotes}`
    summaryLines.push('## 处理结果', '', content, '')
    return {
      content,
      generatedFiles: [generatedFile(`main-bot/${message.id}.md`, summaryLines.join('\n'))],
    }
  }

  private touchConversation(conversationId: string, stamp: string): void {
    this.conversations = this.conversations.map(item => (item.id === conversationId ? { ...item, updatedAt: stamp } : item))
  }

  private replaceMessage(next: TeamChatMessage): void {
    this.messages = this.messages.map(item => (item.id === next.id ? next : item))
  }

  private withoutWorkspace(conversation: TeamConversation): TeamConversation {
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      title: conversation.title,
      createdBy: conversation.createdBy,
      status: conversation.status,
      executorId: conversation.executorId,
      model: conversation.model,
      permissionMode: conversation.permissionMode,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    }
  }

  private persist(): void {
    this.state.save({ conversations: this.conversations, messages: this.messages })
  }
}
