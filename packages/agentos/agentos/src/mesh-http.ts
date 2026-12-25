/**
 * Owner-only HTTP routes for the Personal Agent Mesh.
 *
 * - `GET /api/agentos/mesh` returns the mesh snapshot plus stream summaries.
 * - `GET /api/agentos/mesh/approvals` returns pending approvals.
 * - `POST /api/agentos/mesh/approvals/:requestId/approve|deny|cancel` records an owner decision.
 * - `GET /api/agentos/mesh/priority-mode` returns priority-mode status and pending requests.
 * - `POST /api/agentos/mesh/priority-mode/request` submits a G2 priority-mode approval request.
 * - `POST /api/agentos/mesh/priority-mode/apply` consumes an approved request and applies it.
 * - `POST /api/agentos/mesh/events` validates a bounded environment event and feeds
 *   `runtime.mesh.proactive.ingest`; it never accepts or executes tool/command input.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentOsError, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import type { MeshEvent, MeshEventSource } from '@deepseek-ai/dsh-agentos-mesh'
import { isMeshPriorityMode } from './mesh-priority-mode.ts'
import type { AgentOsRuntime } from './runtime.ts'

/** Base path for the mesh snapshot route. */
export const MESH_HTTP_BASE = '/api/agentos/mesh'

/** Base path for mesh approval list and decision routes. */
export const MESH_APPROVALS_PATH = '/api/agentos/mesh/approvals'

/** Path for the proactive environment event ingress route. */
export const MESH_EVENTS_PATH = '/api/agentos/mesh/events'

/** Base path for G2-gated desktop priority-mode status, request and apply routes. */
export const MESH_PRIORITY_MODE_PATH = '/api/agentos/mesh/priority-mode'

const MAX_BODY_BYTES = 64 * 1024
const MAX_PAYLOAD_BYTES = 8 * 1024
const MAX_DEDUPE_KEY_LENGTH = 256
const EVENT_TYPE_PATTERN = /^[a-zA-Z][a-zA-Z0-9._:-]{0,127}$/
// `MeshEventSource` in M0 has no `edge` member; remote ingress accepts the valid
// desktop/mobile/manual subset. `build`/`filesystem` remain local watcher sources.
const ALLOWED_EVENT_SOURCES: readonly MeshEventSource[] = ['desktop', 'mobile', 'manual']
const FORBIDDEN_BODY_KEYS = new Set(['command', 'prompt', 'tool'])
type ApprovalDecision = 'approve' | 'deny' | 'cancel'

/** Minimal owner principal shape checked by every route. */
export interface MeshRoutePeer {
  readonly principal?: {
    readonly kind?: string
  }
}

/** Handler signature compatible with the host web server's routes. */
export type MeshRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  peer?: MeshRoutePeer,
) => void | Promise<void>

/** Handlers exposed by {@link createMeshHttpHandlers}. */
export interface MeshHttpHandlers {
  readonly getMesh: MeshRouteHandler
  readonly getApprovals: MeshRouteHandler
  readonly postEvents: MeshRouteHandler
  readonly approvalAction: MeshRouteHandler
  readonly getPriorityMode: MeshRouteHandler
  readonly postPriorityRequest: MeshRouteHandler
  readonly postPriorityApply: MeshRouteHandler
  readonly handle: MeshRouteHandler
}

/** Structural web-server surface used for optional dynamic injection. */
interface MeshWebServer {
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly auth: 'required'
    readonly path: string
    readonly handler: MeshRouteHandler
  }): () => void
}

function isOwner(peer: MeshRoutePeer | undefined): boolean {
  return peer?.principal?.kind === 'owner'
}

/** JSON response (no-store: mesh state is live facts). */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow)
  sendJson(res, 405, { code: 'method-not-allowed', message: `method not allowed; use ${allow}` })
}

function sendForbidden(res: ServerResponse): void {
  sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling (stream drained). */
async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  // http server streams without setEncoding always yield Buffer chunks.
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      // Drain the remainder so the refusal is a readable response, not a socket cut.
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

type ParsedJsonObject =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }

