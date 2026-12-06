// Pure logic for PostHog Support (the Conversations product). No imports and no
// Deno globals, so jest tests it directly:
// __tests__/unit/posthog-support-logic.test.ts.
//
// Used by support-conversations (the app's support chat), support-reply-webhook
// (a team reply becomes a push, an in-app row and an email) and poster-web (the
// website's "Get help" form also opens a ticket).
//
// WHY THE APP DOES NOT TALK TO POSTHOG DIRECTLY
// posthog-react-native (4.90.1, the newest on 2026-12-02) has no conversations
// API; only posthog-js does, and it renders a DOM widget. So the app talks to
// support-conversations, which calls the same widget endpoints posthog-js uses
// (/api/conversations/v1/widget/*) from the server. That also keeps the
// identity hash on the server: the device never holds a value that would let
// it read someone's tickets.
//
// WHAT PROTECTS A CONVERSATION
// Probed 2026-12-02 against us.i.posthog.com: the widget API answers a request
// from any Origin, so the "Allowed domains" setting only limits where the
// widget renders. What keeps one person's tickets from another is:
//   - signed-in: identity_distinct_id + identity_hash, the hash being
//     HMAC-SHA256(identity secret, distinct_id) in hex. A wrong hash is 403.
//   - guest: the widget_session_id, a random id only that device knows.

// ── identity ──────────────────────────────────────────────────────────────

/** HMAC-SHA256 of `message` keyed with `secret`, as lowercase hex (Web Crypto). */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)))
  let out = ''
  for (let i = 0; i < sig.length; i++) out += sig[i].toString(16).padStart(2, '0')
  return out
}

/** SHA-256 of `value` as lowercase hex. Used to store a guest session id without storing the id itself. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  let out = ''
  for (let i = 0; i < digest.length; i++) out += digest[i].toString(16).padStart(2, '0')
  return out
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  // Compare over the longer length so a length mismatch costs the same time.
  const len = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0)
  return diff === 0
}

// ── input ─────────────────────────────────────────────────────────────────

/** PostHog caps nothing we know of; this keeps a message readable in the inbox and in a push. */
export const MAX_MESSAGE_LENGTH = 5000
export const MAX_EMAIL_LENGTH = 254
export const MAX_NAME_LENGTH = 100

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const email = v.trim().toLowerCase()
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) return null
  return email
}

/** Where the person opened support from. Free-form values are collapsed to 'other' so the field stays groupable. */
export const ENTRY_POINTS = [
  'help_center',
  'job_poster',
  'job_hunter',
  'hunter_work',
  'hunter_payout',
  'dispute',
  'cancel',
  'wallet',
  'verification',
  'account_status',
  'sign_in',
  'notification',
  'web_help',
  'other',
] as const
export type EntryPoint = (typeof ENTRY_POINTS)[number]

export function normalizeEntryPoint(v: unknown): EntryPoint {
  return typeof v === 'string' && (ENTRY_POINTS as readonly string[]).includes(v) ? (v as EntryPoint) : 'other'
}

export function normalizeMessage(v: unknown): { message: string | null; error: string | null } {
  if (typeof v !== 'string') return { message: null, error: 'Please write a message.' }
  // Strip control characters other than tab/newline; keep everything else as typed.
  // eslint-disable-next-line no-control-regex
  const message = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
  if (!message) return { message: null, error: 'Please write a message.' }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return { message: null, error: `Please keep your message under ${MAX_MESSAGE_LENGTH} characters.` }
  }
  return { message, error: null }
}

/** A short string from the client (platform, version, environment): letters, digits, dot, dash, underscore. */
export function shortToken(v: unknown, max = 32): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().slice(0, max)
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : null
}

/** A PostHog ticket id as returned by the widget API: a UUID. Anything else is refused before it reaches a URL path. */
export function normalizeTicketId(v: unknown): string | null {
  return isUuid(v) ? v.toLowerCase() : null
}

