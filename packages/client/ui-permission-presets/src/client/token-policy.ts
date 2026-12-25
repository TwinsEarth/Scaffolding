/**
 * Browser client for the host Token policy routes (`/api/agentos/token-policy`
 * and `/api/agentos/token-policy/confirm`). Request targets are
 * document-relative so the same bundle works under the desktop `dsh-app://app`
 * origin and the ordinary host web origin.
 */

/** Browser-relative GET route for the current Token policy. */
export const TOKEN_POLICY_ROUTE = 'api/agentos/token-policy'

/** Browser-relative POST route confirming the Token policy. */
export const TOKEN_POLICY_CONFIRM_ROUTE = 'api/agentos/token-policy/confirm'

/** Token intelligence operating mode accepted by the host. */
export type TokenPolicyMode = 'economy' | 'balanced' | 'performance'

/** User-editable Token policy fields rendered by the first-run dialog. */
export interface TokenPolicyConfigView {
  readonly mode: TokenPolicyMode
  readonly dailyLimit: number
  readonly taskLimit: number
  readonly outputReserve: number
  readonly allowModelUpgrade: boolean
  readonly defaultProvider: string
  readonly defaultModel: string
}

/** Patch sent to the host confirmation route. */
export type TokenPolicyPatch = Partial<TokenPolicyConfigView>

/** Host Token policy snapshot returned by both routes. */
export interface TokenPolicySnapshot {
  readonly state: 'unconfigured' | 'confirmed'
  readonly confirmed: boolean
  readonly config: TokenPolicyConfigView
  readonly confirmedAt: string | null
  readonly configHash: string | null
  readonly defaults: TokenPolicyConfigView
}

/** Error carrying an optional machine code from the host response. */
export interface TokenPolicyClientError extends Error {
  code?: string
}

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseConfig(value: unknown): TokenPolicyConfigView {
  if (!isRecord(value)) throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response: config')
  const mode = value.mode
  if (mode !== 'economy' && mode !== 'balanced' && mode !== 'performance') {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response: mode')
  }
  const { dailyLimit, taskLimit, outputReserve, allowModelUpgrade, defaultProvider, defaultModel } = value
  if (typeof dailyLimit !== 'number' || typeof taskLimit !== 'number' || typeof outputReserve !== 'number'
    || typeof allowModelUpgrade !== 'boolean' || typeof defaultProvider !== 'string' || typeof defaultModel !== 'string') {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response: fields')
  }
  return { mode, dailyLimit, taskLimit, outputReserve, allowModelUpgrade, defaultProvider, defaultModel }
}

function parseSnapshot(value: unknown): TokenPolicySnapshot {
  if (!isRecord(value)) throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response')
  const state = value.state
  if (state !== 'unconfigured' && state !== 'confirmed') throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response: state')
  return {
    state,
    confirmed: value.confirmed === true,
    config: parseConfig(value.config),
    confirmedAt: typeof value.confirmedAt === 'string' ? value.confirmedAt : null,
    configHash: typeof value.configHash === 'string' ? value.configHash : null,
    defaults: parseConfig(value.defaults),
  }
}

function clientError(code: unknown, message: unknown, fallback: string): TokenPolicyClientError {
  const error = /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error(typeof message === 'string' && message !== '' ? message : fallback) as TokenPolicyClientError
  if (typeof code === 'string' && code !== '') error.code = code
  return error
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const payload: unknown = await response.json()
    return payload
  } catch {
    throw /* plain-error: renderer client rejects malformed HTTP payloads with a display message; no HarnessError ships in the browser bundle. */ new Error('invalid Token policy response: JSON')
  }
}

async function failure(response: Response): Promise<TokenPolicyClientError> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = undefined
  }
  const record = isRecord(payload) ? payload : {}
  return clientError(record.code, record.message, `Token policy request failed with HTTP ${String(response.status)}`)
}

/**
 * Read the current Token policy and recommended defaults from the host.
 * @param fetcher - HTTP carrier (defaults to global `fetch`).
 * @returns parsed policy snapshot.
 */
export async function loadTokenPolicy(fetcher: Fetch = (input, init) => fetch(input, init)): Promise<TokenPolicySnapshot> {
  const response = await fetcher(TOKEN_POLICY_ROUTE, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw await failure(response)
  return parseSnapshot(await readJson(response))
}

/**
 * Confirm the Token policy on the host, optionally applying the user's edits.
 * @param patch - validated user edits from the first-run dialog.
 * @param fetcher - HTTP carrier (defaults to global `fetch`).
 * @returns confirmed policy snapshot.
 */
export async function confirmTokenPolicy(
  patch: TokenPolicyPatch,
  fetcher: Fetch = (input, init) => fetch(input, init),
): Promise<TokenPolicySnapshot> {
  const response = await fetcher(TOKEN_POLICY_CONFIRM_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ patch }),
  })
  if (!response.ok) throw await failure(response)
  return parseSnapshot(await readJson(response))
}