function parseJsonObject(text: string, allowEmpty: boolean): ParsedJsonObject {
  if (text.trim() === '') {
    if (allowEmpty) return { ok: true, value: {} }
    return { ok: false, status: 400, code: 'bad-request', message: 'request body must be a JSON object' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, code: 'bad-request', message: 'request body must be valid JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: 'bad-request', message: 'request body must be a JSON object' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

async function readJsonObjectBody(req: IncomingMessage): Promise<ParsedJsonObject> {
  let text: string | null
  try {
    text = await readBoundedBody(req)
  } catch {
    return { ok: false, status: 400, code: 'bad-request', message: 'request body unreadable' }
  }
  if (text === null) {
    return { ok: false, status: 413, code: 'payload-too-large', message: 'request body is too large' }
  }
  return parseJsonObject(text, true)
}

function containsForbiddenKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(item => containsForbiddenKey(item))
  if (typeof value !== 'object' || value === null) return false
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_BODY_KEYS.has(key.toLowerCase())) return true
    if (containsForbiddenKey(child)) return true
  }
  return false
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const object = value as Record<string, unknown>
  const keys = Object.keys(object).sort((left, right) => left.localeCompare(right))
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`
}

function approvalErrorStatus(code: string, details: Readonly<Record<string, unknown>>): number {
  if (code === 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE') return 503
  if (code === 'AGENTOS_APPROVAL_INVALID') {
    if (details['reason'] === 'REQUEST_NOT_FOUND') return 404
    const status = details['status']
    if (status === 'approved' || status === 'denied' || status === 'cancelled' || status === 'consumed') return 409
    return 400
  }
  if (code === 'AGENTOS_APPROVAL_EXPIRED') return 410
  if (code === 'AGENTOS_APPROVAL_ALREADY_USED' || code === 'AGENTOS_APPROVAL_PARAMS_MISMATCH') return 409
  if (code.startsWith('AGENTOS_POLICY_DENIED')) return 403
  if (code === 'AGENTOS_MESH_STATE_INVALID') return 400
  return 500
}

function sendApprovalError(res: ServerResponse, error: unknown): void {
  if (isAgentOsError(error)) {
    const status = approvalErrorStatus(error.code, error.details)
    sendJson(res, status, { code: error.code, message: error.message })
    return
  }
  sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'mesh approval request failed' })
}

function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? ''
  const index = raw.indexOf('?')
  return index === -1 ? raw : raw.slice(0, index)
}

type ParsedEvent =
  | { readonly ok: true; readonly event: MeshEvent }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }

function parseEventBody(
  body: Record<string, unknown>,
  nodeId: string,
): ParsedEvent {
  if (containsForbiddenKey(body)) {
    return {
      ok: false,
      status: 400,
      code: 'forbidden-event-field',
      message: 'event body must not contain command/prompt/tool fields',
    }
  }
  const source = body['source']
  if (typeof source !== 'string' || !ALLOWED_EVENT_SOURCES.includes(source as MeshEventSource)) {
    return {
      ok: false,
      status: 400,
      code: 'bad-request',
      message: `source must be one of ${ALLOWED_EVENT_SOURCES.join(', ')}`,
    }
  }
  const eventType = body['eventType']
  if (typeof eventType !== 'string' || !EVENT_TYPE_PATTERN.test(eventType)) {
    return { ok: false, status: 400, code: 'bad-request', message: 'eventType must match the event type pattern' }
  }
  const rawDedupe = body['dedupeKey']
  if (rawDedupe !== undefined && (typeof rawDedupe !== 'string' || rawDedupe.trim() === '' || rawDedupe.length > MAX_DEDUPE_KEY_LENGTH)) {
    return {
      ok: false,
      status: 400,
      code: 'bad-request',
      message: `dedupeKey must be a non-empty string of at most ${String(MAX_DEDUPE_KEY_LENGTH)} characters`,
    }
  }
  const rawPayload = body['payload']
  if (rawPayload !== undefined && (typeof rawPayload !== 'object' || rawPayload === null || Array.isArray(rawPayload))) {
    return { ok: false, status: 400, code: 'bad-request', message: 'payload must be a JSON object' }
  }
  let canonicalPayload = '{}'
  if (rawPayload !== undefined) {
    canonicalPayload = stableStringify(rawPayload)
    if (Buffer.byteLength(canonicalPayload, 'utf8') > MAX_PAYLOAD_BYTES) {
      return {
        ok: false,
        status: 400,
        code: 'payload-too-large',
        message: `payload exceeds ${String(MAX_PAYLOAD_BYTES)} bytes serialized`,
      }
    }
  }
  let occurredAt: string
  const rawOccurredAt = body['occurredAt']
  if (rawOccurredAt === undefined) {
    occurredAt = new Date().toISOString()
  } else if (typeof rawOccurredAt === 'string' && !Number.isNaN(Date.parse(rawOccurredAt))) {
    occurredAt = new Date(rawOccurredAt).toISOString()
  } else {
    return { ok: false, status: 400, code: 'bad-request', message: 'occurredAt must be an ISO timestamp' }
  }
  const dedupeKey = typeof rawDedupe === 'string' ? rawDedupe : undefined
  const eventId = dedupeKey !== undefined
    ? `http:${dedupeKey}`
    : `http:${sha256Hex(`${source}${eventType}${canonicalPayload}${occurredAt}`)}`
  const event: MeshEvent = {
    eventId,
    source: source as MeshEventSource,
    type: eventType,
    nodeId,
    occurredAt,
    ...(rawPayload !== undefined ? { payload: rawPayload as Readonly<Record<string, unknown>> } : {}),
  }
  return { ok: true, event }
}

/**
 * Create the mesh HTTP route handlers for an `AgentOsRuntime`.
 * @param runtime - mounted AgentOS runtime owning mesh state and proactive engine.
 * @returns handlers keyed by route plus a convenience dispatcher.
 */
export function createMeshHttpHandlers(runtime: AgentOsRuntime): MeshHttpHandlers {
  const getMesh: MeshRouteHandler = (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    sendJson(res, 200, {
      snapshot: runtime.mesh.snapshot(),
      openStreams: runtime.mesh.log.streamSummaries(),
    })
  }

  const getApprovals: MeshRouteHandler = (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    sendJson(res, 200, {
      pendingCount: runtime.mesh.approvals.pendingCount(),
      approvals: runtime.mesh.approvals.list('pending'),
    })
  }

  const postEvents: MeshRouteHandler = async (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const parsed = await readJsonObjectBody(req)
    if (!parsed.ok) {
      sendJson(res, parsed.status, { code: parsed.code, message: parsed.message })
      return
    }
    const eventResult = parseEventBody(parsed.value, runtime.meshMothership.nodeId)
    if (!eventResult.ok) {
      sendJson(res, eventResult.status, { code: eventResult.code, message: eventResult.message })
      return
    }
    try {
      const decision = runtime.mesh.proactive.ingest(eventResult.event)
      runtime.audit.append('mesh.http.event_received', {
        source: eventResult.event.source,
        eventType: eventResult.event.type,
        status: decision.status,
        intentCount: decision.intents.length,
      }, 'host')
      sendJson(res, 200, { decision })
    } catch (error) {
      if (isAgentOsError(error)) {
        sendJson(res, error.code === 'AGENTOS_MESH_STATE_INVALID' ? 400 : 500, {
          code: error.code,
          message: error.message,
        })
        return
      }
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'mesh event ingress failed' })
    }
  }

  const approvalAction: MeshRouteHandler = async (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const pathname = pathnameOf(req)
    const prefix = `${MESH_APPROVALS_PATH}/`
    if (!pathname.startsWith(prefix)) {
      sendJson(res, 404, { code: 'not-found', message: 'approval route not found' })
      return
    }
    const rest = pathname.slice(prefix.length)
    const segments = rest.split('/')
    const encodedRequestId = segments[0]
    const action = segments[1]
    if (segments.length !== 2 || encodedRequestId === undefined || action === undefined || encodedRequestId === '' || action === '') {
      sendJson(res, 404, { code: 'not-found', message: 'approval route not found' })
      return
    }
    if (action !== 'approve' && action !== 'deny' && action !== 'cancel') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    let requestId: string
    try {
      requestId = decodeURIComponent(encodedRequestId)
    } catch {
      sendJson(res, 400, { code: 'bad-request', message: 'requestId is not valid URL encoding' })
      return
    }
    if (requestId.trim() === '') {
      sendJson(res, 400, { code: 'bad-request', message: 'requestId must not be empty' })
      return
    }
    const body = await readJsonObjectBody(req)
    if (!body.ok) {
      sendJson(res, body.status, { code: body.code, message: body.message })
      return
    }
    try {
      const decision: ApprovalDecision = action
      const decidedBy = peer?.principal?.kind === 'owner' ? 'owner' : 'owner-principal'
      let updated
      if (decision === 'approve') updated = runtime.mesh.approvals.approve(requestId, decidedBy)
      else if (decision === 'deny') updated = runtime.mesh.approvals.deny(requestId, decidedBy)
      else updated = runtime.mesh.approvals.cancel(requestId, decidedBy)
      sendJson(res, 200, updated)
    } catch (error) {
      sendApprovalError(res, error)
    }
  }

  const getPriorityMode: MeshRouteHandler = async (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    try {
      sendJson(res, 200, await runtime.meshPriorityMode.snapshot())
    } catch (error) {
      sendApprovalError(res, error)
    }
  }

  const postPriorityRequest: MeshRouteHandler = async (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const parsed = await readJsonObjectBody(req)
    if (!parsed.ok) {
      sendJson(res, parsed.status, { code: parsed.code, message: parsed.message })
      return
    }
    const mode = parsed.value['mode']
    if (!isMeshPriorityMode(mode)) {
      sendJson(res, 400, {
        code: 'bad-request',
        message: 'mode must be one of standard, performance, hibernate',
      })
      return
    }
    try {
      sendJson(res, 200, await runtime.meshPriorityMode.request(mode))
    } catch (error) {
      sendApprovalError(res, error)
    }
  }

  const postPriorityApply: MeshRouteHandler = async (req, res, peer) => {
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const parsed = await readJsonObjectBody(req)
    if (!parsed.ok) {
      sendJson(res, parsed.status, { code: parsed.code, message: parsed.message })
      return
    }
    const requestId = parsed.value['requestId']
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      sendJson(res, 400, { code: 'bad-request', message: 'requestId must be a non-empty string' })
      return
    }
    try {
      sendJson(res, 200, await runtime.meshPriorityMode.applyApproved(requestId))
    } catch (error) {
      sendApprovalError(res, error)
    }
  }

  const handle: MeshRouteHandler = async (req, res, peer) => {
    const pathname = pathnameOf(req)
    if (pathname === MESH_HTTP_BASE) {
      await getMesh(req, res, peer)
      return
    }
    if (pathname === MESH_APPROVALS_PATH) {
      await getApprovals(req, res, peer)
      return
    }
    if (pathname === MESH_EVENTS_PATH) {
      await postEvents(req, res, peer)
      return
    }
    if (pathname.startsWith(`${MESH_APPROVALS_PATH}/`)) {
      await approvalAction(req, res, peer)
      return
    }
    if (pathname === MESH_PRIORITY_MODE_PATH) {
      await getPriorityMode(req, res, peer)
      return
    }
    if (pathname === `${MESH_PRIORITY_MODE_PATH}/request`) {
      await postPriorityRequest(req, res, peer)
      return
    }
    if (pathname === `${MESH_PRIORITY_MODE_PATH}/apply`) {
      await postPriorityApply(req, res, peer)
      return
    }
    if (!isOwner(peer)) {
      sendForbidden(res)
      return
    }
    sendJson(res, 404, { code: 'not-found', message: 'mesh route not found' })
  }

  return {
    getMesh,
    getApprovals,
    postEvents,
    approvalAction,
    getPriorityMode,
    postPriorityRequest,
    postPriorityApply,
    handle,
  }
}

/**
 * Register owner-only mesh routes when the host web server is available.
 * @param ctx - AgentOS plugin context.
 * @param runtime - mounted AgentOS runtime.
 */
export function registerMeshRoutes(ctx: Context, runtime: AgentOsRuntime): void {
  const handlers = createMeshHttpHandlers(runtime)
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer') as MeshWebServer | undefined
    if (webServer === undefined) return
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: MESH_HTTP_BASE,
      handler: handlers.getMesh,
    }), `agentos: GET ${MESH_HTTP_BASE}`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: MESH_APPROVALS_PATH,
      handler: handlers.getApprovals,
    }), `agentos: GET ${MESH_APPROVALS_PATH}`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: MESH_EVENTS_PATH,
      handler: handlers.postEvents,
    }), `agentos: POST ${MESH_EVENTS_PATH}`)
    webCtx.effect(() => webServer.register({
      kind: 'prefix',
      auth: 'required',
      path: MESH_APPROVALS_PATH,
      handler: handlers.approvalAction,
    }), `agentos: POST ${MESH_APPROVALS_PATH}/:requestId/approve|deny|cancel`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: MESH_PRIORITY_MODE_PATH,
      handler: handlers.getPriorityMode,
    }), `agentos: GET ${MESH_PRIORITY_MODE_PATH}`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: `${MESH_PRIORITY_MODE_PATH}/request`,
      handler: handlers.postPriorityRequest,
    }), `agentos: POST ${MESH_PRIORITY_MODE_PATH}/request`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: `${MESH_PRIORITY_MODE_PATH}/apply`,
      handler: handlers.postPriorityApply,
    }), `agentos: POST ${MESH_PRIORITY_MODE_PATH}/apply`)
  })
}
