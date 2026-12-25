import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  AUDIT_GENESIS_HASH,
  AuditLog,
  COMM_DEFAULT_CHANNEL,
  COMM_ERROR_CODES,
  COMM_PROTOCOL_ID,
  CommError,
  CommHub,
  CommService,
  DEFAULT_COMM_POLICY,
  EXTERNAL_TIER_LEVEL,
  ExternalGateway,
  PROOF_PROTOCOL_ID,
  PROOF_VIOLATIONS,
  assertBroadcastAuthorized,
  assertUnicastAuthorized,
  bindCommMethods,
  canonicalJson,
  createEnvelope,
  createProofRef,
  evaluateProofGate,
  hashProofBundle,
  handleJsonRpcRequest,
  isBodyType,
  isChannel,
  isCommJsonValue,
  isExternalPrincipal,
  isExternalTier,
  isIdentifier,
  isPlainObject,
  jsonByteLength,
  matchesPeerRef,
  peerRefOf,
  resolveCommPolicy,
  sha256Hex,
  validateEnvelope,
  verifyAuditChain,
  type CommEnvelope,
  type CommEnvelopeInput,
  type CommJsonValue,
  type CommPeer,
  type CommPeerInput,
  type ExternalPrincipal,
  type ExternalMethodSpec,
  type RattleProofBundle,
} from '../src/index.ts'

function expectCommError(fn: () => unknown, code: string): CommError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(CommError)
    expect((error as CommError).code).toBe(code)
    return error as CommError
  }
  throw new Error(`expected CommError ${code}`)
}

async function expectCommReject(promise: Promise<unknown>, code: string): Promise<CommError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CommError)
    expect((error as CommError).code).toBe(code)
    return error as CommError
  }
  throw new Error(`expected rejected CommError ${code}`)
}

