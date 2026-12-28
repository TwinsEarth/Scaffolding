/**
 * TeamAgent engineering insights: run/metric rollups, business-domain reports,
 * token/cost accounting by public list prices, and static HTML/SVG export.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/insights
 */

import type { TeamApprovalStore } from './approvals.ts'
import type { TeamChatService } from './chat.ts'
import type { TeamDeliveryService } from './delivery.ts'
import type { TeamSopRunEngine } from './runs.ts'

/** Cost/token row grouped by model, SOP, conversation or domain. */
export interface TeamCostRow {
  /** Grouping key. */
  readonly key: string
  /** Human-readable label. */
  readonly label: string
  /** Number of units (attempts, runs, messages or requirements). */
  readonly units: number
  /** Input tokens. */
  readonly inputTokens: number
  /** Output tokens. */
  readonly outputTokens: number
  /** Priced USD cost. */
  readonly costUsd: number
}

/** Run-level metrics. */
export interface TeamRunMetrics {
  /** Total runs. */
  readonly total: number
  /** Succeeded runs. */
  readonly succeeded: number
  /** Failed runs. */
  readonly failed: number
  /** Cancelled/taken-over runs. */
  readonly cancelled: number
  /** Runs still active or waiting for approval. */
  readonly active: number
  /** Terminal success rate 0-1. */
  readonly successRate: number
  /** Average duration of finished runs in milliseconds. */
  readonly averageDurationMs: number | null
  /** Failure/rollback counters sum. */
  readonly rollbacks: number
  /** Total node attempts. */
  readonly attempts: number
  /** Failed node attempts. */
  readonly failedAttempts: number
}

/** Approval inbox metrics. */
export interface TeamApprovalMetrics {
  /** Total approvals in scope. */
  readonly total: number
  /** Pending in needs-review inbox. */
  readonly pending: number
  /** Approved. */
  readonly approved: number
  /** Rejected. */
  readonly rejected: number
  /** Changes requested. */
  readonly changesRequested: number
  /** Cancelled or expired. */
  readonly other: number
}

/** Requirement delivery metrics. */
export interface TeamRequirementMetrics {
  /** Total requirements. */
  readonly total: number
  /** Open. */
  readonly open: number
  /** In progress. */
  readonly inProgress: number
  /** Waiting for approval. */
  readonly waitingApproval: number
  /** Ready for delivery. */
  readonly readyForDelivery: number
  /** MR open. */
  readonly mrOpen: number
  /** Merged. */
  readonly merged: number
  /** Closed. */
  readonly closed: number
  /** Failed/cancelled. */
  readonly failed: number
}

/** Shared chat metrics. */
export interface TeamChatMetrics {
  /** Conversation count. */
  readonly conversations: number
  /** Message count. */
  readonly messages: number
  /** Assistant replies. */
  readonly replies: number
  /** Generated files. */
  readonly generatedFiles: number
  /** Queued messages. */
  readonly queued: number
  /** Interrupted messages. */
  readonly interrupted: number
  /** Pending conflict count is surfaced via `needsReview` in approvals. */
  readonly archivedConversations: number
}

/** Failure hotspot row. */
export interface TeamFailureHotspot {
  /** Node identifier. */
  readonly nodeId: string
  /** Failed attempt count. */
  readonly failures: number
}

/** Business-domain rollup. */
export interface TeamDomainReport {
  /** Domain name (derived from `domain:<name>` requirement labels, fallback `general`). */
  readonly domain: string
  /** Number of requirements. */
  readonly requirements: number
  /** Merged requirements. */
  readonly merged: number
  /** Open/in-progress requirements. */
  readonly active: number
  /** Runs attributed to this domain. */
  readonly runs: number
  /** Succeeded runs attributed to this domain. */
  readonly succeeded: number
  /** Run success rate 0-1. */
  readonly successRate: number
  /** Total tokens. */
  readonly inputTokens: number
  /** Total output tokens. */
  readonly outputTokens: number
  /** Cost in USD. */
  readonly costUsd: number
}

