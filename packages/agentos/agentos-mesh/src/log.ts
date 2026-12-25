/**
 * Append-only per-stream mesh event log serving as the cross-device durable fact source.
 *
 * Streams are single-writer under the active leader epoch. Every event links to its
 * predecessor by SHA-256 digest, payloads are redacted before persistence, imports
 * are idempotent by event id, divergent history is rejected as a fork, and branching
 * is explicit via `forkStream`.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/log
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AgentOsError,
  canonicalJson,
  isRecord,
  randomId,
  redactSecrets,
  sha256Hex,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import {
  MESH_GENESIS_DIGEST,
  MESH_PROTOCOL_VERSION,
  type MeshCursor,
  type MeshEventLogOptions,
  type MeshLogAppendInput,
  type MeshLogBatch,
  type MeshLogEvent,
  type MeshLogImportResult,
  type MeshLogVerification,
  type MeshStreamSummary,
} from './types.ts'

interface StreamTail {
  readonly seq: number
  readonly digest: string
  readonly ownerNodeId: string
  readonly lastEpoch: number
}

function cloneEvent(event: MeshLogEvent): MeshLogEvent {
  return { ...event, payload: { ...event.payload } }
}

function computeEventDigest(event: Omit<MeshLogEvent, 'digest'>): string {
  return sha256Hex(canonicalJson({
    protocolVersion: MESH_PROTOCOL_VERSION,
    eventId: event.eventId,
    streamId: event.streamId,
    seq: event.seq,
    nodeId: event.nodeId,
    epoch: event.epoch,
    type: event.type,
    payloadDigest: event.payloadDigest,
    occurredAt: event.occurredAt,
    prevDigest: event.prevDigest,
  }))
}

function safePayload(input: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  if (input === undefined) return {}
  const redacted = redactSecrets(input)
  return isRecord(redacted) ? { ...redacted } : {}
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function parseLogEventRecord(raw: Readonly<Record<string, unknown>>): MeshLogEvent {
  const eventId = raw['eventId']
  const streamId = raw['streamId']
  const nodeId = raw['nodeId']
  const type = raw['type']
  const seq = raw['seq']
  const epoch = raw['epoch']
  const payloadDigest = raw['payloadDigest']
  const payloadRaw = raw['payload']
  const occurredAt = raw['occurredAt']
  const prevDigest = raw['prevDigest']
  const digest = raw['digest']
  if (
    !isNonEmptyString(eventId)
    || !isNonEmptyString(streamId)
    || !isNonEmptyString(nodeId)
    || !isNonEmptyString(type)
    || typeof seq !== 'number'
    || !Number.isInteger(seq)
    || seq < 1
    || typeof epoch !== 'number'
    || !Number.isInteger(epoch)
    || epoch < 0
    || !isNonEmptyString(payloadDigest)
    || !isRecord(payloadRaw)
    || !isNonEmptyString(occurredAt)
    || !isNonEmptyString(prevDigest)
    || !isNonEmptyString(digest)
  ) {
    throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志事件字段缺失或类型非法')
  }
  const payload: Record<string, unknown> = { ...payloadRaw }
  const expectedPayloadDigest = sha256Hex(canonicalJson(payload))
  if (expectedPayloadDigest !== payloadDigest) {
    throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志事件载荷摘要不匹配', {
      eventId,
      streamId,
      seq,
    })
  }
  const unsigned: Omit<MeshLogEvent, 'digest'> = {
    eventId,
    streamId,
    seq,
    nodeId,
    epoch,
    type,
    payloadDigest,
    payload,
    occurredAt,
    prevDigest,
  }
  const actual = computeEventDigest(unsigned)
  if (actual !== digest) {
    throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志事件摘要不匹配', {
      eventId,
      streamId,
      seq,
    })
  }
  return { ...unsigned, digest }
}

/**
 * Append-only hash-chained event log with cursor export, idempotent import and explicit fork.
 */