const leadInput: CommPeerInput = { peerId: 'tree-1', treeId: 'tree-1', role: 'lead', name: 'lead', tags: ['root'] }
const childInput: CommPeerInput = { peerId: 'child-1', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1' }
const grandchildInput: CommPeerInput = { peerId: 'grand-1', treeId: 'tree-1', role: 'subagent', parentId: 'child-1' }
const externalInput: CommPeerInput = { peerId: 'ext-1', treeId: 'tree-1', role: 'external' }

function setupHub(policy = {}) {
  let clock = Date.parse('2026-12-19T00:00:00.000Z')
  const hub = new CommHub({ policy, now: () => clock })
  hub.registerPeer(leadInput)
  hub.registerPeer(childInput)
  hub.registerPeer(grandchildInput)
  hub.registerPeer(externalInput)
  return {
    hub,
    advance(ms: number) { clock += ms },
    now() { return clock },
  }
}

function validEnvelope(overrides: Partial<CommEnvelopeInput> = {}): CommEnvelopeInput {
  return {
    id: 'msg-1',
    kind: 'event',
    from: { peerId: 'child-1', treeId: 'tree-1', role: 'subagent', depth: 1, parentId: 'tree-1' },
    to: { kind: 'agent', peerId: 'tree-1' },
    body: { type: 'ping' },
    ...overrides,
  }
}

const validProofBundle: RattleProofBundle = {
  protocol: PROOF_PROTOCOL_ID,
  contractId: 'contract-vec-at',
  sourceHash: 'a'.repeat(64),
  toolchain: { rattle: '0.1.0', antt: '0.1.0', x86Model: '0.1.0' },
  environment: { arch: 'x86_64', abi: 'none', kernelVersion: '6.12', cpuFeatures: ['avx2', 'sse4_2'] },
  obligations: [{ id: 'ob-1', statement: 'index < len', status: 'proved' }],
  antt: 'proved',
  x86Model: 'verified',
}

describe('protocol primitives', () => {
  it('detects plain JSON values and rejects non-JSON ones', () => {
    expect(isCommJsonValue(null)).toBe(true)
    expect(isCommJsonValue('x')).toBe(true)
    expect(isCommJsonValue(true)).toBe(true)
    expect(isCommJsonValue(3)).toBe(true)
    expect(isCommJsonValue(Number.NaN)).toBe(false)
    expect(isCommJsonValue(undefined)).toBe(false)
    expect(isCommJsonValue(() => 1)).toBe(false)
    expect(isCommJsonValue([1, 'a', { b: [null] }])).toBe(true)
    expect(isCommJsonValue(new Date())).toBe(false)
    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto.a = 1
    expect(isCommJsonValue(nullProto)).toBe(true)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(isCommJsonValue(cycle)).toBe(false)
    expect(isCommJsonValue([cycle])).toBe(false)
    expect(jsonByteLength({ a: 1 })).toBe(7)
    expect(isIdentifier('a.b:c-1_x')).toBe(true)
    expect(isIdentifier('-bad')).toBe(false)
    expect(isChannel('chan_1')).toBe(true)
    expect(isChannel('Bad')).toBe(false)
    expect(isBodyType('contract.check')).toBe(true)
    expect(isBodyType('Bad')).toBe(false)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject({})).toBe(true)
  })

  it('compares peer refs and builds clean refs', () => {
    const hub = new CommHub()
    const lead = hub.registerPeer(leadInput)
    const child = hub.registerPeer(childInput)
    expect(peerRefOf(lead)).toEqual({ peerId: 'tree-1', treeId: 'tree-1', role: 'lead', depth: 0 })
    expect(peerRefOf(child)).toEqual({ peerId: 'child-1', treeId: 'tree-1', role: 'subagent', depth: 1, parentId: 'tree-1' })
    expect(matchesPeerRef(child, peerRefOf(child))).toBe(true)
    expect(matchesPeerRef(child, { ...peerRefOf(child), depth: 2 })).toBe(false)
  })

  it('validates envelopes with defaults and clean copies', () => {
    const envelope = createEnvelope(validEnvelope())
    expect(envelope.protocol).toBe(COMM_PROTOCOL_ID)
    expect(envelope.channel).toBe(COMM_DEFAULT_CHANNEL)
    expect(envelope.hop).toBe(0)
    expect(Date.parse(envelope.sentAt)).toBeGreaterThan(0)
    expect(validateEnvelope(envelope)).toEqual(envelope)
    const explicit = createEnvelope(validEnvelope({ channel: 'c1', hop: 2, traceId: 'trace-1' }), { maxHops: 3 })
    expect(explicit.channel).toBe('c1')
    expect(explicit.hop).toBe(2)
    expect(explicit.traceId).toBe('trace-1')
  })

  it('rejects malformed envelopes', () => {
    expectCommError(() => validateEnvelope(null), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), protocol: 3 }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), protocol: 'other/1' }), COMM_ERROR_CODES.UNSUPPORTED_PROTOCOL)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), id: '-bad' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'nope' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { peerId: 'x' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...createEnvelope(validEnvelope()).from, role: 'boss' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...createEnvelope(validEnvelope()).from, depth: -1 } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    const baseFrom = createEnvelope(validEnvelope()).from
    const leadFrom = { peerId: 'tree-1', treeId: 'tree-1', role: 'lead' as const, depth: 0 }
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...leadFrom, depth: 1 } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...baseFrom, role: 'subagent', depth: 0 } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...baseFrom, role: 'external', depth: 1 } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...leadFrom, parentId: 'p' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...baseFrom, parentId: '-bad' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...baseFrom, parentId: undefined } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), from: { ...baseFrom, parentId: 'child-1' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), to: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), to: { kind: 'agent', peerId: '-bad' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), to: { kind: 'broadcast', scope: 'all' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), to: { kind: 'other' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), channel: 'Bad' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), sentAt: 'not-a-date' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), hop: -1 }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), hop: 4 }, { maxHops: 3 }), COMM_ERROR_CODES.HOP_LIMIT)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), ttlMs: 0 }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope(), { now: Date.parse('2026-12-19T23:59:58Z') }), ttlMs: 1000 }, { now: Date.parse('2026-12-20T00:00:00Z') }), COMM_ERROR_CODES.TTL_EXPIRED)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), traceId: '-bad' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), correlationId: 'c1' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), correlationId: '-bad', kind: 'response' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'response' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), body: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), body: { type: 'Bad' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), body: { type: 'ping', payload: Number.NaN } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), body: { type: 'ping', payload: 'x'.repeat(50) } }, { maxPayloadBytes: 4 }), COMM_ERROR_CODES.PAYLOAD_TOO_LARGE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), body: undefined }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), error: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), error: { code: 'bad', message: 'x' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), error: { code: 'BAD', message: '' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), error: { code: 'BAD', message: 'x' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'response', correlationId: 'c1', body: undefined }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'response', correlationId: 'c1', error: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'response', correlationId: 'c1', error: { code: 'BAD', message: 'x', details: Number.NaN } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), kind: 'response', correlationId: 'c1', error: { code: 'BAD', message: 'x', details: 'x'.repeat(50) } }, { maxPayloadBytes: 4 }), COMM_ERROR_CODES.PAYLOAD_TOO_LARGE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), proof: null }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), proof: { contractId: 'c', bundleHash: 'xyz', gate: 'passed' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), proof: { contractId: 'c', bundleHash: 'a'.repeat(64), gate: 'other' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => validateEnvelope({ ...createEnvelope(validEnvelope()), proof: { contractId: '-bad', bundleHash: 'a'.repeat(64), gate: 'passed' } }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => createEnvelope(null as unknown as CommEnvelopeInput), COMM_ERROR_CODES.INVALID_ENVELOPE)
  })

  it('accepts valid response, error, ttl, proof, and trace fields', () => {
    const base = createEnvelope(validEnvelope())
    const response = validateEnvelope({
      ...base,
      kind: 'response',
      id: 'resp-1',
      correlationId: 'req-1',
      error: { code: 'COMM_BAD', message: 'failed', details: { retry: false } },
      body: undefined,
      ttlMs: 60_000,
      proof: { contractId: 'contract-1', bundleHash: 'b'.repeat(64), gate: 'passed' },
      traceId: 'trace-1',
      channel: 'ch',
      hop: 1,
    }, { now: Date.parse(base.sentAt), maxHops: 2 })
    expect(response.error?.code).toBe('COMM_BAD')
    expect(response.body).toBeUndefined()
    expect(response.proof?.gate).toBe('passed')
    expect(response.ttlMs).toBe(60_000)
    const responseWithBody = validateEnvelope({ ...base, kind: 'response', correlationId: 'req-1', body: { type: 'ok' } })
    expect(responseWithBody.body?.type).toBe('ok')
  })

  it('enforces unicast and broadcast authorization policy', () => {
    const hub = new CommHub()
    const lead = hub.registerPeer(leadInput)
    const child = hub.registerPeer(childInput)
    const sibling = hub.registerPeer({ peerId: 'child-2', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1' })
    const grand = hub.registerPeer(grandchildInput)
    const ext = hub.registerPeer(externalInput)
    const otherLead = hub.registerPeer({ peerId: 'tree-2', treeId: 'tree-2', role: 'lead' })
    const allowed = { allowPeerMessaging: true }
    const blocked = { allowPeerMessaging: false }

    expectCommError(() => assertUnicastAuthorized(lead, otherLead, 'event', allowed), COMM_ERROR_CODES.TREE_MISMATCH)
    expect(() => assertUnicastAuthorized(ext, lead, 'event', allowed)).not.toThrow()
    expectCommError(() => assertUnicastAuthorized(ext, child, 'event', allowed), COMM_ERROR_CODES.FORBIDDEN)
    expect(() => assertUnicastAuthorized(lead, ext, 'event', allowed)).not.toThrow()
    expectCommError(() => assertUnicastAuthorized(child, ext, 'event', allowed), COMM_ERROR_CODES.FORBIDDEN)
    expect(() => assertUnicastAuthorized(lead, grand, 'event', allowed)).not.toThrow()
    expect(() => assertUnicastAuthorized(child, lead, 'event', blocked)).not.toThrow()
    expect(() => assertUnicastAuthorized(child, grand, 'event', blocked)).not.toThrow()
    expect(() => assertUnicastAuthorized(grand, child, 'event', blocked)).not.toThrow()
    expect(() => assertUnicastAuthorized(child, sibling, 'event', allowed)).not.toThrow()
    expectCommError(() => assertUnicastAuthorized(child, sibling, 'event', blocked), COMM_ERROR_CODES.FORBIDDEN)

    expectCommError(() => assertBroadcastAuthorized(lead, 'tree', 'request', allowed), COMM_ERROR_CODES.FORBIDDEN)
    expectCommError(() => assertBroadcastAuthorized(ext, 'tree', 'event', allowed), COMM_ERROR_CODES.FORBIDDEN)
    expectCommError(() => assertBroadcastAuthorized(child, 'tree', 'event', allowed), COMM_ERROR_CODES.FORBIDDEN)
    expect(() => assertBroadcastAuthorized(lead, 'tree', 'event', allowed)).not.toThrow()
    expect(() => assertBroadcastAuthorized(child, 'children', 'event', blocked)).not.toThrow()
    expect(() => assertBroadcastAuthorized(child, 'subtree', 'event', blocked)).not.toThrow()
    expect(() => assertBroadcastAuthorized(child, 'siblings', 'event', allowed)).not.toThrow()
    expectCommError(() => assertBroadcastAuthorized(child, 'siblings', 'event', blocked), COMM_ERROR_CODES.FORBIDDEN)
  })
})

