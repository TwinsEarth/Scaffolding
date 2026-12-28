/**
 * Owner-only HTTP routes for the AgentOS Token policy first-run setup.
 *
 * `GET /api/agentos/token-policy` returns the persisted policy plus the
 * recommended defaults. `POST /api/agentos/token-policy/confirm` validates an
 * optional user patch and writes the confirmed record through
 * `AgentOsRuntime.confirmTokenPolicy`, which also appends the audit entry.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentOsError } from '@deepseek-ai/dsh-agentos-core'
import {
  DEFAULT_TOKEN_POLICY_CONFIG,
  type TokenPolicyConfig,
  type TokenPolicyRecord,
  type TokenPolicyState,
  type TokenPolicyStore,
} from '@deepseek-ai/dsh-agentos-token'

/** GET route path serving the current Token policy. */
export const TOKEN_POLICY_PATH = '/api/agentos/token-policy'

/** POST route path confirming the Token policy (optionally with a patch). */
export const TOKEN_POLICY_CONFIRM_PATH = '/api/agentos/token-policy/confirm'

/** Request bodies are small JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024

/** Narrow runtime surface needed by the HTTP routes (satisfied by `AgentOsRuntime`). */
export interface TokenPolicyHttpService {
  readonly tokenPolicyStore: Pick<TokenPolicyStore, 'isConfirmed' | 'snapshot'>
  confirmTokenPolicy(patch?: Partial<TokenPolicyConfig>): TokenPolicyRecord
}

/** Wire payload returned by both Token policy routes. */
export interface TokenPolicyHttpPayload {
  readonly state: TokenPolicyState
  readonly confirmed: boolean
  readonly config: TokenPolicyConfig
  readonly confirmedAt: string | null
  readonly configHash: string | null
  readonly pendingDraft: TokenPolicyConfig | null
  readonly defaults: TokenPolicyConfig
}

/** Minimal owner principal shape checked by every route. */
export interface TokenPolicyRoutePeer {
  readonly principal?: {
    readonly kind?: string
  }
}

/** Handler signature compatible with the host web server's exact routes. */
export type TokenPolicyRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  peer?: TokenPolicyRoutePeer,
) => void | Promise<void>

/** Structural web-server surface used for optional dynamic injection. */
interface TokenPolicyWebServer {
  register(route: {
    readonly kind: 'exact'
    readonly auth: 'required'
    readonly path: string
    readonly handler: TokenPolicyRouteHandler
  }): () => void
}

const PATCH_KEYS = [
  'mode',
  'dailyLimit',
  'taskLimit',
  'outputReserve',
  'warnThresholds',
  'compactThreshold',
  'allowModelUpgrade',
  'defaultProvider',
  'defaultModel',
  'escalationMinBenefit',
] as const

/** JSON response (no-store: policy state is live facts). */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 405 with the route's one supported method. */
function sendMethodNotAllowed(res: ServerResponse, allow: 'GET' | 'POST'): void {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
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

/** Extract only recognized Token policy fields from an untrusted object. */
function extractPatch(raw: unknown): Partial<TokenPolicyConfig> | null {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = raw as Record<string, unknown>
  const patch: Record<string, unknown> = {}
  for (const key of PATCH_KEYS) {
    if (key in input && input[key] !== undefined) patch[key] = input[key]
  }
  return patch
}

type ParsedConfirmBody =
  | { readonly ok: true; readonly patch: Partial<TokenPolicyConfig> }
  | { readonly ok: false; readonly message: string }

/** Parse the confirm body into a Token policy patch, accepting `{ patch }` or a bare patch object. */
function parseConfirmBody(text: string): ParsedConfirmBody {
  if (text.trim() === '') return { ok: true, patch: {} }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { ok: false, message: 'request body must be valid JSON' }
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, message: 'request body must be a JSON object' }
  }
  const wrapper = body as Record<string, unknown>
  const rawPatch = 'patch' in wrapper ? wrapper.patch : wrapper
  const patch = extractPatch(rawPatch)
  if (patch === null) return { ok: false, message: 'patch must be a JSON object' }
  return { ok: true, patch }
}

/** Build the wire payload from the current store state. */
function toPayload(service: TokenPolicyHttpService): TokenPolicyHttpPayload {
  const record = service.tokenPolicyStore.snapshot
  return {
    state: record.state,
    confirmed: service.tokenPolicyStore.isConfirmed(),
    config: record.config,
    confirmedAt: record.confirmedAt ?? null,
    configHash: record.configHash ?? null,
    pendingDraft: record.pendingDraft ?? null,
    defaults: DEFAULT_TOKEN_POLICY_CONFIG,
  }
}

/**
 * Create the GET and POST handlers for the Token policy routes.
 * @param service - Token policy store and confirmation action (normally `AgentOsRuntime`).
 * @returns route handlers keyed by HTTP verb.
 */
export function createTokenPolicyRouteHandlers(service: TokenPolicyHttpService): {
  readonly get: TokenPolicyRouteHandler
  readonly confirm: TokenPolicyRouteHandler
} {
  const get: TokenPolicyRouteHandler = (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    sendJson(res, 200, toPayload(service))
  }

  const confirm: TokenPolicyRouteHandler = async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
    if (essence !== 'application/json') {
      sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
      return
    }
    let text: string | null
    try {
      text = await readBoundedBody(req)
    } catch {
      sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
      return
    }
    if (text === null) {
      sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
      return
    }
    const parsed = parseConfirmBody(text)
    if (!parsed.ok) {
      sendJson(res, 400, { code: 'bad-request', message: parsed.message })
      return
    }
    try {
      service.confirmTokenPolicy(parsed.patch)
    } catch (error) {
      if (isAgentOsError(error)) {
        sendJson(res, 400, { code: error.code, message: error.message })
        return
      }
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Token policy confirmation failed' })
      return
    }
    sendJson(res, 200, toPayload(service))
  }

  return { get, confirm }
}

/**
 * Register the optional owner-only Token policy routes once the host web server is available.
 * @param ctx - AgentOS plugin context.
 * @param service - Token policy store and confirmation action from the mounted runtime.
 */
export function registerTokenPolicyRoutes(ctx: Context, service: TokenPolicyHttpService): void {
  const handlers = createTokenPolicyRouteHandlers(service)
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer') as TokenPolicyWebServer | undefined
    if (webServer === undefined) return
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: TOKEN_POLICY_PATH,
      handler: handlers.get,
    }), `agentos: GET ${TOKEN_POLICY_PATH}`)
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      auth: 'required',
      path: TOKEN_POLICY_CONFIRM_PATH,
      handler: handlers.confirm,
    }), `agentos: POST ${TOKEN_POLICY_CONFIRM_PATH}`)
  })
}