/** Full engineering insights report. */
export interface TeamEngineeringReport {
  /** Report generation time. */
  readonly generatedAt: string
  /** Optional project scope. */
  readonly projectId?: string
  /** Run metrics. */
  readonly runs: TeamRunMetrics
  /** Approval metrics. */
  readonly approvals: TeamApprovalMetrics
  /** Requirement metrics. */
  readonly requirements: TeamRequirementMetrics
  /** Chat metrics. */
  readonly chat: TeamChatMetrics
  /** Total cost and grouped rows. */
  readonly costs: {
    /** Total input tokens. */
    readonly inputTokens: number
    /** Total output tokens. */
    readonly outputTokens: number
    /** Total priced cost USD. */
    readonly totalUsd: number
    /** Cost grouped by model. */
    readonly byModel: readonly TeamCostRow[]
    /** Cost grouped by SOP. */
    readonly bySop: readonly TeamCostRow[]
    /** Cost grouped by conversation. */
    readonly byConversation: readonly TeamCostRow[]
  }
  /** Business domain breakdown. */
  readonly domains: readonly TeamDomainReport[]
  /** Top failing SOP nodes. */
  readonly failureHotspots: readonly TeamFailureHotspot[]
}

/** Insights service options. */
export interface TeamInsightsOptions {
  /** Run engine. */
  readonly runs: TeamSopRunEngine
  /** Optional shared chat service. */
  readonly chat?: TeamChatService
  /** Optional delivery service. */
  readonly delivery?: TeamDeliveryService
  /** Optional approval store. */
  readonly approvals?: TeamApprovalStore
  /** Clock returning epoch milliseconds. */
  readonly now?: () => number
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

interface CostAccumulator {
  units: number
  inputTokens: number
  outputTokens: number
  costUsd: number
}

interface MutableDomain {
  requirements: number
  merged: number
  active: number
  runs: number
  succeeded: number
  inputTokens: number
  outputTokens: number
  costUsd: number
}

function addCost(
  map: Map<string, CostAccumulator>,
  key: string,
  units: number,
  inputTokens: number,
  outputTokens: number,
  costUsd: number,
): void {
  const current = map.get(key) ?? { units: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  current.units += units
  current.inputTokens += inputTokens
  current.outputTokens += outputTokens
  current.costUsd += costUsd
  map.set(key, current)
}

function domainOfLabels(labels: readonly string[]): string {
  for (const label of labels) {
    if (label.startsWith('domain:') && label.length > 'domain:'.length) return label.slice('domain:'.length)
    if (label.startsWith('biz:') && label.length > 'biz:'.length) return label.slice('biz:'.length)
  }
  return 'general'
}

function costRows(map: Map<string, CostAccumulator>, labels: ReadonlyMap<string, string>): TeamCostRow[] {
  return [...map.entries()]
    .map(([key, value]) => ({
      key,
      label: labels.get(key) ?? key,
      units: value.units,
      inputTokens: value.inputTokens,
      outputTokens: value.outputTokens,
      costUsd: round6(value.costUsd),
    }))
    .sort((left, right) => right.costUsd - left.costUsd || left.key.localeCompare(right.key))
}

/**
 * Aggregates engineering metrics and cost reports from durable run, chat,
 * delivery and approval stores.
 */
export class TeamInsightsService {
  private readonly runs: TeamSopRunEngine
  private readonly chat: TeamChatService | undefined
  private readonly delivery: TeamDeliveryService | undefined
  private readonly approvals: TeamApprovalStore | undefined
  private readonly now: () => number

  /**
   * Create the insights service.
   * @param options - data sources and clock.
   */
  constructor(options: TeamInsightsOptions) {
    this.runs = options.runs
    this.chat = options.chat
    this.delivery = options.delivery
    this.approvals = options.approvals
    this.now = options.now ?? Date.now
  }

  /**
   * Build a fresh engineering insights report.
   * @param projectId - optional project scope.
   * @returns report snapshot.
   */
  buildReport(projectId?: string): TeamEngineeringReport {
    const runs = this.runs.list(projectId !== undefined ? { projectId } : {})
    let runSucceeded = 0
    let runFailed = 0
    let runCancelled = 0
    let runActive = 0
    let rollbacks = 0
    let attempts = 0
    let failedAttempts = 0
    let durationSum = 0
    let durationCount = 0
    let totalInput = 0
    let totalOutput = 0
    let totalCost = 0
    const byModel = new Map<string, CostAccumulator>()
    const bySop = new Map<string, CostAccumulator>()
    const byConversation = new Map<string, CostAccumulator>()
    const conversationLabels = new Map<string, string>()
    const sopLabels = new Map<string, string>()
    const failureCounts = new Map<string, number>()
    const runCost = new Map<string, { inputTokens: number; outputTokens: number; costUsd: number }>()

    for (const run of runs) {
      if (run.status === 'succeeded') runSucceeded += 1
      else if (run.status === 'failed') runFailed += 1
      else if (run.status === 'cancelled' || run.status === 'taken_over') runCancelled += 1
      else runActive += 1
      for (const count of Object.values(run.rollbacks)) rollbacks += count
      if (run.finishedAt !== undefined) {
        const duration = Date.parse(run.finishedAt) - Date.parse(run.createdAt)
        if (Number.isFinite(duration) && duration >= 0) {
          durationSum += duration
          durationCount += 1
        }
      }
      const sopKey = `${run.sopId}@${run.sopVersion}`
      sopLabels.set(sopKey, sopKey)
      let runInput = 0
      let runOutput = 0
      let runUsd = 0
      for (const node of run.nodes) {
        for (const attempt of node.attempts) {
          attempts += 1
          if (!attempt.ok) {
            failedAttempts += 1
            failureCounts.set(node.nodeId, (failureCounts.get(node.nodeId) ?? 0) + 1)
          }
          const usage = attempt.usage
          totalInput += usage.inputTokens
          totalOutput += usage.outputTokens
          totalCost += usage.costUsd
          runInput += usage.inputTokens
          runOutput += usage.outputTokens
          runUsd += usage.costUsd
          addCost(byModel, attempt.model ?? 'unknown', 1, usage.inputTokens, usage.outputTokens, usage.costUsd)
          addCost(bySop, sopKey, 1, usage.inputTokens, usage.outputTokens, usage.costUsd)
          if (run.conversationId !== undefined) {
            addCost(byConversation, run.conversationId, 0, usage.inputTokens, usage.outputTokens, usage.costUsd)
          }
        }
      }
      runCost.set(run.id, { inputTokens: runInput, outputTokens: runOutput, costUsd: runUsd })
    }

    let conversations = 0
    let messageCount = 0
    let replies = 0
    let generatedFiles = 0
    let queued = 0
    let interrupted = 0
    let archivedConversations = 0
    if (this.chat !== undefined) {
      const conversationList = this.chat.listConversations(projectId)
      conversations = conversationList.length
      for (const conversation of conversationList) {
        conversationLabels.set(conversation.id, conversation.title)
        if (conversation.status === 'archived') archivedConversations += 1
        const messages = this.chat.listMessages(conversation.id)
        for (const message of messages) {
          messageCount += 1
          generatedFiles += message.generatedFiles.length
          if (message.status === 'queued') queued += 1
          if (message.status === 'interrupted') interrupted += 1
          if (message.role !== 'assistant') continue
          replies += 1
          const usage = message.usage
          if (usage === undefined) continue
          totalInput += usage.inputTokens
          totalOutput += usage.outputTokens
          totalCost += usage.costUsd
          addCost(byModel, message.model ?? conversation.model, 1, usage.inputTokens, usage.outputTokens, usage.costUsd)
          addCost(byConversation, conversation.id, 1, usage.inputTokens, usage.outputTokens, usage.costUsd)
        }
      }
    }

    let approvalTotal = 0
    let pending = 0
    let approved = 0
    let rejected = 0
    let changesRequested = 0
    let otherApprovals = 0
    if (this.approvals !== undefined) {
      for (const approval of this.approvals.list(projectId !== undefined ? { projectId } : {})) {
        approvalTotal += 1
        if (approval.status === 'pending') pending += 1
        else if (approval.status === 'approved') approved += 1
        else if (approval.status === 'rejected') rejected += 1
        else if (approval.status === 'changes_requested') changesRequested += 1
        else otherApprovals += 1
      }
    }

    const requirementMetrics = {
      total: 0, open: 0, inProgress: 0, waitingApproval: 0, readyForDelivery: 0, mrOpen: 0, merged: 0, closed: 0, failed: 0,
    }
    const domainMap = new Map<string, MutableDomain>()
    const ensureDomain = (domain: string): MutableDomain => {
      const current = domainMap.get(domain) ?? {
        requirements: 0, merged: 0, active: 0, runs: 0, succeeded: 0, inputTokens: 0, outputTokens: 0, costUsd: 0,
      }
      domainMap.set(domain, current)
      return current
    }
    const requirementDomain = new Map<string, string>()
    if (this.delivery !== undefined) {
      const requirements = this.delivery.listRequirements(projectId !== undefined ? { projectId } : {})
      requirementMetrics.total = requirements.length
      for (const requirement of requirements) {
        switch (requirement.status) {
          case 'open': requirementMetrics.open += 1; break
          case 'in_progress': requirementMetrics.inProgress += 1; break
          case 'waiting_approval': requirementMetrics.waitingApproval += 1; break
          case 'ready_for_delivery': requirementMetrics.readyForDelivery += 1; break
          case 'mr_open': requirementMetrics.mrOpen += 1; break
          case 'merged': requirementMetrics.merged += 1; break
          case 'closed': requirementMetrics.closed += 1; break
          case 'failed':
          case 'cancelled': requirementMetrics.failed += 1; break
        }
        const domain = domainOfLabels(requirement.labels)
        requirementDomain.set(requirement.id, domain)
        const bucket = ensureDomain(domain)
        bucket.requirements += 1
        if (requirement.status === 'merged') bucket.merged += 1
        else if (requirement.status !== 'closed' && requirement.status !== 'failed' && requirement.status !== 'cancelled') bucket.active += 1
      }
    }
    for (const run of runs) {
      const domain = run.requirementId !== undefined ? requirementDomain.get(run.requirementId) ?? 'general' : 'general'
      const bucket = ensureDomain(domain)
      bucket.runs += 1
      if (run.status === 'succeeded') bucket.succeeded += 1
      const cost = runCost.get(run.id)
      if (cost !== undefined) {
        bucket.inputTokens += cost.inputTokens
        bucket.outputTokens += cost.outputTokens
        bucket.costUsd += cost.costUsd
      }
    }
    const domains: TeamDomainReport[] = [...domainMap.entries()]
      .map(([domain, value]) => {
        const terminal = value.runs > 0 ? round4(value.succeeded / value.runs) : 0
        return {
          domain,
          requirements: value.requirements,
          merged: value.merged,
          active: value.active,
          runs: value.runs,
          succeeded: value.succeeded,
          successRate: terminal,
          inputTokens: value.inputTokens,
          outputTokens: value.outputTokens,
          costUsd: round6(value.costUsd),
        }
      })
      .sort((left, right) => right.requirements - left.requirements || left.domain.localeCompare(right.domain))

    const failureHotspots: TeamFailureHotspot[] = [...failureCounts.entries()]
      .map(([nodeId, failures]) => ({ nodeId, failures }))
      .sort((left, right) => right.failures - left.failures || left.nodeId.localeCompare(right.nodeId))
      .slice(0, 5)

    const terminalRuns = runSucceeded + runFailed + runCancelled
    const report: TeamEngineeringReport = {
      generatedAt: new Date(this.now()).toISOString(),
      ...(projectId !== undefined ? { projectId } : {}),
      runs: {
        total: runs.length,
        succeeded: runSucceeded,
        failed: runFailed,
        cancelled: runCancelled,
        active: runActive,
        successRate: terminalRuns > 0 ? round4(runSucceeded / terminalRuns) : 0,
        averageDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
        rollbacks,
        attempts,
        failedAttempts,
      },
      approvals: {
        total: approvalTotal,
        pending,
        approved,
        rejected,
        changesRequested,
        other: otherApprovals,
      },
      requirements: requirementMetrics,
      chat: {
        conversations,
        messages: messageCount,
        replies,
        generatedFiles,
        queued,
        interrupted,
        archivedConversations,
      },
      costs: {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        totalUsd: round6(totalCost),
        byModel: costRows(byModel, new Map()),
        bySop: costRows(bySop, sopLabels),
        byConversation: costRows(byConversation, conversationLabels),
      },
      domains,
      failureHotspots,
    }
    return report
  }

  /**
   * Render a standalone static SVG dashboard for a report.
   * @param projectId - optional project scope.
   * @returns SVG markup.
   */
  exportSvg(projectId?: string): string {
    return this.renderSvg(this.buildReport(projectId))
  }

  /**
   * Render a standalone static HTML report with embedded CSS and SVG.
   * @param projectId - optional project scope.
   * @returns HTML document.
   */
  exportHtml(projectId?: string): string {
    return this.renderHtml(this.buildReport(projectId))
  }

  /**
   * Render an arbitrary report as static SVG.
   * @param report - report snapshot.
   * @returns SVG markup.
   */
  renderSvg(report: TeamEngineeringReport): string {
    const width = 960
    const height = 640
    const statusRows: Array<[string, number, string]> = [
      ['Succeeded', report.runs.succeeded, '#16a34a'],
      ['Failed', report.runs.failed, '#dc2626'],
      ['Active', report.runs.active, '#2563eb'],
      ['Cancelled', report.runs.cancelled, '#6b7280'],
    ]
    const maxStatus = Math.max(1, ...statusRows.map(row => row[1]))
    const statusBars = statusRows.map((row, index) => {
      const y = 120 + index * 34
      const barWidth = Math.round((row[1] / maxStatus) * 300)
      return `<g><text x="40" y="${y + 16}" font-size="13" fill="#111827">${escapeXml(row[0])}</text><rect x="150" y="${y}" width="${barWidth}" height="20" rx="4" fill="${row[2]}"/><text x="${160 + barWidth}" y="${y + 15}" font-size="12" fill="#111827">${row[1]}</text></g>`
    }).join('')
    const topDomains = report.domains.slice(0, 5)
    const maxDomain = Math.max(1, ...topDomains.map(domain => domain.runs))
    const domainBars = topDomains.map((domain, index) => {
      const y = 310 + index * 34
      const barWidth = Math.round((domain.runs / maxDomain) * 300)
      return `<g><text x="40" y="${y + 16}" font-size="13" fill="#111827">${escapeXml(domain.domain)}</text><rect x="150" y="${y}" width="${barWidth}" height="20" rx="4" fill="#7c3aed"/><text x="${160 + barWidth}" y="${y + 15}" font-size="12" fill="#111827">${domain.runs} runs / $${domain.costUsd.toFixed(4)}</text></g>`
    }).join('')
    const costLines = report.costs.byModel.slice(0, 6).map((row, index) => {
      const y = 520 + index * 18
      return `<text x="40" y="${y}" font-size="12" fill="#374151">${escapeXml(row.label)}: ${row.inputTokens} in / ${row.outputTokens} out / $${row.costUsd.toFixed(4)}</text>`
    }).join('')
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="TeamAgent engineering report">`,
      '<rect width="100%" height="100%" fill="#ffffff"/>',
      '<text x="40" y="42" font-size="22" font-weight="700" fill="#111827">TeamAgent Engineering Report</text>',
      `<text x="40" y="66" font-size="12" fill="#6b7280">Generated ${escapeXml(report.generatedAt)} · project ${escapeXml(report.projectId ?? 'all')}</text>`,
      `<text x="40" y="100" font-size="14" font-weight="600" fill="#111827">Runs (success ${(report.runs.successRate * 100).toFixed(1)}%, attempts ${report.runs.attempts}, failed attempts ${report.runs.failedAttempts})</text>`,
      statusBars,
      '<text x="40" y="290" font-size="14" font-weight="600" fill="#111827">Business domains (top 5)</text>',
      domainBars,
      `<text x="40" y="500" font-size="14" font-weight="600" fill="#111827">Cost by model (total $${report.costs.totalUsd.toFixed(4)}, ${report.costs.inputTokens} in / ${report.costs.outputTokens} out)</text>`,
      costLines || '<text x="40" y="520" font-size="12" fill="#6b7280">No token usage recorded.</text>',
      '</svg>',
    ].join('\n')
  }

  /**
   * Render an arbitrary report as a static HTML document.
   * @param report - report snapshot.
   * @returns HTML document.
   */
  renderHtml(report: TeamEngineeringReport): string {
    const svg = this.renderSvg(report)
    const costTable = (rows: readonly TeamCostRow[]): string => {
      if (rows.length === 0) return '<p class="muted">No data.</p>'
      const body = rows.map(row => `<tr><td>${escapeXml(row.label)}</td><td>${row.units}</td><td>${row.inputTokens}</td><td>${row.outputTokens}</td><td>$${row.costUsd.toFixed(6)}</td></tr>`).join('')
      return `<table><thead><tr><th>Key</th><th>Units</th><th>Input tokens</th><th>Output tokens</th><th>Cost (USD)</th></tr></thead><tbody>${body}</tbody></table>`
    }
    const domainTable = report.domains.length === 0
      ? '<p class="muted">No domains.</p>'
      : `<table><thead><tr><th>Domain</th><th>Requirements</th><th>Merged</th><th>Active</th><th>Runs</th><th>Success</th><th>Cost (USD)</th></tr></thead><tbody>${report.domains.map(domain => `<tr><td>${escapeXml(domain.domain)}</td><td>${domain.requirements}</td><td>${domain.merged}</td><td>${domain.active}</td><td>${domain.runs}</td><td>${(domain.successRate * 100).toFixed(1)}%</td><td>$${domain.costUsd.toFixed(6)}</td></tr>`).join('')}</tbody></table>`
    const hotspots = report.failureHotspots.length === 0
      ? '<p class="muted">No failed attempts.</p>'
      : `<ul>${report.failureHotspots.map(item => `<li>${escapeXml(item.nodeId)}: ${item.failures} failures</li>`).join('')}</ul>`
    return [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>TeamAgent Report ${escapeXml(report.generatedAt)}</title>`,
      '<style>',
      'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:32px;color:#111827;background:#f9fafb}',
      'h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:28px 0 10px}',
      '.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px;margin:16px 0}',
      '.muted{color:#6b7280;font-size:13px}table{border-collapse:collapse;width:100%;font-size:13px}',
      'th,td{border-bottom:1px solid #e5e7eb;text-align:left;padding:8px 10px}th{background:#f3f4f6}',
      'svg{max-width:100%;height:auto}',
      '</style>',
      '</head>',
      '<body>',
      `<h1>TeamAgent Engineering Report</h1><p class="muted">Generated ${escapeXml(report.generatedAt)} · project ${escapeXml(report.projectId ?? 'all')}</p>`,
      '<div class="card">',
      svg,
      '</div>',
      '<div class="card"><h2>Runs</h2>',
      `<p>Total ${report.runs.total} · succeeded ${report.runs.succeeded} · failed ${report.runs.failed} · active ${report.runs.active} · success rate ${(report.runs.successRate * 100).toFixed(1)}% · rollbacks ${report.runs.rollbacks} · avg duration ${report.runs.averageDurationMs ?? 'n/a'} ms</p>`,
      '<h2>Approvals</h2>',
      `<p>Total ${report.approvals.total} · pending ${report.approvals.pending} · approved ${report.approvals.approved} · rejected ${report.approvals.rejected} · changes requested ${report.approvals.changesRequested}</p>`,
      '<h2>Requirements</h2>',
      `<p>Total ${report.requirements.total} · open ${report.requirements.open} · in progress ${report.requirements.inProgress} · waiting approval ${report.requirements.waitingApproval} · ready ${report.requirements.readyForDelivery} · MR open ${report.requirements.mrOpen} · merged ${report.requirements.merged} · closed ${report.requirements.closed} · failed ${report.requirements.failed}</p>`,
      '<h2>Shared chat</h2>',
      `<p>Conversations ${report.chat.conversations} · messages ${report.chat.messages} · replies ${report.chat.replies} · generated files ${report.chat.generatedFiles} · queued ${report.chat.queued} · interrupted ${report.chat.interrupted}</p>`,
      '</div>',
      '<div class="card"><h2>Business domains</h2>', domainTable, '</div>',
      `<div class="card"><h2>Cost by model</h2>${costTable(report.costs.byModel)}<h2>Cost by SOP</h2>${costTable(report.costs.bySop)}<h2>Cost by conversation</h2>${costTable(report.costs.byConversation)}</div>`,
      `<div class="card"><h2>Failure hotspots</h2>${hotspots}</div>`,
      '</body>',
      '</html>',
    ].join('\n')
  }
}