describe('audit log', () => {
  it('canonicalizes and chains entries', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: null, c: true }] })).toBe('{"a":[2,{"c":true,"d":null}],"b":1}')
    expect(canonicalJson({ a: undefined as unknown as CommJsonValue, b: 1 })).toBe('{"b":1}')
    expect(canonicalJson('x')).toBe('"x"')
    expect(canonicalJson(null)).toBe('null')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const log = new AuditLog(() => 1_700_000_000_000)
    expect(log.tail(5)).toEqual([])
    expect(log.tail(0)).toEqual([])
    expect(log.tail(1.5)).toEqual([])
    const first = log.append({ type: 'test', n: 1 })
    const second = log.append({ type: 'test', n: 2 })
    expect(first.seq).toBe(1)
    expect(first.prevHash).toBe(AUDIT_GENESIS_HASH)
    expect(second.prevHash).toBe(first.hash)
    expect(log.tail(5)).toHaveLength(2)
    expect(log.tail(1)).toEqual([second])
    expect(verifyAuditChain(log.all())).toBe(true)
    expect(verifyAuditChain(log.all().slice(1))).toBe(false)
    const tampered = [{ ...first, record: { type: 'test', n: 9 } }, second]
    expect(verifyAuditChain(tampered)).toBe(false)
    const brokenLink = [first, { ...second, prevHash: AUDIT_GENESIS_HASH }]
    expect(verifyAuditChain(brokenLink)).toBe(false)
    const empty = new AuditLog()
    expect(verifyAuditChain(empty.all())).toBe(true)
    expect(empty.all()).toEqual([])
  })
})

