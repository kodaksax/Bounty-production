// PostHog Support (Conversations) client for edge functions: remote config,
// identity hashing and the widget endpoints. Deno-only (reads env, calls
// fetch); the pure parts live in posthog-support-logic.ts.
//
// Endpoints are the ones posthog-js 1.456 calls from its conversations bundle
// (dist/conversations.js), authenticated with the project's conversations
// token in X-Conversations-Token:
//   GET  /api/conversations/v1/widget/tickets?limit&offset[&status]
//   GET  /api/conversations/v1/widget/messages/<ticket>?limit[&after]
//   POST /api/conversations/v1/widget/message
//   POST /api/conversations/v1/widget/messages/<ticket>/read
// Each takes either identity_distinct_id + identity_hash (a signed-in person)
// or widget_session_id (a guest device).
//
// Env:
//   POSTHOG_SUPPORT_IDENTITY_SECRET  required. Support > Settings > Identity
//                                    verification secret. Never leaves the server.
//   POSTHOG_PROJECT_API_KEY          already set (server capture). Used to read
//                                    the project's remote config for the token.
//   POSTHOG_HOST                     optional, default https://us.i.posthog.com
//   POSTHOG_CONVERSATIONS_TOKEN      optional override of the remote-config token.

import {
  classifyUpstreamStatus,
  hmacSha256Hex,
  sanitizeMessages,
  sanitizeTickets,
  type SupportMessage,
  type SupportTicketSummary,
} from './posthog-support-logic.ts'

declare const Deno: any

const REQUEST_TIMEOUT_MS = 8000
const CONFIG_TTL_MS = 5 * 60 * 1000

export type SupportAuth =
  | { kind: 'identity'; distinctId: string; hash: string }
  | { kind: 'guest'; sessionId: string; distinctId: string }

export interface ConversationsConfig {
  enabled: boolean
  token: string | null
}

export class SupportUpstreamError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

function apiHost(): string {
  return (Deno.env.get('POSTHOG_HOST') ?? 'https://us.i.posthog.com').replace(/\/+$/, '')
}

let cachedConfig: { at: number; value: ConversationsConfig } | null = null

/**
 * Whether Support is enabled for the project and its conversations token,
 * from the same public remote config posthog-js loads
 * (us-assets.i.posthog.com/array/<project key>/config). Cached for five
 * minutes per isolate; a failed read is not cached.
 */
export async function getConversationsConfig(): Promise<ConversationsConfig> {
  const override = Deno.env.get('POSTHOG_CONVERSATIONS_TOKEN')
  if (override) return { enabled: true, token: override }
  if (cachedConfig && Date.now() - cachedConfig.at < CONFIG_TTL_MS) return cachedConfig.value

  const projectKey = Deno.env.get('POSTHOG_PROJECT_API_KEY')
  if (!projectKey) return { enabled: false, token: null }
  const assets = apiHost().replace('.i.posthog.com', '-assets.i.posthog.com')
  try {
    const resp = await fetch(`${assets}/array/${encodeURIComponent(projectKey)}/config`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!resp.ok) return { enabled: false, token: null }
    const json = (await resp.json()) as Record<string, unknown>
    const conv = json.conversations
    let value: ConversationsConfig = { enabled: false, token: null }
    if (conv && typeof conv === 'object') {
      const c = conv as Record<string, unknown>
      value = { enabled: c.enabled === true, token: typeof c.token === 'string' && c.token ? c.token : null }
    }
    cachedConfig = { at: Date.now(), value }
    return value
  } catch {
    return { enabled: false, token: null }
  }
}

/** The signed identity for a Supabase user, or null when the secret is not configured. */
export async function identityFor(userId: string): Promise<SupportAuth | null> {
  const secret = Deno.env.get('POSTHOG_SUPPORT_IDENTITY_SECRET')
  if (!secret) return null
  return { kind: 'identity', distinctId: userId, hash: await hmacSha256Hex(secret, userId) }
}

export function isIdentityConfigured(): boolean {
  return Boolean(Deno.env.get('POSTHOG_SUPPORT_IDENTITY_SECRET'))
}

function authParams(auth: SupportAuth): Record<string, string> {
  return auth.kind === 'identity'
    ? { identity_distinct_id: auth.distinctId, identity_hash: auth.hash }
    : { widget_session_id: auth.sessionId }
}

