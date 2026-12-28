/**
 * Browser client for the personal-mesh approval routes
 * (`/api/agentos/mesh/approvals` and decision POSTs). Targets are
 * document-relative so the same bundle works under the desktop origin and the
 * ordinary host web origin.
 */

/** Browser-relative approval list route. */
export const MESH_APPROVALS_ROUTE = 'api/agentos/mesh/approvals'

/** Actions accepted by the host approval decision route. */
export type MeshApprovalDecision = 'approve' | 'deny' | 'cancel'

/** Approval lifecycle status mirrored from the host inbox. */
export type MeshApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'consumed'

/** One approval request view returned by the owner-only HTTP routes. */
export interface MeshApprovalView {
  readonly requestId: string
  readonly actionKind: string
  readonly actionDigest: string
  readonly riskClass?: 'G2' | 'G3'
  readonly originNodeId: string
  readonly sessionId: string | null
  readonly summary: string | null
  readonly expiresAtMs: number
  readonly status: MeshApprovalStatus
  readonly decidedBy: string | null
  readonly decidedAt: string | null
  readonly consumedAt: string | null
}

/** Pending approvals response from `GET api/agentos/mesh/approvals`. */
export interface MeshApprovalListResponse {
  readonly pendingCount: number
  readonly approvals: readonly MeshApprovalView[]
}

/** Error carrying an optional machine code from the host response. */
export interface MeshApprovalClientError extends Error {
  code?: string
}

/** Client face consumed by the settings panel. */
export interface MeshApprovalClient {
  /** Read pending approvals. Never mutates state. */
  list(): Promise<MeshApprovalListResponse>
  /** Submit exactly one decision for one request; never auto-retries. */
  decide(requestId: string, decision: MeshApprovalDecision): Promise<MeshApprovalView>
}

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

const MAX_ROWS = 500
const MAX_FIELD_LENGTH = 2048

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  return value.length > MAX_FIELD_LENGTH ? value.slice(0, MAX_FIELD_LENGTH) : value
}

function nullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.length > MAX_FIELD_LENGTH ? value.slice(0, MAX_FIELD_LENGTH) : value
}

function parseApproval(value: unknown): MeshApprovalView {
  if (!isRecord(value)) throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval response: row')
  const requestId = value.requestId
  const actionKind = value.actionKind
  const actionDigest = value.actionDigest
  const originNodeId = value.originNodeId
  const expiresAtMs = value.expiresAtMs
  const status = value.status
  if (typeof requestId !== 'string' || requestId === ''
    || typeof actionKind !== 'string' || actionKind === ''
    || typeof actionDigest !== 'string' || actionDigest === ''
    || typeof originNodeId !== 'string' || originNodeId === ''
    || typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs)
    || (status !== 'pending' && status !== 'approved' && status !== 'denied'
      && status !== 'expired' && status !== 'cancelled' && status !== 'consumed')) {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval response: fields')
  }
  const riskClass = value.riskClass === 'G3' ? 'G3' : 'G2'
  return {
    requestId: boundedString(requestId, ''),
    actionKind: boundedString(actionKind, ''),
    actionDigest: boundedString(actionDigest, ''),
    riskClass,
    originNodeId: boundedString(originNodeId, ''),
    sessionId: nullableString(value.sessionId),
    summary: nullableString(value.summary),
    expiresAtMs,
    status,
    decidedBy: nullableString(value.decidedBy),
    decidedAt: nullableString(value.decidedAt),
    consumedAt: nullableString(value.consumedAt),
  }
}

function parseList(value: unknown): MeshApprovalListResponse {
  if (!isRecord(value)) throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval list response')
  const pendingCount = value.pendingCount
  const rows = value.approvals
  if (typeof pendingCount !== 'number' || !Number.isFinite(pendingCount) || pendingCount < 0 || !Array.isArray(rows)) {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval list response: fields')
  }
  if (rows.length > MAX_ROWS) throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval list response: too many rows')
  return {
    pendingCount: Math.floor(pendingCount),
    approvals: rows.map(parseApproval),
  }
}

function clientError(code: unknown, message: unknown, fallback: string): MeshApprovalClientError {
  const error = /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error(typeof message === 'string' && message !== '' ? message : fallback) as MeshApprovalClientError
  if (typeof code === 'string' && code !== '') error.code = code
  return error
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const payload: unknown = await response.json()
    return payload
  } catch {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid mesh approval response: JSON')
  }
}

async function failure(response: Response): Promise<MeshApprovalClientError> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = undefined
  }
  const record = isRecord(payload) ? payload : {}
  return clientError(record.code, record.message, `Mesh approval request failed with HTTP ${String(response.status)}`)
}

/**
 * Create a browser client for the owner-only mesh approval HTTP routes.
 * @param fetcher - HTTP carrier (defaults to global `fetch`).
 * @returns list/decide client; POST decisions are sent once with no automatic retry.
 */
export function createMeshApprovalClient(fetcher: Fetch = (input, init) => fetch(input, init)): MeshApprovalClient {
  return {
    async list(): Promise<MeshApprovalListResponse> {
      const response = await fetcher(MESH_APPROVALS_ROUTE, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw await failure(response)
      return parseList(await readJson(response))
    },
    async decide(requestId: string, decision: MeshApprovalDecision): Promise<MeshApprovalView> {
      const encodedId = encodeURIComponent(requestId)
      const response = await fetcher(`${MESH_APPROVALS_ROUTE}/${encodedId}/${decision}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      })
      if (!response.ok) throw await failure(response)
      return parseApproval(await readJson(response))
    },
  }
}