describe('CommHub', () => {
  it('validates policy overrides', () => {
    expect(resolveCommPolicy()).toEqual(DEFAULT_COMM_POLICY)
    expect(resolveCommPolicy({ maxHops: 2 }).maxHops).toBe(2)
    for (const key of ['maxPayloadBytes', 'maxHops', 'maxPeersPerTree', 'maxPendingRequests', 'requestTimeoutMs', 'maxMessagesPerMinute', 'maxBroadcastRecipients'] as const) {
      expectCommError(() => resolveCommPolicy({ [key]: 0 }), COMM_ERROR_CODES.INVALID_CONFIG)
      expectCommError(() => resolveCommPolicy({ [key]: 1.5 }), COMM_ERROR_CODES.INVALID_CONFIG)
    }
    expectCommError(() => resolveCommPolicy({ allowPeerMessaging: 'yes' as unknown as boolean }), COMM_ERROR_CODES.INVALID_CONFIG)
  })

  it('registers peers and rejects malformed identities', () => {
    const hub = new CommHub({ policy: { maxPeersPerTree: 4 } })
    const lead = hub.registerPeer(leadInput)
    expect(lead).toMatchObject({ peerId: 'tree-1', depth: 0, role: 'lead', name: 'lead', tags: ['root'] })
    expect(hub.registerPeer(childInput)).toMatchObject({ depth: 1, parentId: 'tree-1' })
    expect(hub.registerPeer(grandchildInput)).toMatchObject({ depth: 2, parentId: 'child-1' })
    expect(hub.registerPeer(externalInput)).toMatchObject({ depth: 0, role: 'external' })
    expectCommError(() => hub.registerPeer(externalInput), COMM_ERROR_CODES.DUPLICATE_PEER)
    expectCommError(() => hub.registerPeer({ peerId: 'ext-2', treeId: 'tree-1', role: 'external' }), COMM_ERROR_CODES.PEER_LIMIT)

    const other = new CommHub()
    expectCommError(() => other.registerPeer(null as unknown as CommPeerInput), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, peerId: '-bad' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, treeId: '-bad' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, role: 'boss' as unknown as 'lead' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, name: '' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, name: 'x'.repeat(129) }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, tags: 'x' as unknown as string[] }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, tags: Array.from({ length: 17 }, (_, i) => `t${i}`) }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, tags: [''] }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, tags: ['x'.repeat(65)] }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, parentId: '-bad' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, depth: 1.5 }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, peerId: 'other-tree' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, parentId: 'p' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ ...leadInput, depth: 1 }), COMM_ERROR_CODES.INVALID_PEER)
    expect(() => other.registerPeer(leadInput)).not.toThrow()
    expectCommError(() => other.registerPeer(leadInput), COMM_ERROR_CODES.DUPLICATE_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'ext', treeId: 'tree-1', role: 'external', parentId: 'tree-1' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'ext', treeId: 'tree-1', role: 'external', depth: 1 }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'ext', treeId: 'missing', role: 'external' }), COMM_ERROR_CODES.UNKNOWN_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'c', treeId: 'tree-1', role: 'subagent' }), COMM_ERROR_CODES.INVALID_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'c', treeId: 'tree-1', role: 'subagent', parentId: 'missing' }), COMM_ERROR_CODES.UNKNOWN_PEER)
    expectCommError(() => other.registerPeer({ peerId: 'c', treeId: 'other-tree', role: 'subagent', parentId: 'tree-1' }), COMM_ERROR_CODES.TREE_MISMATCH)
    expectCommError(() => other.registerPeer({ peerId: 'c', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1', depth: 2 }), COMM_ERROR_CODES.INVALID_PEER)
    other.registerPeer({ peerId: 'ext-2', treeId: 'tree-1', role: 'external' })
    expectCommError(() => other.registerPeer({ peerId: 'c2', treeId: 'tree-1', role: 'subagent', parentId: 'ext-2' }), COMM_ERROR_CODES.INVALID_PEER)
  })

  it('reads, lists, subscribes, unregisters, and clears inboxes', () => {
    const { hub, advance } = setupHub()
    expect(hub.getPeer('tree-1')?.tags).toEqual(['root'])
    expect(hub.getPeer('missing')).toBeUndefined()
    const copy = hub.getPeer('tree-1')
    copy?.tags?.push('mutated')
    expect(hub.getPeer('tree-1')?.tags).toEqual(['root'])
    expect(hub.listPeers()).toHaveLength(4)
    expect(hub.listPeers('tree-1')).toHaveLength(4)
    expect(hub.listPeers('tree-2')).toHaveLength(0)
    expectCommError(() => hub.onMessage('missing', () => {}), COMM_ERROR_CODES.UNKNOWN_PEER)
    expectCommError(() => hub.onMessage('tree-1', 'nope' as unknown as () => void), COMM_ERROR_CODES.INVALID_PEER)
    const seen: CommEnvelope[] = []
    const handler = (envelope: CommEnvelope): void => { seen.push(envelope) }
    const off = hub.onMessage('tree-1', handler)
    const off2 = hub.onMessage('tree-1', () => { throw new Error('handler boom') })
    expect(hub.send(validEnvelope()).deliveredTo).toEqual(['tree-1'])
    expect(seen).toHaveLength(1)
    expect(hub.inbox('tree-1')).toHaveLength(1)
    expect(hub.inbox('missing')).toEqual([])
    expect(hub.audit.all().some(entry => entry.record.type === 'comm.handler' && entry.record.errorCode === COMM_ERROR_CODES.HANDLER_ERROR)).toBe(true)
    off()
    off()
    off2()
    hub.clearInbox('tree-1')
    expect(hub.inbox('tree-1')).toEqual([])
    const off3 = hub.onMessage('child-1', () => {})
    expect(hub.unregisterPeer('missing')).toBe(false)
    expect(hub.unregisterPeer('child-1')).toBe(true)
    off3()
    expect(hub.getPeer('child-1')).toBeUndefined()
    advance(1000)
    expect(hub.send(validEnvelope({ id: 'msg-2', from: peerRefOf(hub.getPeer('grand-1') as CommPeer) })).deliveredTo).toEqual(['tree-1'])
  })

  it('delivers unicast/broadcast traffic, dedupes, rate limits, and audits', () => {
    const { hub, advance } = setupHub({ maxMessagesPerMinute: 3, maxBroadcastRecipients: 1 })
    const child = hub.getPeer('child-1') as CommPeer
    const receipt = hub.send(validEnvelope({ proof: { contractId: 'c1', bundleHash: 'a'.repeat(64), gate: 'passed' } }))
    expect(receipt.deliveredTo).toEqual(['tree-1'])
    expect(receipt.envelope.hop).toBe(0)
    expect(hub.inbox('tree-1')[0]?.hop).toBe(1)
    expectCommError(() => hub.send(validEnvelope()), COMM_ERROR_CODES.DUPLICATE_MESSAGE)
    expectCommError(() => hub.send(validEnvelope({ id: 'msg-bad', to: { kind: 'agent', peerId: 'missing' } })), COMM_ERROR_CODES.UNKNOWN_PEER)
    expectCommError(() => hub.send({ ...validEnvelope({ id: 'msg-spoof' }), from: { ...peerRefOf(child), depth: 2 } }), COMM_ERROR_CODES.UNAUTHORIZED)
    expectCommError(() => hub.send({ ...validEnvelope({ id: 'msg-unreg' }), from: { peerId: 'ghost', treeId: 'tree-1', role: 'subagent', depth: 1 } }), COMM_ERROR_CODES.UNAUTHORIZED)
    expectCommError(() => hub.send({ ...validEnvelope({ id: 'msg-nofrom' }), from: undefined as unknown as CommEnvelopeInput['from'] }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => hub.send(null as unknown as CommEnvelopeInput), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => hub.send(validEnvelope({ id: 'msg-bc-big', kind: 'event', from: peerRefOf(hub.getPeer('tree-1') as CommPeer), to: { kind: 'broadcast', scope: 'tree' } })), COMM_ERROR_CODES.BROADCAST_TOO_LARGE)

    const { hub: hub2 } = setupHub({ maxBroadcastRecipients: 10 })
    const broadcastReceipt = hub2.send(validEnvelope({ id: 'bc-children', to: { kind: 'broadcast', scope: 'children' } }))
    expect(broadcastReceipt.deliveredTo).toEqual(['grand-1'])
    expect(hub2.send(validEnvelope({ id: 'bc-tree', from: peerRefOf(hub2.getPeer('tree-1') as CommPeer), to: { kind: 'broadcast', scope: 'tree' } })).deliveredTo).toEqual(['child-1', 'grand-1'])
    expect(hub2.send(validEnvelope({ id: 'bc-subtree', to: { kind: 'broadcast', scope: 'subtree' } })).deliveredTo).toEqual(['grand-1'])
    expect(hub2.send(validEnvelope({ id: 'bc-siblings', to: { kind: 'broadcast', scope: 'siblings' } })).deliveredTo).toEqual([])
    const second = hub2.registerPeer({ peerId: 'child-2', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1' })
    expect(hub2.send(validEnvelope({ id: 'bc-siblings-2', to: { kind: 'broadcast', scope: 'siblings' } })).deliveredTo).toEqual(['child-2'])
    expect(second.peerId).toBe('child-2')
    expect(hub2.send(validEnvelope({ id: 'bc-children-lead', from: peerRefOf(hub2.getPeer('tree-1') as CommPeer), to: { kind: 'broadcast', scope: 'children' } })).deliveredTo).toEqual(['child-1', 'child-2'])

    // Rate limit: 3 accepted per 60s window.
    hub.send(validEnvelope({ id: 'rate-2' }))
    hub.send(validEnvelope({ id: 'rate-3' }))
    expectCommError(() => hub.send(validEnvelope({ id: 'rate-4' })), COMM_ERROR_CODES.RATE_LIMITED)
    advance(61_000)
    expect(hub.send(validEnvelope({ id: 'rate-5' })).deliveredTo).toEqual(['tree-1'])
    expect(verifyAuditChain(hub.audit.all())).toBe(true)
    const rejected = hub.audit.all().find(entry => entry.record.outcome === 'rejected' && entry.record.errorCode === COMM_ERROR_CODES.UNKNOWN_PEER)
    expect(rejected?.record.errorCode).toBe(COMM_ERROR_CODES.UNKNOWN_PEER)
  })

  it('supports request/response correlation, timeouts, limits, and shutdown', async () => {
    const { hub, advance } = setupHub({ requestTimeoutMs: 50, maxPendingRequests: 2 })
    const promise = hub.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-1', channel: 'c1', traceId: 't1', ttlMs: 5000, proof: { contractId: 'c1', bundleHash: 'a'.repeat(64), gate: 'passed' } })
    const requestEnvelope = hub.inbox('tree-1')[0] as CommEnvelope
    expect(requestEnvelope.kind).toBe('request')
    expect(requestEnvelope.id).toBe('req-1')
    expect(requestEnvelope.channel).toBe('c1')
    expect(requestEnvelope.traceId).toBe('t1')
    expect(requestEnvelope.proof?.gate).toBe('passed')
    expectCommError(() => hub.respond('tree-1', requestEnvelope, {}), COMM_ERROR_CODES.INVALID_ENVELOPE)
    expectCommError(() => hub.respond('missing', requestEnvelope, { body: { type: 'ok' } }), COMM_ERROR_CODES.UNKNOWN_PEER)
    const responseReceipt = hub.respond('tree-1', requestEnvelope, { body: { type: 'ok', payload: { answer: 42 } } }, { id: 'resp-1' })
    expect(responseReceipt.envelope.kind).toBe('response')
    expect(responseReceipt.envelope.correlationId).toBe('req-1')
    const resolved = await promise
    expect(resolved.id).toBe('resp-1')
    expect(resolved.hop).toBe(1)
    expect(resolved.body?.payload).toEqual({ answer: 42 })

    // Error response passes through.
    const errorPromise = hub.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-2' })
    const secondRequest = hub.inbox('tree-1').at(-1) as CommEnvelope
    hub.respond('tree-1', secondRequest, { error: { code: 'E_FAIL', message: 'nope' } }, { id: 'resp-2' })
    const errorResponse = await errorPromise
    expect(errorResponse.error?.code).toBe('E_FAIL')

    // Timeout path.
    const timedOut = hub.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-timeout', timeoutMs: 10 })
    await expectCommReject(timedOut, COMM_ERROR_CODES.REQUEST_TIMEOUT)

    // Validation paths.
    expectCommError(() => hub.request('missing', 'tree-1', { type: 'ask' }), COMM_ERROR_CODES.UNKNOWN_PEER)
    expectCommError(() => hub.request('child-1', 'tree-1', { type: 'ask' }, { timeoutMs: 0 }), COMM_ERROR_CODES.INVALID_CONFIG)
    expectCommError(() => hub.request('child-1', 'tree-1', { type: 'ask' }, { id: '-bad' }), COMM_ERROR_CODES.INVALID_ENVELOPE)
    // A failed send must not leak its pending slot.
    expectCommError(() => hub.request('child-1', 'missing', { type: 'ask' }, { id: 'req-fail' }), COMM_ERROR_CODES.UNKNOWN_PEER)
    const p1 = hub.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-3' })
    const p2 = hub.request('grand-1', 'tree-1', { type: 'ask' }, { id: 'req-4' })
    expectCommError(() => hub.request('tree-1', 'grand-1', { type: 'ask' }, { id: 'req-5' }), COMM_ERROR_CODES.PENDING_LIMIT)
    expectCommError(() => hub.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-3' }), COMM_ERROR_CODES.DUPLICATE_MESSAGE)
    // Unregistering a peer rejects its pending requests.
    hub.unregisterPeer('child-1')
    await expectCommReject(p1, COMM_ERROR_CODES.UNKNOWN_PEER)
    hub.dispose()
    await expectCommReject(p2, COMM_ERROR_CODES.SHUTDOWN)
    hub.dispose()
    expectCommError(() => hub.registerPeer({ peerId: 'late', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1' }), COMM_ERROR_CODES.SHUTDOWN)
    expectCommError(() => hub.send(validEnvelope({ id: 'late-msg' })), COMM_ERROR_CODES.SHUTDOWN)
    expectCommError(() => hub.request('tree-1', 'grand-1', { type: 'ask' }), COMM_ERROR_CODES.SHUTDOWN)

    // Response without matching pending request is rejected.
    const { hub: hub3 } = setupHub()
    const from = peerRefOf(hub3.getPeer('tree-1') as CommPeer)
    expectCommError(() => hub3.send({
      id: 'orphan-response',
      kind: 'response',
      from,
      to: { kind: 'agent', peerId: 'child-1' },
      correlationId: 'missing-request',
      body: { type: 'ok' },
    }), COMM_ERROR_CODES.CORRELATION_MISMATCH)
    const { hub: hub4 } = setupHub()
    const reqPromise = hub4.request('child-1', 'tree-1', { type: 'ask' }, { id: 'req-9' })
    // Response from the wrong peer must mismatch.
    expectCommError(() => hub4.send({
      id: 'wrong-responder',
      kind: 'response',
      from: peerRefOf(hub4.getPeer('grand-1') as CommPeer),
      to: { kind: 'agent', peerId: 'child-1' },
      correlationId: 'req-9',
      body: { type: 'ok' },
    }), COMM_ERROR_CODES.CORRELATION_MISMATCH)
    hub4.respond('tree-1', hub4.inbox('tree-1')[0] as CommEnvelope, { body: { type: 'ok' } })
    await reqPromise
    advance(1)
  })
})

describe('ExternalGateway', () => {
  const observe: ExternalPrincipal = { id: 'sdk-1', tier: 'observe', scopes: ['comm.read'] }
  const admin: ExternalPrincipal = { id: 'sdk-3', tier: 'admin', scopes: ['*'] }

  it('validates tiers and principals', () => {
    expect(isExternalTier('observe')).toBe(true)
    expect(isExternalTier('root')).toBe(false)
    expect(isExternalPrincipal(observe)).toBe(true)
    expect(isExternalPrincipal(null)).toBe(false)
    expect(isExternalPrincipal({ ...observe, id: '-bad' })).toBe(false)
    expect(isExternalPrincipal({ ...observe, tier: 'root' })).toBe(false)
    expect(isExternalPrincipal({ ...observe, scopes: 'comm.read' })).toBe(false)
    expect(isExternalPrincipal({ ...observe, scopes: [''] })).toBe(false)
    expect(isExternalPrincipal({ ...observe, allowedSessions: ['-bad'] })).toBe(false)
    expect(isExternalPrincipal({ ...observe, allowedSessions: 'tree-1' })).toBe(false)
    expect(EXTERNAL_TIER_LEVEL.admin).toBe(3)
  })

  it('registers methods and lists only permitted ones', () => {
    const gateway = new ExternalGateway()
    const ping: ExternalMethodSpec = { name: 'comm.ping', tier: 'observe', scopes: [], description: 'ping', handler: () => 'pong' }
    expectCommError(() => new ExternalGateway({ maxCallsPerMinute: 0 }), COMM_ERROR_CODES.INVALID_CONFIG)
    expect(gateway.registerMethod(ping)).toEqual({ name: 'comm.ping', tier: 'observe', scopes: [], description: 'ping' })
    expectCommError(() => gateway.registerMethod(ping), COMM_ERROR_CODES.DUPLICATE_METHOD)
    expectCommError(() => gateway.registerMethod(null as unknown as ExternalMethodSpec), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'ping' }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'Bad.ping' }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: `a.${'b'.repeat(130)}` }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'x.y', tier: 'root' as unknown as 'observe' }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'x.y', scopes: [''] }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'x.y', description: '' }), COMM_ERROR_CODES.INVALID_METHOD)
    expectCommError(() => gateway.registerMethod({ ...ping, name: 'x.y', handler: null as unknown as () => CommJsonValue }), COMM_ERROR_CODES.INVALID_METHOD)
    expect(gateway.registerMethods([{ ...ping, name: 'comm.other', scopes: ['comm.read'] }])).toHaveLength(1)
    expectCommError(() => gateway.listMethods(null as unknown as ExternalPrincipal), COMM_ERROR_CODES.INVALID_PRINCIPAL)
    expect(gateway.listMethods(observe).map(method => method.name)).toEqual(['comm.ping', 'comm.other'])
    expect(gateway.listMethods({ ...observe, scopes: [] }).map(method => method.name)).toEqual(['comm.ping'])
    expect(gateway.listMethods({ ...observe, tier: 'session' }).map(method => method.name)).toEqual(['comm.ping', 'comm.other'])
  })

  it('enforces tier, scope, rate, session, and handler checks', async () => {
    let clock = 1_000_000
    const gateway = new ExternalGateway({ now: () => clock, maxCallsPerMinute: 2 })
    gateway.registerMethod({ name: 'comm.echo', tier: 'session', scopes: ['comm.read'], description: 'echo', handler: (params) => params ?? null })
    gateway.registerMethod({ name: 'comm.badjson', tier: 'observe', scopes: [], description: 'bad', handler: () => Number.NaN as unknown as CommJsonValue })
    gateway.registerMethod({ name: 'comm.commerr', tier: 'observe', scopes: [], description: 'err', handler: () => { throw new CommError(COMM_ERROR_CODES.SESSION_DENIED, 'denied') } })
    gateway.registerMethod({ name: 'comm.throw', tier: 'observe', scopes: [], description: 'throw', handler: () => { throw new Error('boom') } })
    gateway.registerMethod({ name: 'comm.throw2', tier: 'observe', scopes: [], description: 'throw2', handler: () => { throw 'raw' } })

    await expectCommReject(gateway.invoke(null as unknown as ExternalPrincipal, 'comm.echo'), COMM_ERROR_CODES.INVALID_PRINCIPAL)
    await expectCommReject(gateway.invoke(observe, 'comm.echo', Number.NaN as unknown as CommJsonValue), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(observe, 'comm.missing'), COMM_ERROR_CODES.UNKNOWN_METHOD)
    await expectCommReject(gateway.invoke({ ...observe, scopes: ['*'] }, 'comm.echo'), COMM_ERROR_CODES.FORBIDDEN_TIER)
    await expectCommReject(gateway.invoke({ id: 'sdk-x', tier: 'session', scopes: [] }, 'comm.echo'), COMM_ERROR_CODES.SCOPE_DENIED)

    expect(await gateway.invoke({ id: 'sdk-z', tier: 'session', scopes: ['*'] }, 'comm.echo', { n: 1 })).toEqual({ n: 1 })
    expect(await gateway.invoke({ id: 'sdk-z', tier: 'session', scopes: ['*'] }, 'comm.echo')).toBeNull()
    await expectCommReject(gateway.invoke({ id: 'sdk-z', tier: 'session', scopes: ['*'] }, 'comm.echo'), COMM_ERROR_CODES.EXT_RATE_LIMITED)
    clock += 61_000
    await expectCommReject(gateway.invoke(admin, 'comm.badjson'), COMM_ERROR_CODES.HANDLER_ERROR)
    await expectCommReject(gateway.invoke(admin, 'comm.commerr'), COMM_ERROR_CODES.SESSION_DENIED)
    clock += 61_000
    await expectCommReject(gateway.invoke(admin, 'comm.throw'), COMM_ERROR_CODES.HANDLER_ERROR)
    const rawThrow = await expectCommReject(gateway.invoke(admin, 'comm.throw2'), COMM_ERROR_CODES.HANDLER_ERROR)
    expect(rawThrow.message).toBe('method handler failed')
    clock += 61_000
    // Snapshot isolation: handler receives a copy of principal scopes.
    const scopes = ['*']
    const mutable: ExternalPrincipal = { id: 'sdk-m', tier: 'session', scopes }
    let captured: ExternalPrincipal | undefined
    gateway.registerMethod({ name: 'comm.capture', tier: 'observe', scopes: [], description: 'cap', handler: (_p, ctx) => { captured = ctx.principal; ctx.assertSession('tree-1'); return { requestId: ctx.requestId.length } } })
    await gateway.invoke(mutable, 'comm.capture')
    expect(captured?.scopes).toEqual(['*'])
    expect(captured).not.toBe(mutable)
    expectCaptured(captured as ExternalPrincipal, mutable)
    await expectCommReject(gateway.invoke({ ...mutable, allowedSessions: ['other'] }, 'comm.capture'), COMM_ERROR_CODES.SESSION_DENIED)
  })

  function expectCaptured(captured: ExternalPrincipal, original: ExternalPrincipal): void {
    if (captured.scopes[0] !== undefined) captured.scopes[0] = 'changed'
    expect(original.scopes).toEqual(['*'])
  }

  it('maps failures through JSON-RPC 2.0', async () => {
    const gateway = new ExternalGateway()
    gateway.registerMethod({ name: 'comm.ping', tier: 'observe', scopes: [], description: 'ping', handler: () => ({ ok: true }) })
    const principal: ExternalPrincipal = { id: 'sdk-rpc', tier: 'observe', scopes: ['*'] }
    expect(await handleJsonRpcRequest(gateway, principal, null)).toMatchObject({ id: null, error: { code: -32600 } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: {}, method: 'comm.ping' })).toMatchObject({ id: null, error: { code: -32600 } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '1.0', id: 1, method: 'comm.ping' })).toMatchObject({ id: 1, error: { code: -32600 } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 2, method: '' })).toMatchObject({ id: 2, error: { code: -32600 } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 3, method: 'comm.ping', params: Number.NaN })).toMatchObject({ id: 3, error: { code: -32602 } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 'a', method: 'comm.ping' })).toEqual({ jsonrpc: '2.0', id: 'a', result: { ok: true } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: null, method: 'comm.ping' })).toMatchObject({ id: null, result: { ok: true } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', method: 'comm.ping' })).toMatchObject({ id: null, result: { ok: true } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 4, method: 'comm.nope' })).toMatchObject({ id: 4, error: { code: -32601, data: { code: COMM_ERROR_CODES.UNKNOWN_METHOD } } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 5, method: 'comm.ping' }).then(async () => handleJsonRpcRequest(gateway, null as unknown as ExternalPrincipal, { jsonrpc: '2.0', id: 6, method: 'comm.ping' }))).toMatchObject({ id: 6, error: { code: -32600 } })
    expect(await handleJsonRpcRequest(gateway, { id: 'sdk-obs', tier: 'observe', scopes: [] } as ExternalPrincipal, { jsonrpc: '2.0', id: 7, method: 'comm.other' })).toMatchObject({ id: 7, error: { code: -32601 } })
    gateway.registerMethod({ name: 'comm.invalidParams', tier: 'observe', scopes: [], description: 'x', handler: () => { throw new CommError(COMM_ERROR_CODES.INVALID_PARAMS, 'bad params') } })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 8, method: 'comm.invalidParams' })).toMatchObject({ id: 8, error: { code: -32602 } })
    gateway.registerMethod({ name: 'comm.denied', tier: 'admin', scopes: [], description: 'x', handler: () => null })
    expect(await handleJsonRpcRequest(gateway, principal, { jsonrpc: '2.0', id: 9, method: 'comm.denied' })).toMatchObject({ id: 9, error: { code: -32000, data: { code: COMM_ERROR_CODES.FORBIDDEN_TIER } } })
    const broken = { invoke: async () => { throw new Error('transport exploded') } } as unknown as ExternalGateway
    expect(await handleJsonRpcRequest(broken, principal, { jsonrpc: '2.0', id: 10, method: 'comm.ping' })).toMatchObject({ id: 10, error: { code: -32603 } })
  })

  it('binds the default bounded catalog over an external session', async () => {
    const { hub } = setupHub()
    hub.registerPeer({ peerId: 'tree-2', treeId: 'tree-2', role: 'lead' })
    hub.onMessage('tree-1', (envelope) => {
      if (envelope.kind === 'request') {
        hub.respond('tree-1', envelope, { body: { type: 'answer', payload: { echo: envelope.body?.payload ?? null } } })
      }
    })
    const gateway = new ExternalGateway()
    const methods = bindCommMethods(gateway, hub)
    expect(methods.map(method => method.name)).toEqual(['comm.ping', 'comm.peers.list', 'comm.audit.tail', 'comm.inbox.read', 'comm.message.send'])
    const full: ExternalPrincipal = { id: 'sdk-full', tier: 'session', scopes: ['comm.read', 'comm.audit', 'comm.send'] }

    expect(await gateway.invoke(full, 'comm.ping')).toMatchObject({ protocol: COMM_PROTOCOL_ID })
    expect(await gateway.invoke(full, 'comm.peers.list')).toMatchObject({ peers: expect.any(Array) })
    expect(await gateway.invoke({ ...full, allowedSessions: ['tree-1'] }, 'comm.peers.list')).toMatchObject({ peers: expect.any(Array) })
    expect(await gateway.invoke({ ...full, allowedSessions: [] }, 'comm.peers.list')).toEqual({ peers: [] })
    expect(await gateway.invoke(full, 'comm.peers.list', { sessionId: 'tree-1' })).toMatchObject({ peers: expect.any(Array) })
    await expectCommReject(gateway.invoke(full, 'comm.peers.list', { sessionId: 3 }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.peers.list', 'bad'), COMM_ERROR_CODES.INVALID_PARAMS)
    expect(await gateway.invoke(full, 'comm.peers.list', { sessionId: 'empty-tree' })).toEqual({ peers: [] })

    expect(await gateway.invoke(full, 'comm.audit.tail')).toMatchObject({ entries: expect.any(Array) })
    expect(await gateway.invoke(full, 'comm.audit.tail', { limit: 1 })).toMatchObject({ entries: expect.any(Array) })
    await expectCommReject(gateway.invoke(full, 'comm.audit.tail', { limit: 0 }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.audit.tail', { limit: 101 }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.audit.tail', 'bad'), COMM_ERROR_CODES.INVALID_PARAMS)

    expect(await gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1' })).toEqual({ messages: [] })
    await expectCommReject(gateway.invoke(full, 'comm.inbox.read', undefined), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1', peerId: '-bad' }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1', peerId: 'missing' }), COMM_ERROR_CODES.UNKNOWN_PEER)
    await expectCommReject(gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1', peerId: 'tree-2' }), COMM_ERROR_CODES.TREE_MISMATCH)

    await expectCommReject(gateway.invoke(full, 'comm.message.send', undefined), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'Bad' }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', kind: 'bad' }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', channel: 'Bad' }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', ttlMs: 0 }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', payload: Number.NaN }), COMM_ERROR_CODES.INVALID_PARAMS)
    await expectCommReject(gateway.invoke(full, 'comm.message.send', { sessionId: 'no-lead', type: 'chat' }), COMM_ERROR_CODES.UNKNOWN_PEER)

    const sentEvent = await gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', channel: 'ext', payload: { hello: true } })
    expect(sentEvent).toMatchObject({ accepted: true, kind: 'event', deliveredTo: ['tree-1'] })
    const sentAgain = await gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat' })
    expect(sentAgain).toMatchObject({ accepted: true, kind: 'event' })
    const requestResult = await gateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', kind: 'request', payload: { n: 7 } })
    expect(requestResult).toMatchObject({ accepted: true, kind: 'request', response: { kind: 'response', body: { payload: { echo: { n: 7 } } } } })
    // External inbox can be read through the external peer id.
    const read = await gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1', peerId: 'external:sdk-full:tree-1' })
    expect(read).toMatchObject({ messages: expect.any(Array) })
    // Request timeout propagates as a CommError with stable code.
    const slowHub = new CommHub({ policy: { requestTimeoutMs: 10 } })
    slowHub.registerPeer(leadInput)
    const slowGateway = new ExternalGateway()
    bindCommMethods(slowGateway, slowHub)
    await expectCommReject(slowGateway.invoke(full, 'comm.message.send', { sessionId: 'tree-1', type: 'chat', kind: 'request' }), COMM_ERROR_CODES.REQUEST_TIMEOUT)
    // Reading via a known in-tree peer.
    expect(await gateway.invoke(full, 'comm.inbox.read', { sessionId: 'tree-1', peerId: 'tree-1' })).toMatchObject({ messages: expect.any(Array) })
    expect(gateway.audit.all().some(entry => entry.record.type === 'external.call' && entry.record.outcome === 'ok')).toBe(true)
    expect(verifyAuditChain(gateway.audit.all())).toBe(true)
  })
})