export class MeshEventLog {
  private readonly filePath: string | undefined
  private readonly now: () => number
  private readonly audit: AuditLedger | undefined
  private readonly authorizeAppend: ((nodeId: string, epoch: number) => void) | undefined
  private readonly streams = new Map<string, MeshLogEvent[]>()
  private readonly tails = new Map<string, StreamTail>()
  private readonly seenEventIds = new Set<string>()

  /**
   * Open or create a mesh event log, verifying the full chain when persisted state exists.
   * @param options - optional JSONL path, clock, audit ledger and append write-fence hook.
   */
  constructor(options: MeshEventLogOptions = {}) {
    this.filePath = options.filePath
    this.now = options.now ?? (() => Date.now())
    this.audit = options.audit
    this.authorizeAppend = options.authorizeAppend
    if (this.filePath !== undefined && existsSync(this.filePath)) {
      this.load()
    }
  }

  /**
   * Append one event under the stream's single-writer fencing rules.
   * @param input - stream, writer node/epoch, event type and optional payload.
   * @returns the persisted event copy.
   */
  append(input: MeshLogAppendInput): MeshLogEvent {
    if (!isNonEmptyString(input.streamId) || !isNonEmptyString(input.nodeId) || !isNonEmptyString(input.type)) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '追加事件必须提供非空 streamId/nodeId/type')
    }
    if (!Number.isInteger(input.epoch) || input.epoch < 0) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '追加事件 epoch 必须为非负整数', { epoch: input.epoch })
    }
    this.authorizeAppend?.(input.nodeId, input.epoch)
    const payload = safePayload(input.payload)
    const payloadDigest = sha256Hex(canonicalJson(payload))

    if (input.eventId !== undefined) {
      if (!isNonEmptyString(input.eventId)) {
        throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', 'eventId 不能为空字符串')
      }
      const existing = this.findEvent(input.eventId)
      if (existing !== undefined) {
        if (
          existing.streamId === input.streamId
          && existing.nodeId === input.nodeId
          && existing.epoch === input.epoch
          && existing.type === input.type
          && existing.payloadDigest === payloadDigest
        ) {
          return cloneEvent(existing)
        }
        throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `eventId ${input.eventId} 已存在但内容不同`, {
          eventId: input.eventId,
        })
      }
    }

    const tail = this.tails.get(input.streamId)
    if (tail !== undefined) {
      if (input.epoch < tail.lastEpoch || (input.epoch === tail.lastEpoch && input.nodeId !== tail.ownerNodeId)) {
        throw new AgentOsError('AGENTOS_MESH_LOG_FORK', '同一 stream 在同一 epoch 只允许单个写者，拒绝潜在脑裂写入', {
          streamId: input.streamId,
          currentEpoch: tail.lastEpoch,
          currentOwner: tail.ownerNodeId,
          writerNode: input.nodeId,
          writerEpoch: input.epoch,
        })
      }
    }

    const eventId = input.eventId ?? randomId('mevt')
    const seq = tail !== undefined ? tail.seq + 1 : 1
    const prevDigest = tail !== undefined ? tail.digest : MESH_GENESIS_DIGEST
    const occurredAt = input.occurredAt ?? toIso(this.now())
    const unsigned: Omit<MeshLogEvent, 'digest'> = {
      eventId,
      streamId: input.streamId,
      seq,
      nodeId: input.nodeId,
      epoch: input.epoch,
      type: input.type,
      payloadDigest,
      payload,
      occurredAt,
      prevDigest,
    }
    const event: MeshLogEvent = { ...unsigned, digest: computeEventDigest(unsigned) }
    this.commit(event)
    this.appendToFile([event])
    this.audit?.append('mesh.log.append', {
      streamId: event.streamId,
      seq: event.seq,
      nodeId: event.nodeId,
      epoch: event.epoch,
      type: event.type,
      digest: event.digest,
    }, 'host', this.now())
    return cloneEvent(event)
  }

  /**
   * Return the last cursor for a stream, or null when the stream does not exist.
   * @param streamId - stream identifier.
   * @returns cursor copy or null.
   */
  getCursor(streamId: string): MeshCursor | null {
    const tail = this.tails.get(streamId)
    return tail !== undefined ? { seq: tail.seq, digest: tail.digest } : null
  }

  /**
   * Return cursors for every local stream.
   * @returns cursor map keyed by stream id.
   */
  cursors(): Record<string, MeshCursor> {
    const result: Record<string, MeshCursor> = {}
    for (const streamId of [...this.tails.keys()].sort((left, right) => left.localeCompare(right))) {
      const tail = this.tails.get(streamId)
      if (tail !== undefined) result[streamId] = { seq: tail.seq, digest: tail.digest }
    }
    return result
  }

  /**
   * List stream summary metadata in deterministic stream-id order.
   * @returns stream summaries.
   */
  streamSummaries(): MeshStreamSummary[] {
    const summaries: MeshStreamSummary[] = []
    for (const streamId of [...this.tails.keys()].sort((left, right) => left.localeCompare(right))) {
      const tail = this.tails.get(streamId)
      if (tail !== undefined) {
        summaries.push({
          streamId,
          seq: tail.seq,
          digest: tail.digest,
          ownerNodeId: tail.ownerNodeId,
          lastEpoch: tail.lastEpoch,
        })
      }
    }
    return summaries
  }

  /**
   * Replay events from a stream starting at `fromSeq`.
   * @param streamId - stream identifier.
   * @param fromSeq - first sequence number to include (default 1).
   * @param limit - optional maximum number of events.
   * @returns event copies in sequence order.
   */
  replay(streamId: string, fromSeq = 1, limit?: number): MeshLogEvent[] {
    const events = this.streams.get(streamId)
    if (events === undefined) return []
    const filtered = events.filter(event => event.seq >= fromSeq)
    const bounded = limit !== undefined && limit >= 0 ? filtered.slice(0, limit) : filtered
    return bounded.map(cloneEvent)
  }

  /**
   * Export events newer than the supplied cursors for transport to another device.
   * @param cursors - last known cursor per stream; omitted streams start at sequence 1.
   * @returns batch with current cursors.
   */
  exportSince(cursors: Readonly<Record<string, MeshCursor>> = {}): MeshLogBatch {
    const events: MeshLogEvent[] = []
    for (const streamId of [...this.streams.keys()].sort((left, right) => left.localeCompare(right))) {
      const cursorSeq = cursors[streamId]?.seq ?? 0
      const streamEvents = this.streams.get(streamId) ?? []
      for (const event of streamEvents) {
        if (event.seq > cursorSeq) events.push(cloneEvent(event))
      }
    }
    return {
      protocolVersion: MESH_PROTOCOL_VERSION,
      events,
      cursors: this.cursors(),
    }
  }

  /**
   * Import a remote batch transactionally: all events are validated before any local state changes.
   * Duplicate event ids are skipped; a same-sequence different-digest history raises a fork error.
   * @param batch - remote log batch.
   * @returns count of imported and skipped events.
   */
  importBatch(batch: MeshLogBatch): MeshLogImportResult {
    if (!isRecord(batch) || batch.protocolVersion !== MESH_PROTOCOL_VERSION) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志批次协议版本不受支持', {
        protocolVersion: isRecord(batch) ? batch['protocolVersion'] : undefined,
      })
    }
    if (!Array.isArray(batch.events)) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志批次缺少事件数组')
    }
    const incoming: MeshLogEvent[] = []
    for (const candidate of batch.events) {
      if (!isRecord(candidate)) throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志事件不是对象')
      incoming.push(cloneEvent(parseLogEventRecord(candidate)))
    }
    incoming.sort((left, right) => {
      const streamCompare = left.streamId.localeCompare(right.streamId)
      return streamCompare !== 0 ? streamCompare : left.seq - right.seq
    })

    const plannedTails = new Map(this.tails)
    const existingDigests = new Map<string, string>()
    for (const event of this.allEvents()) existingDigests.set(event.eventId, event.digest)
    const planned: MeshLogEvent[] = []
    let skipped = 0

    for (const event of incoming) {
      const existingDigest = existingDigests.get(event.eventId)
      if (existingDigest !== undefined) {
        if (existingDigest !== event.digest) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `eventId ${event.eventId} 摘要冲突`, { eventId: event.eventId })
        }
        skipped += 1
        continue
      }
      const tail = plannedTails.get(event.streamId)
      if (tail === undefined) {
        if (event.seq !== 1 || event.prevDigest !== MESH_GENESIS_DIGEST) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '新 stream 的首条事件必须从 seq=1 和 genesis 摘要开始', {
            streamId: event.streamId,
            seq: event.seq,
          })
        }
      } else {
        if (event.seq <= tail.seq) {
          throw new AgentOsError('AGENTOS_MESH_LOG_FORK', '同一 seq 出现不同摘要，检测到网格日志分叉', {
            streamId: event.streamId,
            seq: event.seq,
            localCursor: tail.seq,
          })
        }
        if (event.seq !== tail.seq + 1 || event.prevDigest !== tail.digest) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志事件序列不连续或前序摘要不匹配', {
            streamId: event.streamId,
            expectedSeq: tail.seq + 1,
            actualSeq: event.seq,
          })
        }
        if (event.epoch < tail.lastEpoch || (event.epoch === tail.lastEpoch && event.nodeId !== tail.ownerNodeId)) {
          throw new AgentOsError('AGENTOS_MESH_LOG_FORK', '导入事件违反单写者或 epoch 单调约束', {
            streamId: event.streamId,
            writerNode: event.nodeId,
            writerEpoch: event.epoch,
          })
        }
      }
      plannedTails.set(event.streamId, {
        seq: event.seq,
        digest: event.digest,
        ownerNodeId: event.nodeId,
        lastEpoch: event.epoch,
      })
      existingDigests.set(event.eventId, event.digest)
      planned.push(event)
    }

    if (planned.length === 0) {
      return { imported: 0, skipped }
    }
    for (const event of planned) this.commit(event)
    this.appendToFile(planned)
    this.audit?.append('mesh.log.imported', {
      imported: planned.length,
      skipped,
      streams: new Set(planned.map(event => event.streamId)).size,
    }, 'host', this.now())
    return { imported: planned.length, skipped }
  }

  /**
   * Explicitly branch a stream: create a new stream containing source metadata plus a copied prefix.
   * The source stream is never mutated.
   * @param sourceStreamId - existing stream to branch from.
   * @param atSeq - inclusive prefix length to copy (1..source length).
   * @param newStreamId - new unique stream id.
   * @param nodeId - writer node for the new branch.
   * @param epoch - leader epoch for the new branch.
   * @returns the new stream's events.
   */
  forkStream(sourceStreamId: string, atSeq: number, newStreamId: string, nodeId: string, epoch: number): MeshLogEvent[] {
    const source = this.streams.get(sourceStreamId)
    if (source === undefined) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `待分叉 stream 不存在：${sourceStreamId}`, { sourceStreamId })
    }
    if (!isNonEmptyString(newStreamId) || this.streams.has(newStreamId)) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `目标 stream 已存在或非法：${newStreamId}`, { newStreamId })
    }
    if (!Number.isInteger(atSeq) || atSeq < 1 || atSeq > source.length) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `分叉位置 ${String(atSeq)} 超出范围 1..${source.length}`, { sourceStreamId, atSeq })
    }
    const prefix = source.slice(0, atSeq)
    const last = prefix[atSeq - 1]
    if (last === undefined) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '分叉前缀为空')
    }
    this.authorizeAppend?.(nodeId, epoch)
    const result: MeshLogEvent[] = []
    result.push(this.append({
      streamId: newStreamId,
      nodeId,
      epoch,
      type: 'mesh/stream.forked',
      payload: {
        sourceStreamId,
        atSeq,
        sourceDigest: last.digest,
      },
    }))
    for (const event of prefix) {
      result.push(this.append({
        streamId: newStreamId,
        nodeId,
        epoch,
        type: event.type,
        payload: event.payload,
        occurredAt: event.occurredAt,
      }))
    }
    return result.map(cloneEvent)
  }

  /**
   * Verify every stream's sequence continuity, predecessor digest and event digest.
   * @returns verification result.
   */
  verify(): MeshLogVerification {
    const streams = this.streams.size
    let total = 0
    for (const [streamId, events] of this.streams) {
      let expectedPrev = MESH_GENESIS_DIGEST
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index]
        if (event === undefined) continue
        const expectedSeq = index + 1
        if (event.seq !== expectedSeq || event.prevDigest !== expectedPrev) {
          return {
            ok: false,
            count: total,
            streams,
            brokenStreamId: streamId,
            brokenSeq: expectedSeq,
            error: 'broken sequence or prevDigest link',
          }
        }
        const rebuilt = computeEventDigest({
          eventId: event.eventId,
          streamId: event.streamId,
          seq: event.seq,
          nodeId: event.nodeId,
          epoch: event.epoch,
          type: event.type,
          payloadDigest: event.payloadDigest,
          payload: event.payload,
          occurredAt: event.occurredAt,
          prevDigest: event.prevDigest,
        })
        if (rebuilt !== event.digest) {
          return {
            ok: false,
            count: total,
            streams,
            brokenStreamId: streamId,
            brokenSeq: event.seq,
            error: 'event digest mismatch',
          }
        }
        expectedPrev = event.digest
        total += 1
      }
    }
    return { ok: true, count: total, streams }
  }

  private allEvents(): MeshLogEvent[] {
    const result: MeshLogEvent[] = []
    for (const events of this.streams.values()) result.push(...events)
    return result
  }

  private findEvent(eventId: string): MeshLogEvent | undefined {
    if (!this.seenEventIds.has(eventId)) return undefined
    for (const events of this.streams.values()) {
      const found = events.find(event => event.eventId === eventId)
      if (found !== undefined) return found
    }
    return undefined
  }

  private commit(event: MeshLogEvent): void {
    const existing = this.streams.get(event.streamId)
    if (existing === undefined) {
      this.streams.set(event.streamId, [event])
    } else {
      existing.push(event)
    }
    this.tails.set(event.streamId, {
      seq: event.seq,
      digest: event.digest,
      ownerNodeId: event.nodeId,
      lastEpoch: event.epoch,
    })
    this.seenEventIds.add(event.eventId)
  }

  private appendToFile(events: readonly MeshLogEvent[]): void {
    if (this.filePath === undefined) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const text = events.map(event => JSON.stringify(event)).join('\n') + '\n'
    appendFileSync(this.filePath, text, { encoding: 'utf8' })
  }

  private load(): void {
    if (this.filePath === undefined) return
    const text = readFileSync(this.filePath, 'utf8')
    const lines = text.split('\n').filter(line => line.trim() !== '')
    for (const line of lines) {
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch (error) {
        throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志 JSONL 行无法解析', {}, { cause: error })
      }
      if (!isRecord(raw)) {
        throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志 JSONL 行不是对象')
      }
      const event = parseLogEventRecord(raw)
      if (this.seenEventIds.has(event.eventId)) {
        throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `网格日志包含重复 eventId：${event.eventId}`, { eventId: event.eventId })
      }
      const tail = this.tails.get(event.streamId)
      if (tail === undefined) {
        if (event.seq !== 1 || event.prevDigest !== MESH_GENESIS_DIGEST) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志 stream 起始事件非法', {
            streamId: event.streamId,
            seq: event.seq,
          })
        }
      } else {
        if (event.seq !== tail.seq + 1 || event.prevDigest !== tail.digest) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志持久化链条断裂', {
            streamId: event.streamId,
            seq: event.seq,
          })
        }
        if (event.epoch < tail.lastEpoch || (event.epoch === tail.lastEpoch && event.nodeId !== tail.ownerNodeId)) {
          throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', '网格日志持久化单写者约束被破坏', {
            streamId: event.streamId,
            seq: event.seq,
          })
        }
      }
      this.commit(event)
    }
    const check = this.verify()
    if (!check.ok) {
      throw new AgentOsError('AGENTOS_MESH_LOG_INVALID', `网格日志链校验失败：${check.error ?? 'unknown'}`, {
        streamId: check.brokenStreamId,
        seq: check.brokenSeq,
      })
    }
  }
}
