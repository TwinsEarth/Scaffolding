/** Verify V4 round-trip and current catalog restore for AgentOS Universe events and sources. */
import { describe, expect, it } from 'vitest'
import { SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionFormatEventCollector, type SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { releasedV4SessionFormatCodec as released } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { MAIN_SESSION_MARKER } from '@deepseek-ai/dsh-agentos-core'
import { foldUniverseEvent, initialUniverseState, toUniverseView } from '@deepseek-ai/dsh-agentos-universe'

const header = { version: 4, id: SessionId('agentos-universe-persistence'), createdAt: 1, isSeeded: false, delegationDepth: 0 } satisfies SessionHeader

function universeFormatRows(): readonly SessionFormatEvent[] {
  return [
    { type: 'universe/adopt', seq: 0, time: 10, data: { adoptionId: 'adopt-1', mainAgentId: 'main-agent-1', role: 'main', policyVersion: 'p1', revision: 1 } },
    { type: 'agentos/main', seq: 1, time: 11, data: { marker: MAIN_SESSION_MARKER, adoptionId: 'adopt-1', revision: 1 } },
    { type: 'universe/status', seq: 2, time: 12, data: { adoptionId: 'adopt-1', status: 'active', revision: 2, mainAgentId: 'main-agent-1', tokenBudget: { dailyLimit: 10_000_000, taskLimit: 1_000_000 } } },
    { type: 'universe/leave', seq: 3, time: 13, data: { adoptionId: 'adopt-1', reason: 'user-exit', revision: 3 } },
  ]
}

function universeSessionEvents(): readonly SessionEvent[] {
  return [
    { type: 'universe/adopt', seq: SessionSeq(0), time: 10, data: { adoptionId: 'adopt-1', mainAgentId: 'main-agent-1', role: 'main', policyVersion: 'p1', revision: 1 } },
    { type: 'agentos/main', seq: SessionSeq(1), time: 11, data: { marker: MAIN_SESSION_MARKER, adoptionId: 'adopt-1', revision: 1 } },
    { type: 'universe/status', seq: SessionSeq(2), time: 12, data: { adoptionId: 'adopt-1', status: 'active', revision: 2, mainAgentId: 'main-agent-1', tokenBudget: { dailyLimit: 10_000_000, taskLimit: 1_000_000 } } },
    { type: 'universe/leave', seq: SessionSeq(3), time: 13, data: { adoptionId: 'adopt-1', reason: 'user-exit', revision: 3 } },
  ]
}

function sourceFormats(): readonly SessionFormatEvent[] {
  return [
    {
      type: 'user/message',
      seq: 0,
      time: 1,
      surfaceOp: 'append',
      data: {
        id: 'msg-agentos-main',
        role: 'user',
        source: { kind: 'agentos.main', mainSessionId: 'main-session-1', adoptionId: 'adopt-1', targetSessionId: 'child-session-1' },
        content: [{ type: 'text', text: 'directive from universe main agent' }],
      },
    },
    {
      type: 'user/message',
      seq: 1,
      time: 2,
      surfaceOp: 'append',
      data: {
        id: 'msg-agentos-child',
        role: 'user',
        source: { kind: 'agentos.child-input', fromSessionId: 'child-session-1', adoptionId: 'adopt-1' },
        content: [{ type: 'text', text: 'forwarded child input' }],
      },
    },
  ]
}

function roundTrip(events: readonly SessionFormatEvent[]) {
  const physical = released.encodeHeader(header, 0)
  const collector = new SessionFormatEventCollector()
  const decoder = released.createDecoder(physical, 'strict')
  const current = sessionFormatCatalog.createRestore(physical, { recovery: 'strict', validation: 'current' })
  for (const event of events) {
    const row = released.encodeEvent(event)
    decoder.decodeRow(row, collector)
    current.decodeRow(row)
  }
  decoder.finish(collector)
  return { legacyStrict: collector.values, currentRestored: current.finish().events }
}

describe('AgentOS Universe persistence round-trip', () => {
  it('round-trips all four log-only Universe events through strict V4 decode and current catalog restore and folds them', () => {
    const formats = universeFormatRows()
    const { legacyStrict, currentRestored } = roundTrip(formats)
    expect(legacyStrict).toHaveLength(4)
    expect(currentRestored).toHaveLength(4)
    for (let i = 0; i < formats.length; i += 1) {
      expect(legacyStrict[i]?.type).toBe(formats[i]?.type)
      expect(currentRestored[i]?.type).toBe(formats[i]?.type)
      expect(currentRestored[i]?.data).toEqual(formats[i]?.data)
    }

    const events = universeSessionEvents()
    const adopt = events[0]!
    const status = events[2]!
    const leave = events[3]!
    let state = foldUniverseEvent(initialUniverseState(), adopt)
    expect(state.status).toBe('pending_adopt')
    state = foldUniverseEvent(state, status)
    expect(state.status).toBe('active')
    expect(toUniverseView(state).tokenBudget).toEqual({ dailyLimit: 10_000_000, taskLimit: 1_000_000 })
    state = foldUniverseEvent(state, leave)
    expect(state.status).toBe('unadopted')
  })

  it('round-trips both AgentOS MessageSource variants through strict V4 decode and current catalog restore', () => {
    const formats = sourceFormats()
    const { legacyStrict, currentRestored } = roundTrip(formats)
    expect(legacyStrict).toHaveLength(2)
    expect(currentRestored).toHaveLength(2)
    for (let i = 0; i < formats.length; i += 1) {
      expect(legacyStrict[i]?.data).toEqual(formats[i]?.data)
      expect(currentRestored[i]?.data).toEqual(formats[i]?.data)
    }
  })
})