describe('Rattle proof gate', () => {
  it('allows a fully proved bundle and rejects each missing gate', () => {
    const bundle = { ...validProofBundle }
    const ok = evaluateProofGate(bundle)
    expect(ok.allowed).toBe(true)
    expect(ok.violations).toEqual([])
    expect(ok.bundleHash).toBe(hashProofBundle(bundle as unknown as CommJsonValue))
    expect(evaluateProofGate(bundle, { requireX86Model: false }).allowed).toBe(true)
    expect(evaluateProofGate({ ...bundle, x86Model: 'skipped' }, { requireX86Model: false }).allowed).toBe(true)
    expect(evaluateProofGate(bundle, { expectedEnvironment: { ...bundle.environment, cpuFeatures: ['sse4_2', 'avx2', 'avx2'] } }).allowed).toBe(true)
    expect(evaluateProofGate(bundle, { expectedEnvironment: { ...bundle.environment, cpuFeatures: ['avx2'] } }).violations.map(v => v.code)).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)

    expect(evaluateProofGate(null)).toMatchObject({ allowed: false, violations: [{ code: PROOF_VIOLATIONS.INVALID_BUNDLE }] })
    const codes = (input: unknown, policy?: Parameters<typeof evaluateProofGate>[1]) =>
      evaluateProofGate(input, policy).violations.map(violation => violation.code)
    expect(codes({ ...bundle, protocol: 'other/1' })).toContain(PROOF_VIOLATIONS.UNSUPPORTED_PROTOCOL)
    expect(codes({ ...bundle, contractId: '' })).toContain(PROOF_VIOLATIONS.INVALID_BUNDLE)
    expect(codes({ ...bundle, sourceHash: 'xyz' })).toContain(PROOF_VIOLATIONS.SOURCE_HASH_INVALID)
    expect(codes({ ...bundle, toolchain: null })).toContain(PROOF_VIOLATIONS.TOOLCHAIN_UNPINNED)
    expect(codes({ ...bundle, toolchain: { rattle: '', antt: 'x', x86Model: 'y' } })).toContain(PROOF_VIOLATIONS.TOOLCHAIN_UNPINNED)
    expect(codes({ ...bundle, obligations: [] })).toContain(PROOF_VIOLATIONS.NO_OBLIGATIONS)
    expect(codes({ ...bundle, obligations: 'x' })).toContain(PROOF_VIOLATIONS.NO_OBLIGATIONS)
    expect(codes({ ...bundle, obligations: [{ id: '', statement: 's', status: 'proved' }] })).toContain(PROOF_VIOLATIONS.INVALID_BUNDLE)
    expect(codes({ ...bundle, obligations: [{ id: 'o', statement: 's', status: 'open' }] })).toContain(PROOF_VIOLATIONS.OBLIGATIONS_OPEN)
    expect(codes({ ...bundle, obligations: [{ id: 'o', statement: 's', status: 'failed' }] })).toContain(PROOF_VIOLATIONS.OBLIGATIONS_OPEN)
    expect(codes({ ...bundle, antt: 'unproved' })).toContain(PROOF_VIOLATIONS.ANTT_NOT_PROVED)
    expect(codes({ ...bundle, x86Model: 'failed' })).toContain(PROOF_VIOLATIONS.X86_MODEL_NOT_VERIFIED)
    expect(codes({ ...bundle, environment: null })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'arm64', abi: 'none', kernelVersion: '6', cpuFeatures: [] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'x86_64', abi: 'bad', kernelVersion: '6', cpuFeatures: [] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'x86_64', abi: 'none', kernelVersion: '', cpuFeatures: [] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'x86_64', abi: 'none', kernelVersion: '6', cpuFeatures: [''] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'x86_64', abi: 'glibc', kernelVersion: '6', cpuFeatures: [] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    expect(codes({ ...bundle, environment: { arch: 'x86_64', abi: 'none', kernelVersion: '6', cpuFeatures: [] } }, { expectedEnvironment: { arch: 'x86_64', abi: 'none', kernelVersion: '6.13', cpuFeatures: [] } })).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
    const cyclic: Record<string, unknown> = { ...bundle }
    cyclic.self = cyclic
    expect(codes(cyclic)).toContain(PROOF_VIOLATIONS.INVALID_BUNDLE)
    // createProofRef carries only contract id, hash, gate.
    const ref = createProofRef(bundle)
    expect(ref).toEqual({ contractId: bundle.contractId, bundleHash: hashProofBundle(bundle as unknown as CommJsonValue), gate: 'passed' })
    expect(createProofRef(bundle, 'not-required').gate).toBe('not-required')
    expect(bundle.environment.abi).toBe('none')
  })
})

