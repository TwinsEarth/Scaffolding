/**
 * TeamAgent notification bot: channel registry and delivery history for run,
 * requirement, schedule and approval events.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/notifications
 */

import { randomUUID } from 'node:crypto'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText } from './errors.ts'

/** Notification kinds emitted by TeamAgent. */
export type TeamNotificationKind =
  | 'run.waiting_approval'
  | 'run.succeeded'
  | 'run.failed'
  | 'run.cancelled'
  | 'requirement.merged'
  | 'schedule.fired'
  | 'schedule.skipped'
  | 'generic'

/** One notification message. */
export interface TeamNotification {
  /** Notification identifier. */
  readonly id: string
  /** Notification kind. */
  readonly kind: TeamNotificationKind
  /** Short title. */
  readonly title: string
  /** Body text. */
  readonly body: string
  /** Optional project scope. */
  readonly projectId?: string | undefined
  /** Optional run identifier. */
  readonly runId?: string | undefined
  /** Optional requirement identifier. */
  readonly requirementId?: string | undefined
  /** Structured redacted metadata. */
  readonly data?: Readonly<Record<string, unknown>> | undefined
  /** Creation timestamp. */
  readonly createdAt: string
  /** Per-channel delivery outcome. */
  readonly deliveries: readonly TeamNotificationDelivery[]
}

/** Delivery outcome for one channel. */
export interface TeamNotificationDelivery {
  /** Channel identifier. */
  readonly channelId: string
  /** Whether delivery succeeded. */
  readonly ok: boolean
  /** Error message on failure. */
  readonly error?: string
}

/** Notification channel adapter. */
export interface TeamNotificationChannel {
  /** Stable channel identifier. */
  readonly id: string
  /** Human-readable channel name. */
  readonly name?: string
  /** Deliver one notification. */
  send(notification: TeamNotification): void | Promise<void>
}

/** Input used to send a notification. */
export interface TeamNotificationInput {
  /** Notification kind. */
  readonly kind: TeamNotificationKind
  /** Title. */
  readonly title: string
  /** Body. */
  readonly body: string
  /** Optional project scope. */
  readonly projectId?: string
  /** Optional run identifier. */
  readonly runId?: string
  /** Optional requirement identifier. */
  readonly requirementId?: string
  /** Optional structured metadata. */
  readonly data?: Readonly<Record<string, unknown>>
}

/** In-memory channel used for tests and local inspection. */
export class InMemoryTeamNotificationChannel implements TeamNotificationChannel {
  /** Channel identifier. */
  readonly id: string
  /** Channel display name. */
  readonly name: string
  private readonly items: TeamNotification[] = []

  /**
   * Create an in-memory channel.
   * @param id - channel identifier (default `memory`).
   * @param name - display name.
   */
  constructor(id = 'memory', name = 'In-memory notifications') {
    this.id = requireText(id, 'notification.channel.id')
    this.name = name
  }

  /**
   * Record a notification.
   * @param notification - delivered notification.
   */
  send(notification: TeamNotification): void {
    this.items.push(notification)
  }

  /**
   * List delivered notifications in send order.
   * @returns notifications.
   */
  list(): readonly TeamNotification[] {
    return this.items
  }

  /** Clear recorded notifications. */
  clear(): void {
    this.items.length = 0
  }
}

/**
 * Notification bot with pluggable channels and durable-in-process history.
 */
export class TeamNotificationBot {
  private readonly channels = new Map<string, TeamNotificationChannel>()
  private readonly history: TeamNotification[] = []
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number

  /**
   * Create a notification bot.
   * @param options - optional audit ledger and clock.
   */
  constructor(options: { readonly audit?: AuditLedger; readonly now?: () => number } = {}) {
    this.audit = options.audit
    this.now = options.now ?? Date.now
  }

  /**
   * Register or replace a notification channel.
   * @param channel - channel adapter.
   */
  registerChannel(channel: TeamNotificationChannel): void {
    const id = requireText(channel.id, 'notification.channel.id')
    this.channels.set(id, channel)
  }

  /**
   * Remove a channel.
   * @param channelId - channel identifier.
   */
  removeChannel(channelId: string): void {
    if (!this.channels.delete(channelId)) {
      failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `通知渠道不存在：${channelId}`, { channelId })
    }
  }

  /**
   * List registered channels.
   * @returns channels.
   */
  listChannels(): readonly TeamNotificationChannel[] {
    return [...this.channels.values()]
  }

  /**
   * List sent notifications, newest first.
   * @param projectId - optional project filter.
   * @returns notifications.
   */
  listNotifications(projectId?: string): readonly TeamNotification[] {
    return this.history
      .filter(item => projectId === undefined || item.projectId === projectId)
      .slice()
      .reverse()
  }

  /**
   * Send a notification to every registered channel; channel failures are
   * captured in the delivery list instead of aborting business flows.
   * @param input - notification content.
   * @returns stored notification with delivery outcomes.
   */
  async send(input: TeamNotificationInput): Promise<TeamNotification> {
    const title = requireText(input.title, 'notification.title')
    const body = requireText(input.body, 'notification.body')
    const createdAt = new Date(this.now()).toISOString()
    const deliveries: TeamNotificationDelivery[] = []
    const base: TeamNotification = {
      id: `ntf_${randomUUID()}`,
      kind: input.kind,
      title,
      body,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
      ...(input.data !== undefined ? { data: input.data } : {}),
      createdAt,
      deliveries,
    }
    for (const channel of this.channels.values()) {
      try {
        await channel.send(base)
        deliveries.push({ channelId: channel.id, ok: true })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        deliveries.push({ channelId: channel.id, ok: false, error: detail })
        this.audit?.append('teamagent.notification.error', { channelId: channel.id, notificationId: base.id, error: detail }, 'system')
      }
    }
    const stored: TeamNotification = { ...base, deliveries }
    this.history.push(stored)
    this.audit?.append('teamagent.notification.send', {
      notificationId: stored.id,
      kind: stored.kind,
      channels: deliveries.length,
      failed: deliveries.filter(item => !item.ok).length,
    }, 'system')
    return stored
  }
}