async function call<T>(token: string, path: string, init: { method: 'GET' | 'POST'; query?: Record<string, string>; body?: unknown }): Promise<T> {
  const qs = init.query ? `?${new URLSearchParams(init.query).toString()}` : ''
  let resp: Response
  try {
    resp = await fetch(`${apiHost()}${path}${qs}`, {
      method: init.method,
      headers: {
        'X-Conversations-Token': token,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e) {
    console.error('[posthog-support] network error', { path: path.split('?')[0], message: (e as Error)?.message })
    throw new SupportUpstreamError(504, 'upstream_timeout', 'Support chat is having trouble right now. Please try again shortly.')
  }
  if (!resp.ok) {
    // Log the status and the first bytes for us; the customer gets a fixed sentence.
    const text = await resp.text().catch(() => '')
    console.error('[posthog-support] upstream refused', { path: path.replace(/[0-9a-f-]{36}/gi, ':id'), status: resp.status, body: text.slice(0, 200) })
    const c = classifyUpstreamStatus(resp.status)
    throw new SupportUpstreamError(c.status, c.code, c.error)
  }
  return (await resp.json().catch(() => ({}))) as T
}

export async function listTickets(token: string, auth: SupportAuth, opts: { limit?: number; offset?: number; status?: string } = {}): Promise<{ count: number; tickets: SupportTicketSummary[] }> {
  const query: Record<string, string> = {
    limit: String(Math.min(Math.max(opts.limit ?? 20, 1), 50)),
    offset: String(Math.max(opts.offset ?? 0, 0)),
    ...authParams(auth),
    _: String(Date.now()),
  }
  if (opts.status) query.status = opts.status
  const json = await call<Record<string, unknown>>(token, '/api/conversations/v1/widget/tickets', { method: 'GET', query })
  return { count: typeof json.count === 'number' ? json.count : 0, tickets: sanitizeTickets(json) }
}

export async function getMessages(token: string, auth: SupportAuth, ticketId: string, after: string | null): Promise<{ status: string | null; messages: SupportMessage[]; hasMore: boolean; unreadCount: number }> {
  const query: Record<string, string> = { limit: '50', ...authParams(auth), _: String(Date.now()) }
  if (after) query.after = after
  const json = await call<Record<string, unknown>>(token, `/api/conversations/v1/widget/messages/${ticketId}`, { method: 'GET', query })
  return {
    status: typeof json.ticket_status === 'string' ? json.ticket_status : null,
    messages: sanitizeMessages(json.messages),
    hasMore: json.has_more === true,
    unreadCount: typeof json.unread_count === 'number' ? json.unread_count : 0,
  }
}

export interface SendInput {
  message: string
  ticketId: string | null
  traits: { name: string | null; email: string | null }
  sessionId?: string | null
  currentUrl?: string | null
}

export async function sendMessage(token: string, auth: SupportAuth, input: SendInput): Promise<{ ticketId: string; messageId: string | null; status: string | null; createdAt: string | null }> {
  const body: Record<string, unknown> = {
    message: input.message,
    traits: input.traits,
    ticket_id: input.ticketId,
    ...authParams(auth),
    distinct_id: auth.distinctId,
  }
  if (input.sessionId) body.session_id = input.sessionId
  if (input.currentUrl) body.session_context = { current_url: input.currentUrl }
  const json = await call<Record<string, unknown>>(token, '/api/conversations/v1/widget/message', { method: 'POST', body })
  const ticketId = typeof json.ticket_id === 'string' ? json.ticket_id : input.ticketId
  if (!ticketId) throw new SupportUpstreamError(502, 'upstream_error', 'Support chat is having trouble right now. Please try again shortly.')
  return {
    ticketId,
    messageId: typeof json.message_id === 'string' ? json.message_id : null,
    status: typeof json.ticket_status === 'string' ? json.ticket_status : null,
    createdAt: typeof json.created_at === 'string' ? json.created_at : null,
  }
}

export async function markRead(token: string, auth: SupportAuth, ticketId: string): Promise<{ unreadCount: number }> {
  const json = await call<Record<string, unknown>>(token, `/api/conversations/v1/widget/messages/${ticketId}/read`, { method: 'POST', body: authParams(auth) })
  return { unreadCount: typeof json.unread_count === 'number' ? json.unread_count : 0 }
}

// Guest restore (POST widget/restore/request, then widget/restore with the
// emailed token) is deliberately not wired: the emailed link opens request_url
// in a browser, and no app link path for it exists in the shipped binaries
// (Android intent filters are native). Signed-in people never need it: their
// identity carries their tickets to every device.