describe('CommService plugin', () => {
  it('mounts as ctx.comm and disposes the hub with its fiber', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(CommService, { policy: { maxHops: 3 }, externalMaxCallsPerMinute: 10 })
    const service = ctx.comm
    expect(service).toBeInstanceOf(CommService)
    expect(service.hub.policy.maxHops).toBe(3)
    expect(service.external.listMethods({ id: 'p', tier: 'session', scopes: ['*'] })).toHaveLength(5)
    expect(service.registerPeer(leadInput).peerId).toBe('tree-1')
    expect(service.registerPeer(childInput).peerId).toBe('child-1')
    service.hub.onMessage('tree-1', (envelope) => {
      if (envelope.kind === 'request') service.respond('tree-1', envelope, { body: { type: 'ok' } })
    })
    expect(service.send(validEnvelope()).deliveredTo).toEqual(['tree-1'])
    const requested = service.request('child-1', 'tree-1', { type: 'ask' })
    expect((await requested).body?.type).toBe('ok')
    service.registerExternalMethod({ name: 'custom.echo', tier: 'observe', scopes: [], description: 'echo', handler: params => params ?? null })
    expect(await service.invokeExternal({ id: 'p', tier: 'observe', scopes: [] }, 'custom.echo', { x: 1 })).toEqual({ x: 1 })
    expect(service.auditLog().length).toBeGreaterThan(0)
    expect(service.verifyAuditChain()).toBe(true)
    await fiber.dispose()
    expectCommError(() => service.registerPeer({ peerId: 'late', treeId: 'tree-1', role: 'subagent', parentId: 'tree-1' }), COMM_ERROR_CODES.SHUTDOWN)
  })

  it('supports disabling the default catalog and rejects bad config', async () => {
    const ctx = new Context()
    await ctx.plugin(CommService, { enableDefaultExternalCatalog: false })
    expect(ctx.comm.external.listMethods({ id: 'p', tier: 'admin', scopes: [] })).toEqual([])
    expectCommError(() => new CommService(new Context(), { policy: 'bad' as unknown as Record<string, never> }), COMM_ERROR_CODES.INVALID_CONFIG)
    expectCommError(() => new CommService(new Context(), { policy: { maxHops: 0 } }), COMM_ERROR_CODES.INVALID_CONFIG)
  })
})