/** An ISO timestamp for the `after` cursor of getMessages. */
export function normalizeAfter(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

// ── context the support team sees ─────────────────────────────────────────

export type SupportRole = 'poster' | 'hunter' | 'poster_and_hunter' | 'unknown'

export interface BountyContext {
  id: string
  title: string | null
  status: string | null
  /** The person's part in this job. */
  relation: 'poster' | 'hunter' | 'applicant'
  disputeOpen: boolean
}

export interface TicketContext {
  entryPoint: EntryPoint
  role: SupportRole
  platform: string | null
  appVersion: string | null
  environment: string | null
  bounty: BountyContext | null
}

const STATUS_WORDS: Record<string, string> = {
  open: 'open, taking offers',
  in_progress: 'in progress',
  completed: 'completed',
  cancelled: 'cancelled',
  cancellation_requested: 'cancellation requested',
  archived: 'archived',
  deleted: 'deleted',
}

/** "in progress" for in_progress, and the raw value for anything unknown. */
export function describeBountyStatus(status: string | null, disputeOpen: boolean): string {
  const base = status ? STATUS_WORDS[status] ?? status : 'unknown'
  return disputeOpen ? `${base}, dispute open` : base
}

/**
 * The one line appended to the first message of a new ticket, so whoever picks
 * it up in PostHog sees which job it is about without opening anything else.
 * It is shown to the customer too (it is their own job), so it holds no
 * internal ids beyond the job id and nothing the customer did not already see.
 */
export function buildContextFooter(ctx: TicketContext): string {
  const parts: string[] = []
  if (ctx.bounty) {
    const title = (ctx.bounty.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    parts.push(
      `Job: ${title ? `"${title}"` : '(untitled)'} · ${describeBountyStatus(ctx.bounty.status, ctx.bounty.disputeOpen)} · ` +
        `${ctx.bounty.relation} · id ${ctx.bounty.id}`
    )
  }
  // Staging and production share one PostHog project, so a test ticket says so.
  const env = ctx.environment && ctx.environment !== 'production' ? `(${ctx.environment})` : null
  const device = [ctx.platform, ctx.appVersion ? `v${ctx.appVersion}` : null, env].filter(Boolean).join(' ')
  if (device) parts.push(`Sent from ${device}`)
  return parts.length ? `\n\n---\n${parts.join('\n')}` : ''
}

/** How the person uses Bounty, from profiles.primary_role and whether they have posted or been hired. */
export function deriveRole(primaryRole: unknown, hasPosted: boolean, hasBeenHired: boolean): SupportRole {
  if (hasPosted && hasBeenHired) return 'poster_and_hunter'
  if (hasPosted) return 'poster'
  if (hasBeenHired) return 'hunter'
  if (primaryRole === 'poster' || primaryRole === 'hunter') return primaryRole
  return 'unknown'
}

// ── widget API responses ──────────────────────────────────────────────────

export type TicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'resolved'

export interface SupportMessage {
  id: string
  content: string
  author_type: 'customer' | 'support' | 'AI' | string
  author_name: string | null
  created_at: string
}

export interface SupportTicketSummary {
  id: string
  status: TicketStatus | string
  last_message: string | null
  last_message_at: string | null
  message_count: number
  unread_count: number
  created_at: string
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * Keeps only the fields the app shows. Private notes (is_private) never reach
 * the customer's device even if the API returned one.
 */
export function sanitizeMessages(raw: unknown): SupportMessage[] {
  if (!Array.isArray(raw)) return []
  const out: SupportMessage[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const r = m as Record<string, unknown>
    if (r.is_private === true) continue
    const id = str(r.id)
    const created = str(r.created_at)
    if (!id || !created) continue
    out.push({
      id,
      content: str(r.content) ?? '',
      author_type: str(r.author_type) ?? 'support',
      author_name: str(r.author_name),
      created_at: created,
    })
  }
  return out
}

export function sanitizeTickets(raw: unknown): SupportTicketSummary[] {
  const list = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).results : null
  if (!Array.isArray(list)) return []
  const out: SupportTicketSummary[] = []
  for (const t of list) {
    if (!t || typeof t !== 'object') continue
    const r = t as Record<string, unknown>
    const id = str(r.id)
    if (!id) continue
    out.push({
      id,
      status: str(r.status) ?? 'open',
      last_message: str(r.last_message),
      last_message_at: str(r.last_message_at),
      message_count: num(r.message_count),
      unread_count: num(r.unread_count),
      created_at: str(r.created_at) ?? '',
    })
  }
  return out
}

/**
 * What to tell the app when PostHog refused a call. Never forwards PostHog's
 * own body: it can name internal fields and is not written for customers.
 */
export function classifyUpstreamStatus(status: number): { status: number; code: string; error: string } {
  if (status === 429) {
    return { status: 429, code: 'rate_limited', error: 'You’ve sent a lot of messages in a short time. Please wait a minute and try again.' }
  }
  if (status === 404) {
    return { status: 404, code: 'not_found', error: 'We couldn’t find that conversation.' }
  }
  if (status === 401 || status === 403) {
    // A bad identity hash and a revoked conversations token both land here:
    // a configuration fault on our side, not something the customer can fix.
    return { status: 503, code: 'support_unavailable', error: 'Support chat is unavailable right now.' }
  }
  if (status === 400) {
    return { status: 400, code: 'invalid_input', error: 'That message couldn’t be sent. Please check it and try again.' }
  }
  return { status: 502, code: 'upstream_error', error: 'Support chat is having trouble right now. Please try again shortly.' }
}

// ── team reply webhook ────────────────────────────────────────────────────

export interface ReplyWebhookInput {
  ticketId: string
  messageId: string
  preview: string
  authorType: string | null
}

/**
 * The body a PostHog Workflow posts on `$conversation_message_sent` (a team
 * reply). The workflow's HTTP step is configured by hand (see
 * docs/support/POSTHOG_SUPPORT.md), so field names are read leniently: the
 * documented event property names, with or without an `event.properties` wrapper.
 */
export function parseReplyWebhook(body: unknown): ReplyWebhookInput | null {
  if (!body || typeof body !== 'object') return null
  const root = body as Record<string, unknown>
  const event = (root.event && typeof root.event === 'object' ? root.event : null) as Record<string, unknown> | null
  const props = (event?.properties && typeof event.properties === 'object' ? event.properties : root) as Record<string, unknown>
  const ticketId = normalizeTicketId(props.ticket_id)
  // Used in a PostgREST filter by the webhook, so only id characters pass.
  const messageId = typeof props.message_id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(props.message_id) ? props.message_id : null
  if (!ticketId || !messageId) return null
  const content = typeof props.message_content === 'string' ? props.message_content : ''
  return {
    ticketId,
    messageId,
    preview: previewText(content),
    authorType: typeof props.author_type === 'string' ? props.author_type : null,
  }
}

/** One line for a push: whitespace collapsed, Markdown emphasis stripped, cut at a word near 140 chars. */
export function previewText(content: string, max = 140): string {
  const flat = content
    .replace(/[*_`#>]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** A team reply by a person or by PostHog's AI. A customer message never notifies the customer. */
export function isTeamReply(authorType: string | null): boolean {
  return authorType === null || authorType === 'team' || authorType === 'support' || authorType === 'AI' || authorType === 'ai'
}

export function escapeHtml(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}
