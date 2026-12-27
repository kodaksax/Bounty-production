// Supabase Edge Function: process-notification
// POST { id: '<outbox-uuid>' }
//
// Notification redesign (2026-07-25): channel decisions now come from
// notification_channel_preferences (category x channel) instead of the
// drifted notification_preferences table; quiet hours are checked before the
// push (and email) sends; email fan-out is dispatched via the dedicated
// send-notification-email function. See lib/config/notification-taxonomy.ts
// for the client-side mirror of TYPE_CATEGORY/URGENT_TYPES below — keep both
// in sync by hand, since Deno's bundler can't import from lib/.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { webManageLink } from '../_shared/web-links.ts'
import { bearerMatchesSecret } from '../_shared/secret-compare.ts'
import { createReplyContext, replyAddressFor, resolveReplyDomain } from '../_shared/reply-context.ts'
import { isTargetingOutbox, processTargetingOutbox } from './targeting-delivery.ts'
import {
  buildFallbackEmail,
  describeTicketError,
  fallbackDedupeKey,
  fallbackNeedsBounty,
  isEmailFallbackType,
  isEmailSuppressedType,
  isLegacyOptedOut,
  isPosterFallbackType,
  selectFallbackCandidates,
  truncateMessage,
  type LegacyNotificationPreferences,
} from './email-fallback.ts'
import {
  countUnread,
  isNotDueYet,
  isWaitingMessageEmail,
  queueMessageEmail,
  quietMinutesLeft,
  sendWaitingMessageEmail,
} from './message-email.ts'
import {
  groupKey,
  groupVerdict,
  parseReceipts,
  planTicketUpdates,
  RECEIPT_BATCH_LIMIT,
  RECEIPT_CHUNK_SIZE,
  RECEIPT_FAILURE_REASON,
  tokensToPrune,
  type ParsedReceipt,
  type TicketStatus,
  type TicketUpdate,
} from './receipt-fallback.ts'

// Inlined from ./message (local imports are not supported by the Supabase bundler)
function createExpoMessage(to: string, opts: { title?: string; body?: string; data?: any; sound?: string } = {}) {
  const { title = '', body = '', data = {}, sound = 'default' } = opts
  return { to, title, body, data, sound }
}
function createMessages(tokens: string[], opts?: { title?: string; body?: string; data?: any; sound?: string }) {
  return (tokens || []).map(t => createExpoMessage(t, opts))
}

// Inlined from ./push-delivery-diagnostics
const MAX_LOGGED_RECIPIENTS = 20
function buildZeroTokenWarning(params: {
  notificationId: unknown
  notificationType: unknown
  pushRecipients: string[]
}) {
  const recipients = params.pushRecipients ?? []
  return {
    notificationId: String(params.notificationId ?? 'unknown'),
    notificationType: String(params.notificationType || 'unknown'),
    recipientCount: recipients.length,
    recipients: recipients.slice(0, MAX_LOGGED_RECIPIENTS),
    truncated: recipients.length > MAX_LOGGED_RECIPIENTS,
  }
}

// Inlined from ./recipients
function normalizeRecipients(raw: any): string[] {
  let recipients: string[] = []
  try {
    if (raw == null) {
      recipients = []
    } else if (Array.isArray(raw)) {
      recipients = raw.filter((r: any) => typeof r === 'string' && r.trim()).map((s: string) => s.trim())
    } else if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          recipients = parsed.filter((r: any) => typeof r === 'string' && r.trim()).map((s: string) => s.trim())
        } else if (typeof parsed === 'string' && parsed.trim()) {
          recipients = [parsed.trim()]
        }
      } catch (_e) {
        if (raw.trim()) recipients = [raw.trim()]
      }
    } else if (typeof raw === 'object') {
      if (Array.isArray((raw as any).ids)) {
        recipients = (raw as any).ids.filter((r: any) => typeof r === 'string' && r.trim()).map((s: string) => s.trim())
      } else {
        const values = Object.values(raw as Record<string, unknown>)
        recipients = values
          .filter((v) => typeof v === 'string' && (v as string).trim())
          .map((v) => (v as string).trim())
      }
    }
  } catch (_e) {
    recipients = []
  }
  return recipients
}

// ---------------------------------------------------------------------------
// Category taxonomy (mirror of lib/config/notification-taxonomy.ts)
// ---------------------------------------------------------------------------
type Category = 'marketplace' | 'messages' | 'payments' | 'security' | 'verification' | 'followers' | 'marketing'

const TYPE_CATEGORY: Record<string, Category> = {
  application: 'marketplace', acceptance: 'marketplace', completion: 'marketplace',
  cancellation_request: 'marketplace', cancellation_accepted: 'marketplace', cancellation_rejected: 'marketplace',
  stale_bounty: 'marketplace', stale_bounty_cancelled: 'marketplace', stale_bounty_reposted: 'marketplace',
  update: 'marketplace', bounty_nearby: 'marketplace', bounty_expiry: 'marketplace', review_needed: 'marketplace',
  // "<poster> posted a job like last time" (#1317, invite_past_helper).
  rehire_invite: 'marketplace',
  bounty_quality_nudge: 'marketplace',
  bounty_location_nudge: 'marketplace',
  application_pending_reminder: 'marketplace', application_expired: 'marketplace',
  application_bounty_closed: 'marketplace', application_closure_digest: 'marketplace',
  offer_not_chosen: 'marketplace',
  // An operator's reminder about one job (admin_send_nudge). Listed for
  // clarity: the 'marketplace' fallback already gave it this category, so
  // live workers treat it the same without a redeploy.
  admin_nudge: 'marketplace',
  rating_reminder: 'marketplace',
  message: 'messages',
  // A reply from the Bounty team in the app's support chat
  // (support-reply-webhook). Obeys the person's message switches.
  support_reply: 'messages',
  payment: 'payments', payout_paid: 'payments', payout_failed: 'payments', payout_canceled: 'payments',
  withdrawal_reversed: 'payments', bank_disconnected: 'payments', payout_method_changed: 'payments',
  payout_setup_required: 'payments', release_waiting_on_hunter: 'payments',
  // "Payout setup complete" (webhooks, v3 card path): money news, so a person
  // who switched off marketplace alerts still gets it (#1238). The app's
  // taxonomy already says payments.
  payout_setup_complete: 'payments',
  balance_update: 'payments',
  dispute_created: 'security', dispute_resolved: 'security', workflow_dispute_created: 'security',
  dispute_escalated: 'security', account_warning: 'security', account_restricted: 'security',
  // Operator-facing payment-integrity page (Phase 4). 'security' is deliberate,
  // not a workaround: it is the only category whose push and in-app channels
  // cannot be switched off (isForcedChannel) and which bypasses quiet hours
  // (isUrgent). Under the default 'marketplace' fallback this alert would be
  // user-disableable and suppressed overnight — a page that waits until 8am is
  // not a page. Only ever addressed to admin accounts.
  reconciliation_alert: 'security',
  // Scam/abuse flags waiting on a human. Same reasoning as above: a removal
  // that waits for quiet hours to end is hours of a scam listing staying live.
  moderation_alert: 'security',
  // Daily informational digest of warning/info findings. 'payments' (non-security)
  // so delivery is not forced and quiet hours apply.
  reconciliation_digest: 'payments',
  verification_submitted: 'verification', verification_verified: 'verification',
  verification_rejected: 'verification', verification_canceled: 'verification',
  follow: 'followers',
  marketing_promo: 'marketing',
  // "Can we share how your job went?" (fn_request_proof_consent). A request
  // to use the job publicly, so it obeys the poster's marketing switches.
  proof_consent_request: 'marketing',
}

function categoryForType(type: string): Category {
  return TYPE_CATEGORY[type] ?? 'marketplace'
}

// Types that bypass quiet hours (see notification-taxonomy.ts urgency table).
const URGENT_TYPES = new Set<string>([
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'dispute_escalated',
  'account_warning', 'account_restricted',
  'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected',
  'verification_rejected',
])

function isUrgent(type: string): boolean {
  // Every security-category type is urgent, even ones not individually listed above.
  return categoryForType(type) === 'security' || URGENT_TYPES.has(type)
}

// security/verification: push + in-app cannot be disabled by the user (account
// integrity notifications always deliver on those two channels; email stays
// user-controllable).
function isForcedChannel(category: Category, channel: string): boolean {
  return (category === 'security' || category === 'verification') && (channel === 'push' || channel === 'in_app')
}

function isChannelEnabled(
  prefMap: Map<string, boolean>,
  userId: string,
  channel: 'push' | 'email' | 'in_app',
  category: Category
): boolean {
  if (isForcedChannel(category, channel)) return true
  const key = `${userId}:${channel}`
  if (prefMap.has(key)) return prefMap.get(key) as boolean
  return true // row-absent = allow (fail open)
}

// Minutes-since-midnight comparison in the user's IANA timezone. Returns false
// (never blocks) if quiet hours aren't configured or the timezone is invalid —
// fail open rather than silently swallowing a notification because we don't
// know the user's local time.
function isInQuietHours(quietStart: number | null, quietEnd: number | null, tz: string | null): boolean {
  if (quietStart == null || quietEnd == null || !tz || quietStart === quietEnd) return false
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    })
    const parts = fmt.formatToParts(new Date())
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
    const minutesNow = hour * 60 + minute
    if (quietStart < quietEnd) return minutesNow >= quietStart && minutesNow < quietEnd
    return minutesNow >= quietStart || minutesNow < quietEnd // wraps midnight
  } catch (_e) {
    return false
  }
}

// Data-key normalization: the DB trigger functions (handle_new_message_notification,
// handle_bounty_request_notification, etc.) write snake_case keys into
// notifications_outbox.data (bounty_id, sender_id, conversation_id, hunter_id...),
// but every application-code notification producer (webhooks/index.ts,
// dispute-service.ts's send_system_notification calls) and the ENTIRE client-side
// notification-tap/deep-link logic (lib/services/notification-deep-links.ts,
// lib/types.ts's Notification.data) use camelCase. This meant notification taps
// for messages/applications/acceptances — the highest-volume notification types —
// never actually matched any deep-link case and silently went nowhere. Fixing this
// once here (rather than in every trigger) covers every current and future producer.
// Additive only: original snake_case keys are preserved alongside the alias.
const SNAKE_TO_CAMEL_DATA_KEYS: Record<string, string> = {
  bounty_id: 'bountyId',
  sender_id: 'senderId',
  conversation_id: 'conversationId',
  hunter_id: 'hunterId',
  follower_id: 'followerId',
  message_id: 'messageId',
  cancellation_id: 'cancellationId',
  request_id: 'requestId',
}
function normalizeDataKeys(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data }
  for (const [snake, camel] of Object.entries(SNAKE_TO_CAMEL_DATA_KEYS)) {
    if (out[snake] !== undefined && out[camel] === undefined) out[camel] = out[snake]
  }
  return out
}

// Inlined from ./push-token-validation
const RAW_DEVICE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXPO_PUSH_TOKEN = /^Expo(nent)?PushToken\[[^\]\s]+\]$/
function isValidExpoPushToken(token: unknown): boolean {
  if (typeof token !== 'string') return false
  const t = token.trim()
  if (EXPO_PUSH_TOKEN.test(t)) return true
  return RAW_DEVICE_TOKEN.test(t)
}

// Inlined from ./push-receipts
// Only DeviceNotRegistered means the token itself is dead. InvalidCredentials /
// MismatchSenderId are project-credential errors that fail every token on a
// platform at once (see push-receipts.ts) and must never prune.
const PERMANENT_TOKEN_ERRORS = new Set(['DeviceNotRegistered'])
function extractInvalidTokens(chunkTokens: string[], expoResponseBody: unknown): string[] {
  const tickets = (expoResponseBody as { data?: unknown })?.data
  if (!Array.isArray(tickets)) return []
  const invalid: string[] = []
  tickets.forEach((ticket: unknown, index: number) => {
    const t = ticket as { status?: string; details?: { error?: string } } | null
    if (t && t.status === 'error') {
      const errorCode = t.details?.error
      if (errorCode && PERMANENT_TOKEN_ERRORS.has(errorCode) && chunkTokens[index]) {
        invalid.push(chunkTokens[index])
      }
    }
  })
  return invalid
}

// Where the fallback email's button points. It used to default to the app's
// custom scheme (bountyexpo-workspace://postings/<id>), which does nothing for
// a poster without the app and is stripped by Gmail web — the 2026-10-06
// incident. It is now always an HTTPS page on the website that works in any
// browser; WEB_MANAGE_BASE overrides the host (https only, see web-links.ts).
const WEB_MANAGE_BASE = Deno.env.get('WEB_MANAGE_BASE')
// Set only once the reply subdomain's MX points at Resend inbound and
// email-inbound is deployed; until then replies keep going to support.
const REPLY_DOMAIN = resolveReplyDomain(Deno.env.get('EMAIL_REPLY_DOMAIN'))

function emailDataWithoutAppLinks(data: Record<string, unknown>): Record<string, unknown> {
  const safe = { ...data }
  if (typeof safe.ctaUrl !== 'string' || !safe.ctaUrl.startsWith('https://')) delete safe.ctaUrl
  return safe
}

// PostHog delivery-funnel instrumentation (notification_generated/sent/failed).
// Same HTTP capture pattern as process-analytics-person/index.ts. Every event
// for a single outbox-row invocation is queued (see `posthogEvents` in the
// handler) and flushed as ONE batch call via schedulePostHogCapture below,
// rather than one HTTP request per outcome type -- a row can fan out to
// dozens/hundreds of recipients, and separate requests per branch would
// multiply network overhead for no benefit. Best-effort: a PostHog outage
// must never affect notification delivery.
async function capturePostHogEvents(
  events: Array<{ event: string; distinct_id: string; properties?: Record<string, unknown> }>
): Promise<void> {
  if (events.length === 0) return
  const posthogKey = Deno.env.get('POSTHOG_PROJECT_API_KEY')
  if (!posthogKey) return
  try {
    const host = Deno.env.get('POSTHOG_HOST') ?? 'https://us.i.posthog.com'
    // Short timeout: this is background/best-effort telemetry, not something
    // the caller should ever wait meaningfully long for.
    await fetch(`${host}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3_000),
      body: JSON.stringify({
        api_key: posthogKey,
        batch: events.map((e) => ({
          event: e.event,
          distinct_id: e.distinct_id,
          properties: { ...e.properties, source: 'process-notification' },
          timestamp: new Date().toISOString(),
        })),
      }),
    })
  } catch (e) {
    console.error('[process-notification] PostHog capture failed (non-fatal)', e)
  }
}

// Fire-and-forget: schedules the capture without the caller awaiting network
// latency to PostHog. EdgeRuntime.waitUntil is the Supabase/Deno Edge Runtime's
// supported mechanism for background work that keeps running after the
// response is returned -- used when available so the task reliably completes;
// falls back to a detached, un-awaited call otherwise (still best-effort).
function schedulePostHogCapture(
  events: Array<{ event: string; distinct_id: string; properties?: Record<string, unknown> }>
): void {
  if (events.length === 0) return
  const task = capturePostHogEvents(events)
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime
  if (runtime && typeof runtime.waitUntil === 'function') {
    runtime.waitUntil(task)
  } else {
    task.catch(() => {})
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function sanitizeUuid(value: unknown): string {
  const text = String(value ?? '').trim()
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  if (!uuidPattern.test(text)) throw new Error('Invalid UUID')
  return text
}

// ---------------------------------------------------------------------------
// Email fallback — shared by the send path (a push the provider rejected at
// ticket time) and the receipt path (a push Expo accepted but APNs/FCM could
// not deliver, learned ~15 minutes later). Both claim the same
// notification_email_fallbacks key, so one application is emailed once.
// ---------------------------------------------------------------------------
// 'queued': a message's email is on the clock (message-email.ts).
type FallbackResult = 'sent' | 'already_emailed' | 'opted_out' | 'no_provider' | 'failed' | 'no_bounty' | 'queued'

interface FallbackContext {
  bountyId: string | null
  bountyTitle: string | null
  applicantCount: number
}

async function loadFallbackContext(
  admin: SupabaseClient,
  notificationType: string,
  outboxData: Record<string, unknown>
): Promise<FallbackContext> {
  const bountyId = typeof outboxData.bountyId === 'string' ? outboxData.bountyId : null
  let bountyTitle: string | null = null
  let applicantCount = 1
  if (bountyId) {
    const { data: bountyRow } = await admin.from('bounties').select('title').eq('id', bountyId).maybeSingle()
    bountyTitle = (bountyRow as { title?: string } | null)?.title ?? null
    if (isPosterFallbackType(notificationType)) {
      const { count: pendingCount } = await admin
        .from('bounty_requests')
        .select('id', { count: 'exact', head: true })
        .eq('bounty_id', bountyId)
        .eq('status', 'pending')
      if (typeof pendingCount === 'number' && pendingCount > 0) applicantCount = pendingCount
    }
  }
  return { bountyId, bountyTitle, applicantCount }
}

// Legacy per-type toggles (notification_preferences). Row-absent = allow,
// matching the channel-preference fail-open default.
async function loadLegacyOptOut(admin: SupabaseClient, notificationType: string, userIds: string[]): Promise<Set<string>> {
  const optedOut = new Set<string>()
  if (userIds.length === 0) return optedOut
  try {
    const { data: legacyRows } = await admin
      .from('notification_preferences')
      .select('user_id, applications_enabled, acceptances_enabled, reminders_enabled')
      .in('user_id', userIds)
    for (const p of ((legacyRows || []) as Array<LegacyNotificationPreferences & { user_id: string }>)) {
      if (isLegacyOptedOut(notificationType, p)) optedOut.add(p.user_id)
    }
  } catch (e) {
    console.error('[process-notification] legacy preference lookup failed (continuing with defaults)', e)
  }
  return optedOut
}

/**
 * Asks send-notification-email for one email. It answers 200 with per-send
 * counts, so a 200 alone is not delivery.
 */
async function requestEmail(
  env: { supabaseUrl: string; serviceRoleKey: string },
  payload: { userId: string; category: Category; type: string; title: string; body: string; data: Record<string, unknown> }
): Promise<{ result: 'sent' | 'no_provider' | 'failed'; error: string | null }> {
  const { userId, ...email } = payload
  try {
    const resp = await fetch(`${env.supabaseUrl}/functions/v1/send-notification-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.serviceRoleKey}` },
      body: JSON.stringify({ userIds: [userId], ...email }),
    })
    const json = (await resp.json().catch(() => null)) as { sent?: number; providerConfigured?: boolean; error?: string } | null
    if (resp.ok && json && typeof json.sent === 'number' && json.sent > 0) return { result: 'sent', error: null }
    if (json && json.providerConfigured === false) return { result: 'no_provider', error: null }
    return { result: 'failed', error: truncateMessage(json?.error ?? `http_${resp.status}`) }
  } catch (e) {
    return { result: 'failed', error: truncateMessage(e) }
  }
}

/**
 * Claim the dedupe key, send the fallback email to one recipient, and release
 * the claim if the send did not go out (the cap is one DELIVERED email). The
 * caller has already decided the recipient is eligible and not opted out.
 */
async function sendFallbackEmail(
  admin: SupabaseClient,
  env: { supabaseUrl: string; serviceRoleKey: string },
  a: {
    userId: string
    notificationType: string
    category: Category
    outboxId: string
    outboxData: Record<string, unknown>
    ctx: FallbackContext
    pushReason: string
  }
): Promise<{ result: FallbackResult; deliveryError: Record<string, unknown> | null }> {
  const { userId, notificationType, category, outboxId, outboxData, ctx, pushReason } = a
  const { bountyId, bountyTitle, applicantCount } = ctx
  const posterFallback = isPosterFallbackType(notificationType)

  if (!bountyId && fallbackNeedsBounty(notificationType)) {
    // No bounty to link to or count applicants for; nothing useful to send.
    return { result: 'no_bounty', deliveryError: null }
  }

  // Claim first (insert-or-nothing on the dedupe key) so concurrent
  // invocations and outbox retries can never double-send.
  const dedupeKey = fallbackDedupeKey(outboxData, outboxId, notificationType)
  const { data: claimed, error: claimErr } = await admin
    .from('notification_email_fallbacks')
    .upsert(
      { dedupe_key: dedupeKey, user_id: userId, notification_type: notificationType, outbox_id: outboxId, bounty_id: bountyId, push_failure_reason: pushReason },
      { onConflict: 'dedupe_key', ignoreDuplicates: true }
    )
    .select('dedupe_key')
  if (claimErr) {
    console.error('[process-notification] email fallback claim failed', claimErr)
    return {
      result: 'failed',
      deliveryError: { user_id: userId, channel: 'email', reason: 'fallback_claim_failed', code: claimErr.code ?? null, message: truncateMessage(claimErr.message) },
    }
  }
  if (!claimed || claimed.length === 0) return { result: 'already_emailed', deliveryError: null }

  // A single applicant is linked directly; several go to the list.
  const requestId = typeof outboxData.requestId === 'string' ? outboxData.requestId : null
  const linkRequestId = applicantCount === 1 ? requestId : null

  // Reply handling: a per-email reply address that routes a reply to
  // this poster/bounty/applicant. Best-effort — if the context can't
  // be stored the email still goes out, saying replies reach support.
  let replyTo: string | null = null
  if (posterFallback && REPLY_DOMAIN && bountyId) {
    const token = await createReplyContext(admin, {
      posterId: userId,
      bountyId,
      requestId: linkRequestId,
      notificationType,
    })
    replyTo = token ? replyAddressFor(token, REPLY_DOMAIN) : null
  }

  const { title: emailTitle, body: emailBody } = buildFallbackEmail(notificationType, {
    bountyTitle,
    applicantCount,
    data: outboxData,
    replyHandled: replyTo !== null,
  })
  const { result, error: emailError } = await requestEmail(env, {
    userId,
    category,
    type: notificationType,
    title: emailTitle,
    body: emailBody,
    data: {
      ...emailDataWithoutAppLinks(outboxData),
      ...(posterFallback
        ? {
            ctaUrl: webManageLink(WEB_MANAGE_BASE, {
              bountyId,
              requestId: linkRequestId,
              view: linkRequestId ? 'applicant' : 'bounty',
              campaign: 'applicant_review',
            }),
            ctaLabel: applicantCount === 1 ? 'Review applicant' : `Review ${applicantCount} applicants`,
            helpUrl: webManageLink(WEB_MANAGE_BASE, { bountyId, view: 'help', campaign: 'applicant_review' }),
            ...(replyTo ? { replyTo } : {}),
          }
        : {}),
    },
  })

  if (result !== 'sent') {
    // Release the claim so a later notification for the same
    // application can try again: the cap is one DELIVERED email.
    await admin.from('notification_email_fallbacks').delete().eq('dedupe_key', dedupeKey)
    return {
      result,
      deliveryError: { user_id: userId, channel: 'email', reason: `fallback_${result}`, code: null, message: emailError },
    }
  }
  return { result, deliveryError: null }
}

// ---------------------------------------------------------------------------
// Push receipts (mode 'check_receipts', called by pg_cron every 5 minutes via
// fn_check_push_receipts). Reads Expo's delivery receipts for tickets stored at
// send time, prunes dead tokens, and emails the recipient when NO device got
// the push. See receipt-fallback.ts for why and for the per-device rules.
// ---------------------------------------------------------------------------
interface ReceiptTicketRow {
  ticket_id: string
  outbox_id: string
  user_id: string
  notification_type: string
  token: string
  status: TicketStatus
  attempts: number
  created_at: string
  error_code?: string | null
  error_message?: string | null
  fallback_result?: string | null
}

async function checkPushReceipts(
  admin: SupabaseClient,
  env: { supabaseUrl: string; serviceRoleKey: string }
): Promise<Record<string, unknown>> {
  const now = new Date()
  const { data: dueData, error: dueErr } = await admin
    .from('push_receipt_tickets')
    .select('ticket_id, outbox_id, user_id, notification_type, token, status, attempts, created_at')
    .eq('status', 'pending')
    .lte('check_after', now.toISOString())
    .order('check_after', { ascending: true })
    .limit(RECEIPT_BATCH_LIMIT)
  if (dueErr) {
    console.error('[process-notification] receipt ticket lookup failed', dueErr)
    return { ok: false, error: 'ticket_lookup_failed' }
  }
  const due = (dueData || []) as ReceiptTicketRow[]

  // Ask Expo. A chunk that fails is left untouched (not treated as "no
  // receipt"), so an Expo outage can't age tickets toward expiry unseen.
  const receipts = new Map<string, ParsedReceipt>()
  const asked = new Set<string>()
  let chunkFailures = 0
  for (let i = 0; i < due.length; i += RECEIPT_CHUNK_SIZE) {
    const chunk = due.slice(i, i + RECEIPT_CHUNK_SIZE)
    try {
      const resp = await fetch('https://exp.host/--/api/v2/push/getReceipts', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: chunk.map((t) => t.ticket_id) }),
      })
      if (!resp.ok) {
        chunkFailures++
        console.error('[process-notification] getReceipts http error', resp.status)
        continue
      }
      const body = await resp.json().catch(() => null)
      for (const [ticketId, receipt] of parseReceipts(body)) receipts.set(ticketId, receipt)
      for (const t of chunk) asked.add(t.ticket_id)
    } catch (e) {
      chunkFailures++
      console.error('[process-notification] getReceipts failed', e)
    }
  }

  const updates = planTicketUpdates(due.filter((t) => asked.has(t.ticket_id)), receipts, now)
  const resolvedAt = now.toISOString()
  const writes: PromiseLike<unknown>[] = []

  const okIds = updates.filter((u): u is Extract<TicketUpdate, { status: 'ok' }> => u.status === 'ok').map((u) => u.ticketId)
  if (okIds.length > 0) {
    writes.push(admin.from('push_receipt_tickets').update({ status: 'ok', resolved_at: resolvedAt }).in('ticket_id', okIds))
  }
  for (const u of updates) {
    if (u.status === 'error') {
      writes.push(
        admin.from('push_receipt_tickets').update({ status: 'error', resolved_at: resolvedAt, error_code: u.code, error_message: u.message }).eq('ticket_id', u.ticketId)
      )
    }
  }
  // Pending retries and expiries share an `attempts` value in practice, so
  // batch them per (status, attempts) instead of one write per ticket.
  const retryByAttempts = new Map<number, { ids: string[]; checkAfter: string }>()
  const expireByAttempts = new Map<number, string[]>()
  for (const u of updates) {
    if (u.status === 'pending') {
      const entry = retryByAttempts.get(u.attempts) ?? { ids: [], checkAfter: u.checkAfter }
      entry.ids.push(u.ticketId)
      retryByAttempts.set(u.attempts, entry)
    } else if (u.status === 'expired') {
      expireByAttempts.set(u.attempts, [...(expireByAttempts.get(u.attempts) ?? []), u.ticketId])
    }
  }
  for (const [attempts, { ids, checkAfter }] of retryByAttempts) {
    writes.push(admin.from('push_receipt_tickets').update({ attempts, check_after: checkAfter }).in('ticket_id', ids))
  }
  for (const [attempts, ids] of expireByAttempts) {
    writes.push(admin.from('push_receipt_tickets').update({ status: 'expired', attempts, resolved_at: resolvedAt }).in('ticket_id', ids))
  }
  await Promise.all(writes)

  // Dead tokens: delete exactly as the ticket path does (the app re-registers
  // on its next foreground). Credential errors never prune.
  const tokenByTicket = new Map(due.map((t) => [t.ticket_id, t.token]))
  const dead = tokensToPrune(updates, tokenByTicket)
  if (dead.length > 0) {
    const { error: pruneErr } = await admin.from('push_tokens').delete().in('token', dead)
    if (pruneErr) console.error('[process-notification] failed to delete dead tokens (receipts)', pruneErr)
  }

  // Judge each recipient whose tickets just failed or expired. A recipient with
  // several devices is emailed only if none of them got the push.
  const touched = new Map<string, ReceiptTicketRow>()
  for (const u of updates) {
    if (u.status !== 'error' && u.status !== 'expired') continue
    const row = due.find((t) => t.ticket_id === u.ticketId)
    if (row) touched.set(groupKey(row.outbox_id, row.user_id), row)
  }
  // Retry emails that failed transiently (Resend 429, provider not configured):
  // their tickets are already resolved, so nothing else would revisit them.
  // The claim is released on failure, so retrying is safe; stop after 2 hours.
  const retrySince = new Date(now.getTime() - 2 * 3_600_000).toISOString()
  const { data: retryData } = await admin.rpc('fn_due_push_receipt_email_fallbacks', {
    p_since: retrySince,
    p_limit: 100,
  })
  const retriedGroups = new Set<string>()
  for (const row of ((retryData || []) as ReceiptTicketRow[])) {
    const key = groupKey(row.outbox_id, row.user_id)
    if (!touched.has(key)) {
      touched.set(key, row)
      retriedGroups.add(key)
    }
  }

  const posthogEvents: Array<{ event: string; distinct_id: string; properties?: Record<string, unknown> }> = []
  const outboxCache = new Map<
    string,
    { data: Record<string, unknown>; ctx: FallbackContext; row: { title?: string; body?: string; bounty_id?: string | null } } | null
  >()
  const emailPrefCache = new Map<string, Map<string, boolean>>()
  const summary = { groupsFailed: 0, emailsSent: 0, emailsQueued: 0, alreadyEmailed: 0, optedOut: 0, notSent: 0 }

  for (const seed of touched.values()) {
    const { data: groupData } = await admin
      .from('push_receipt_tickets')
      .select('ticket_id, outbox_id, user_id, notification_type, token, status, attempts, created_at, error_code, error_message, fallback_result')
      .eq('outbox_id', seed.outbox_id)
      .eq('user_id', seed.user_id)
    const group = (groupData || []) as ReceiptTicketRow[]
    if (groupVerdict(group.map((t) => t.status)) !== 'failed') continue
    // Already handled on an earlier run (e.g. a sibling that expired later).
    if (group.some((t) => t.fallback_result)) continue
    summary.groupsFailed++

    const errored = group.find((t) => t.status === 'error')
    const code = errored?.error_code ?? 'unknown'
    const message = errored?.error_message ?? null
    const { outbox_id: outboxId, user_id: userId } = seed
    const notificationType = seed.notification_type

    let cached = outboxCache.get(outboxId)
    if (cached === undefined) {
      const { data: outboxRow } = await admin.from('notifications_outbox').select('title, body, bounty_id, data').eq('id', outboxId).maybeSingle()
      if (outboxRow) {
        const raw = (outboxRow as { data?: unknown }).data
        const data = normalizeDataKeys(raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {})
        cached = { data, ctx: await loadFallbackContext(admin, notificationType, data), row: outboxRow as { title?: string; body?: string; bounty_id?: string | null } }
      } else {
        cached = null
      }
      outboxCache.set(outboxId, cached)
    }

    let fallbackResult: FallbackResult | 'no_outbox' = 'no_outbox'
    let deliveryError: Record<string, unknown> | null = null
    if (cached && (isEmailFallbackType(notificationType) || notificationType === 'message')) {
      const category = categoryForType(notificationType)

      let emailPrefs = emailPrefCache.get(category)
      if (!emailPrefs) {
        emailPrefs = new Map<string, boolean>()
        emailPrefCache.set(category, emailPrefs)
      }
      if (!emailPrefs.has(`${userId}:email`)) {
        try {
          const { data: prefRows } = await admin
            .from('notification_channel_preferences')
            .select('user_id, channel, enabled')
            .eq('user_id', userId)
            .eq('category', category)
          for (const p of ((prefRows || []) as { user_id: string; channel: string; enabled: boolean }[])) {
            emailPrefs.set(`${p.user_id}:${p.channel}`, p.enabled)
          }
        } catch (e) {
          console.error('[process-notification] channel preference lookup failed (continuing with defaults)', e)
        }
        // Mark looked-up even when no row exists, so it isn't re-queried.
        if (!emailPrefs.has(`${userId}:email`)) emailPrefs.set(`${userId}:email`, true)
      }
      const legacy = await loadLegacyOptOut(admin, notificationType, [userId])
      if (!isChannelEnabled(emailPrefs, userId, 'email', category) || legacy.has(userId)) {
        fallbackResult = 'opted_out'
      } else if (notificationType === 'message') {
        fallbackResult = await queueMessageEmail(admin, {
          row: cached.row, data: cached.data, userId, pushReason: RECEIPT_FAILURE_REASON, quietMinutesLeft: 0, now: new Date(),
        })
      } else {
        const sent = await sendFallbackEmail(
          admin,
          env,
          { userId, notificationType, category, outboxId, outboxData: cached.data, ctx: cached.ctx, pushReason: RECEIPT_FAILURE_REASON }
        )
        fallbackResult = sent.result
        deliveryError = sent.deliveryError
      }
    }

    // 'failed' / 'no_provider' are transient: leave fallback_result NULL so the
    // retry pass above picks the group up again. Everything else is final.
    const transient = fallbackResult === 'failed' || fallbackResult === 'no_provider'
    if (!transient) {
      await admin
        .from('push_receipt_tickets')
        .update({ fallback_result: fallbackResult })
        .eq('outbox_id', outboxId)
        .eq('user_id', userId)
        .is('fallback_result', null)
    }

    // Name the receipt failure on the outbox row too (same shape as the send
    // path), so it is diagnosable from the DB without PostHog. Written once per
    // group: a transient retry must not append the same entry again.
    if (!retriedGroups.has(groupKey(outboxId, userId))) {
      try {
        const { data: cur } = await admin.from('notifications_outbox').select('delivery_errors').eq('id', outboxId).maybeSingle()
        const rawExisting = (cur as { delivery_errors?: unknown } | null)?.delivery_errors
        const existing: Array<Record<string, unknown>> = Array.isArray(rawExisting) ? (rawExisting as Array<Record<string, unknown>>) : []
        const added: Array<Record<string, unknown>> = [
          { user_id: userId, channel: 'push', reason: RECEIPT_FAILURE_REASON, code, message: truncateMessage(message) },
        ]
        if (deliveryError) added.push(deliveryError)
        await admin.from('notifications_outbox').update({ delivery_errors: [...existing, ...added] }).eq('id', outboxId)
      } catch (e) {
        console.error('[process-notification] failed to record receipt error on outbox row (non-fatal)', e)
      }
    }

    const baseProps = {
      notification_type: notificationType,
      category: categoryForType(notificationType),
      bounty_id: cached?.ctx.bountyId ?? null,
      detected_by: 'push_receipt',
    }
    if (fallbackResult === 'sent') {
      summary.emailsSent++
      posthogEvents.push({
        event: 'notification_sent',
        distinct_id: userId,
        properties: {
          ...baseProps,
          channel: 'email',
          notification_delivered_via: 'email',
          push_failure_reason: RECEIPT_FAILURE_REASON,
          provider_error_code: code,
          provider_error_message: message,
        },
      })
    } else if (fallbackResult === 'queued') {
      // Reported when the waiting email is sent or turns out not to be needed.
      summary.emailsQueued++
    } else if (fallbackResult === 'already_emailed') {
      summary.alreadyEmailed++
    } else if (!(transient && retriedGroups.has(groupKey(outboxId, userId)))) {
      // A transient failure is reported once, not on every 5-minute retry.
      if (fallbackResult === 'opted_out') summary.optedOut++
      else summary.notSent++
      posthogEvents.push({
        event: 'notification_failed',
        distinct_id: userId,
        properties: {
          ...baseProps,
          reason: RECEIPT_FAILURE_REASON,
          provider_error_code: code,
          provider_error_message: message,
          email_fallback: fallbackResult,
        },
      })
    }
  }

  schedulePostHogCapture(posthogEvents)

  return {
    ok: chunkFailures === 0,
    due: due.length,
    resolvedOk: okIds.length,
    resolvedError: updates.filter((u) => u.status === 'error').length,
    stillPending: updates.filter((u) => u.status === 'pending').length,
    expired: updates.filter((u) => u.status === 'expired').length,
    prunedTokens: dead.length,
    chunkFailures,
    ...summary,
  }
}

/** Sends (or drops, or puts back) one waiting message email. The row is claimed. */
async function deliverWaitingMessageEmail(
  admin: SupabaseClient,
  env: { supabaseUrl: string; serviceRoleKey: string },
  // deno-lint-ignore no-explicit-any
  row: any,
  data: Record<string, unknown>,
  userId: string
): Promise<Record<string, unknown>> {
  const finish = (values: Record<string, unknown>) =>
    admin.from('notifications_outbox').update(values).eq('id', row.id).eq('status', 'processing')

  // They may have switched message emails off while it waited.
  const { data: pref } = await admin
    .from('notification_channel_preferences')
    .select('enabled')
    .eq('user_id', userId).eq('category', 'messages').eq('channel', 'email')
    .maybeSingle()
  const outcome = (pref as { enabled?: boolean } | null)?.enabled === false
    ? { result: 'opted_out' as const }
    : await sendWaitingMessageEmail(admin, {
        row, data, userId, now: new Date(),
        send: ({ title, body }) => requestEmail(env, {
          userId, category: 'messages', type: 'message', title, body, data: emailDataWithoutAppLinks(data),
        }),
      })

  if (outcome.result === 'later') {
    await finish({ status: 'pending', scheduled_at: outcome.at, data: { ...data, notBefore: outcome.at } })
    return { ok: true, email: 'later' }
  }
  const attempts = (row.attempts || 0) + 1
  const properties = {
    notification_type: 'message',
    category: 'messages',
    bounty_id: data.bountyId ?? null,
    push_failure_reason: data.pushReason ?? null,
  }
  if (outcome.result === 'failed' || outcome.result === 'no_provider') {
    // The drain retries a failed row up to five times. No provider is a
    // setting, not an outage, so that one is recorded and left.
    const retry = outcome.result === 'failed' && attempts < 5
    await finish({
      status: outcome.result === 'failed' ? 'failed' : 'sent',
      attempts,
      last_error: outcome.error,
      delivery_errors: [{ user_id: userId, channel: 'email', reason: `message_email_${outcome.result}`, code: null, message: outcome.error }],
    })
    if (!retry) {
      schedulePostHogCapture([{
        event: 'notification_failed',
        distinct_id: userId,
        properties: { ...properties, reason: `message_email_${outcome.result}`, provider_error_message: outcome.error },
      }])
    }
    return { ok: outcome.result !== 'failed', email: outcome.result }
  }
  await finish({ status: 'sent', attempts })
  if (outcome.result === 'sent' || outcome.result === 'read') {
    const via = outcome.result === 'sent' ? 'email' : 'in_app'
    schedulePostHogCapture([{
      event: 'notification_sent',
      distinct_id: userId,
      properties: { ...properties, channel: via, notification_delivered_via: via },
    }])
  }
  return { ok: true, email: outcome.result }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // Track the outbox id and supabase client so the top-level catch can record
  // the failure reason on the row instead of swallowing it as an opaque 500.
  let supabaseAdmin: SupabaseClient | null = null
  let outboxId: string | null = null
  let outboxAttempts = 0
  let targetingOutbox = false
  let targetingAttemptId: string | null = null

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Supabase Edge Function is not configured' }, 500)
    // This worker sends on behalf of arbitrary recipients. Only the internal
    // drain/webhook service credential may invoke processing (never user JWTs).
    if (!bearerMatchesSecret(req.headers.get('authorization'), serviceRoleKey)) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }

    supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    })

    if (req.method !== 'POST') return jsonResponse({ error: 'Invalid method' }, 405)

    let payload: any
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON' }, 400);
    }

    // Receipt sweep (pg_cron -> fn_check_push_receipts). Not tied to an outbox row.
    if (payload && payload.mode === 'check_receipts') {
      const result = await checkPushReceipts(supabaseAdmin, { supabaseUrl, serviceRoleKey })
      return jsonResponse(result, result.error ? 500 : 200)
    }

    // Support both direct {id} and Supabase Webhook {record: {id}} formats
    const id = sanitizeUuid(payload.record?.id || payload.id);
    outboxId = id;

    // Fetch outbox row
    const { data: rows, error: fetchErr } = await supabaseAdmin
      .from('notifications_outbox')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (fetchErr) {
      console.error('[process-notification] fetch error', fetchErr)
      let nextAttempts = outboxAttempts + 1
      const { data: attemptsRow, error: attemptsErr } = await supabaseAdmin
        .from('notifications_outbox')
        .select('attempts')
        .eq('id', id)
        .maybeSingle()
      if (attemptsErr) {
        console.error('[process-notification] failed to refresh attempts after fetch error', attemptsErr)
      } else if (attemptsRow && typeof attemptsRow.attempts === 'number') {
        nextAttempts = attemptsRow.attempts + 1
      }
      const { error: markFailedErr } = await supabaseAdmin
        .from('notifications_outbox')
        .update({ status: 'failed', last_error: String(fetchErr), attempts: nextAttempts })
        .eq('id', id)
        .in('status', ['pending', 'failed'])
      if (markFailedErr) {
        console.error('[process-notification] failed to mark outbox row failed after fetch error', markFailedErr)
      }
      return jsonResponse({ error: 'Failed to fetch outbox item' }, 500)
    }

    if (!rows) return jsonResponse({ error: 'Outbox item not found' }, 404)

    outboxAttempts = typeof rows.attempts === 'number' ? rows.attempts : 0

    if (rows.status === 'sent' || rows.status === 'processing') {
      return jsonResponse({ message: 'Already processed or claimed' })
    }

    const recipients = normalizeRecipients(rows.recipients)
    // Not due: left pending for the drain, which sends it when it is.
    if (isNotDueYet((rows.data ?? {}) as Record<string, unknown>, new Date())) {
      return jsonResponse({ message: 'Not due yet' })
    }
    targetingOutbox = isTargetingOutbox(rows)
    if (targetingOutbox) {
      const events: { event: string; distinct_id: string; properties: Record<string, unknown> }[] = []
      targetingAttemptId = crypto.randomUUID()
      try {
        const result = await processTargetingOutbox({
          admin: supabaseAdmin, row: rows, recipients, supabaseUrl, serviceRoleKey,
          fetcher: fetch, newClaimId: () => crypto.randomUUID(),
          attemptId: targetingAttemptId,
          isValidToken: isValidExpoPushToken, isQuiet: isInQuietHours,
          qualificationMatchingEnabled: Deno.env.get('QUALIFIED_BOUNTY_TARGETING_ENABLED') === 'true',
          invalidTokens: extractInvalidTokens, emitEvent: event => events.push(event),
        })
        return jsonResponse(result, result.ok ? 200 : 503)
      } finally {
        schedulePostHogCapture(events)
      }
    }

    const { data: claimed, error: claimErr } = await supabaseAdmin.rpc('fn_claim_notification_outbox', {
      p_id: id,
    })
    if (claimErr) {
      console.error('[process-notification] failed to claim outbox row', claimErr)
      return jsonResponse({ error: 'Failed to claim outbox item' }, 503)
    }
    if (!claimed) return jsonResponse({ message: 'Already claimed or not ready' })

    // Another message may have joined this row between reading it and claiming
    // it (enqueue_bundled_notification merges into a pending row). It is ours
    // now, so nothing more can; say the newest.
    const { data: latest } = await supabaseAdmin
      .from('notifications_outbox').select('title, body, data, count').eq('id', id).maybeSingle()
    if (latest) Object.assign(rows, latest)

    if (recipients.length === 0) {
      // Mark as sent to avoid reprocessing
      await supabaseAdmin.from('notifications_outbox').update({ status: 'sent' }).eq('id', id).eq('status', 'processing')
      return jsonResponse({ message: 'No recipients, marked sent' })
    }

    // Determine the notification type/category from the outbox payload so we
    // can honor per-category-per-channel preferences and stamp the in-app row.
    const rawOutboxData: Record<string, unknown> = (rows.data && typeof rows.data === 'object') ? rows.data : {}
    const outboxData = normalizeDataKeys(rawOutboxData)
    const notificationType = typeof outboxData.type === 'string' ? outboxData.type : 'system'
    const category = categoryForType(notificationType)
    const urgent = isUrgent(notificationType)
    const bundleCount = typeof rows.count === 'number' && rows.count > 0 ? rows.count : 1
    // Set by callers (e.g. the Stripe webhook handler) that already inserted
    // the in-app `notifications` row themselves via their own idempotent
    // insert-then-update-on-conflict logic (keyed on stripe_payout_id etc.) —
    // this outbox row exists purely to trigger push/email fan-out without
    // creating a duplicate bell entry.
    const skipInApp = outboxData.skipInApp === true

    // An email that waited for a chat to be read (message-email.ts).
    if (isWaitingMessageEmail(outboxData)) {
      return jsonResponse(await deliverWaitingMessageEmail(supabaseAdmin, { supabaseUrl, serviceRoleKey }, rows, outboxData, recipients[0]))
    }
    // Already read: the chat was open, here or on the website, or this row
    // waited out a burst the person has since caught up with. A push about it
    // now would be the same news twice.
    const conversationId = typeof outboxData.conversationId === 'string' ? outboxData.conversationId : null
    const messageEmail = notificationType === 'message'
    if (messageEmail && conversationId && recipients.length === 1
      && (await countUnread(supabaseAdmin, conversationId, recipients[0])) === 0) {
      await supabaseAdmin.from('notifications_outbox').update({ status: 'sent' }).eq('id', id).eq('status', 'processing')
      return jsonResponse({ ok: true, message: 'Already read' })
    }

    // Load channel preferences + quiet-hours settings for all recipients in
    // two batched queries. Missing rows default to "allow" / "no quiet hours".
    const prefMap = new Map<string, boolean>() // `${userId}:${channel}` -> enabled
    try {
      const { data: prefRows } = await supabaseAdmin
        .from('notification_channel_preferences')
        .select('user_id, channel, enabled')
        .in('user_id', recipients)
        .eq('category', category)
      for (const p of ((prefRows || []) as { user_id: string; channel: string; enabled: boolean }[])) {
        prefMap.set(`${p.user_id}:${p.channel}`, p.enabled)
      }
    } catch (e) {
      console.error('[process-notification] channel preference lookup failed (continuing with defaults)', e)
    }

    const quietHoursByUser = new Map<string, { start: number | null; end: number | null; tz: string | null }>()
    try {
      const { data: profileRows } = await supabaseAdmin
        .from('profiles')
        .select('id, quiet_hours_start, quiet_hours_end, notification_timezone')
        .in('id', recipients)
      for (const p of ((profileRows || []) as any[])) {
        quietHoursByUser.set(p.id, { start: p.quiet_hours_start, end: p.quiet_hours_end, tz: p.notification_timezone })
      }
    } catch (e) {
      console.error('[process-notification] quiet-hours lookup failed (continuing with quiet hours disabled)', e)
    }

    // Split recipients by channel based on preferences + (for push) quiet hours.
    const inAppRecipients: string[] = []
    const pushRecipients: string[] = []
    const emailRecipients: string[] = []
    // Push held back by quiet hours is a deliberate suppression, not a delivery
    // failure, so it does not trigger the poster email fallback.
    const quietHoursBlocked = new Set<string>()
    // Push/in-app-only types never reach the email channel at all.
    const emailSuppressed = isEmailSuppressedType(notificationType)
    for (const userId of recipients) {
      if (isChannelEnabled(prefMap, userId, 'in_app', category)) inAppRecipients.push(userId)

      if (isChannelEnabled(prefMap, userId, 'push', category)) {
        const qh = quietHoursByUser.get(userId)
        const blocked = !urgent && qh ? isInQuietHours(qh.start, qh.end, qh.tz) : false
        if (blocked) quietHoursBlocked.add(userId)
        else pushRecipients.push(userId)
      }

      if (!emailSuppressed && isChannelEnabled(prefMap, userId, 'email', category)) emailRecipients.push(userId)
    }

    // Every PostHog event for this single invocation is queued here and
    // flushed exactly once, in the background, right before each return --
    // see schedulePostHogCapture.
    const posthogEvents: Array<{ event: string; distinct_id: string; properties?: Record<string, unknown> }> = []

    // notification_generated: one event per recipient who will receive this
    // through at least one channel, listing which. Fired once per outbox row
    // per recipient regardless of retry (a retry only re-attempts delivery,
    // it doesn't regenerate the notification).
    if (rows.status === 'pending') {
      const channelsByUser = new Map<string, string[]>()
      for (const userId of inAppRecipients) channelsByUser.set(userId, [...(channelsByUser.get(userId) || []), 'in_app'])
      for (const userId of pushRecipients) channelsByUser.set(userId, [...(channelsByUser.get(userId) || []), 'push'])
      for (const userId of emailRecipients) channelsByUser.set(userId, [...(channelsByUser.get(userId) || []), 'email'])
      for (const [userId, channels] of channelsByUser.entries()) {
        posthogEvents.push({
          event: 'notification_generated',
          distinct_id: userId,
          properties: {
            notification_type: notificationType,
            category,
            bounty_id: outboxData.bountyId ?? null,
            channels,
            urgent,
          },
        })
      }
    }

    // Provider errors persisted on the outbox row (delivery_errors), so a
    // failure is nameable from the DB as well as from PostHog. Never contains
    // tokens or email addresses: user id + provider code/message only.
    const deliveryErrors: Array<Record<string, unknown>> = []

    // Persist in-app notifications so the feed bell badge + list update for
    // every outbox-driven event (messages, applications, acceptances, etc.).
    // Guard on 'pending' so a retry of a previously-'failed' row does not
    // create duplicate bell entries (the rows were inserted on the first pass)
    // -- unless that pass recorded the insert as failed, in which case this
    // retry is its second chance.
    const priorInAppInsertFailed = Array.isArray(rows.delivery_errors) &&
      (rows.delivery_errors as Array<Record<string, unknown> | null>).some(
        (entry) => entry?.channel === 'in_app' && entry?.reason === 'insert_failed'
      )
    let inAppInserted = false
    if (
      !skipInApp &&
      (rows.status === 'pending' || priorInAppInsertFailed) &&
      inAppRecipients.length > 0
    ) {
      const notificationRows = inAppRecipients.map((userId) => ({
        user_id: userId,
        type: notificationType,
        category,
        count: bundleCount,
        title: rows.title || '',
        body: rows.body || '',
        data: outboxData,
      }))
      const { error: insertErr } = await supabaseAdmin.from('notifications').insert(notificationRows)
      if (insertErr) {
        // Non-fatal for push delivery (failing the row would resend push and
        // email on retry), but recorded on the row and in PostHog rather than
        // only logged: a lost bell entry is otherwise invisible.
        console.error('[process-notification] failed to insert in-app notifications', insertErr)
        deliveryErrors.push({
          user_id: null,
          channel: 'in_app',
          reason: 'insert_failed',
          code: insertErr.code ?? null,
          message: truncateMessage(insertErr.message),
          recipients: inAppRecipients.length,
        })
        for (const userId of inAppRecipients) {
          posthogEvents.push({
            event: 'notification_failed',
            distinct_id: userId,
            properties: {
              notification_type: notificationType,
              category,
              bounty_id: outboxData.bountyId ?? null,
              channel: 'in_app',
              reason: 'insert_failed',
            },
          })
        }
      } else {
        inAppInserted = true
      }
    }

    // Poster-facing application types, and the hunter's closure notices
    // (application_expired, and since SBA-09 the daily
    // application_closure_digest), get email ONLY as a fallback for a push
    // that could not reach the recipient (see the fallback step below),
    // capped at one email per application / per digest. Every other type
    // keeps the blanket fan-out. A chat message has its own rule: one email
    // for everything unread, only when the push didn't reach them.
    const emailFallback = isEmailFallbackType(notificationType)
    // Admin alerts at critical/high are emailed by public.fn_notify_admins
    // itself, so the email never waits on this worker; don't send a second.
    const emailDispatched = outboxData.emailDispatched === true

    // Fire email fan-out (best-effort, does not block push delivery below).
    if (!emailFallback && !messageEmail && !emailDispatched && emailRecipients.length > 0) {
      try {
        const emailResp = await fetch(`${supabaseUrl}/functions/v1/send-notification-email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceRoleKey}` },
          body: JSON.stringify({
            userIds: emailRecipients,
            category,
            type: notificationType,
            title: rows.title || '',
            body: rows.body || '',
            // Message notifications carry the bounty only on the outbox row;
            // send-notification-email links the email to the bounty's web page.
            data: { ...emailDataWithoutAppLinks(outboxData), bountyId: outboxData.bountyId ?? rows.bounty_id ?? undefined },
          }),
        })
        // The email function answers 200 with per-send counts, so a 200 is
        // not delivery. Failed or unsent emails are recorded on the row
        // (not retried: the row's retry would resend push too).
        const emailJson = await emailResp.json().catch(() => null) as
          | { failed?: number; skipped?: number; sent?: number; error?: string }
          | null
        const failedCount = typeof emailJson?.failed === 'number' ? emailJson.failed : 0
        const skippedCount = typeof emailJson?.skipped === 'number' ? emailJson.skipped : 0
        if (!emailResp.ok || failedCount > 0 || skippedCount > 0) {
          deliveryErrors.push({
            user_id: null,
            channel: 'email',
            reason: !emailResp.ok
              ? 'email_request_failed'
              : failedCount > 0
                ? 'email_send_failed'
                : 'email_not_configured',
            code: emailResp.ok ? null : `http_${emailResp.status}`,
            message: truncateMessage(
              emailJson?.error ?? `sent=${emailJson?.sent ?? '?'} failed=${failedCount} skipped=${skippedCount}`
            ),
            recipients: emailRecipients.length,
          })
        }
      } catch (e) {
        console.error('[process-notification] email fan-out request failed (non-fatal)', e)
        deliveryErrors.push({
          user_id: null,
          channel: 'email',
          reason: 'email_request_failed',
          code: 'exception',
          message: truncateMessage(e),
          recipients: emailRecipients.length,
        })
      }
    }

    // Per-recipient push result. Absent = push was never attempted for that
    // recipient (push channel off, or quiet hours).
    type PushOutcome =
      | { status: 'sent' }
      | { status: 'failed'; reason: string; code: string | null; message: string | null }
    const pushOutcome = new Map<string, PushOutcome>()
    const markOutcome = (userId: string, outcome: PushOutcome) => {
      // A success on any one device means the push was genuinely accepted for
      // that recipient, so 'sent' always wins over a 'failed' recorded for a
      // different (or earlier-processed) device of the same person.
      if (outcome.status === 'sent') {
        pushOutcome.set(userId, outcome)
        return
      }
      if (pushOutcome.get(userId)?.status === 'sent') return
      pushOutcome.set(userId, outcome)
    }

    // HTTP-level / exception failures: the row is marked 'failed' for retry.
    const errors: any[] = []
    const invalidTokens: string[] = []
    // Accepted Expo tickets for types with an email fallback. The ticket only
    // says Expo took the message; the receipt (read ~15 minutes later by
    // check_receipts) says whether a device could be reached.
    const receiptRows: Array<{ ticket_id: string; outbox_id: string; user_id: string; notification_type: string; token: string }> = []
    let sent = 0

    if (pushRecipients.length > 0) {
      // Fetch enabled tokens for push recipients, keeping the owning profile_id
      // so delivery outcomes can be attributed to the specific recipient rather
      // than reported for the whole pushRecipients set.
      const { data: tokens, error: tokenErr } = await supabaseAdmin
        .from('push_tokens')
        .select('profile_id, token')
        .in('profile_id', pushRecipients)
        .eq('enabled', true)

      if (tokenErr) {
        console.error('[process-notification] token lookup error', tokenErr)
        schedulePostHogCapture(posthogEvents)
        await supabaseAdmin.from('notifications_outbox').update({ status: 'failed', last_error: String(tokenErr), attempts: (rows.attempts || 0) + 1 }).eq('id', id).eq('status', 'processing')
        return jsonResponse({ error: 'Failed to lookup tokens' }, 500)
      }

      const tokenRows = ((tokens || []) as Array<{ profile_id: string | null; token: string | null }>).filter((r) => !!r.profile_id)
      const normalizedTokenRows = tokenRows.map((r) => ({
        profile_id: r.profile_id as string,
        rawToken: r.token,
        normalizedToken: typeof r.token === 'string' ? r.token.trim() : '',
      }))

      // A malformed token makes Expo reject the whole send chunk, so it fails
      // every co-batched recipient on every notification and is never pruned.
      // Drop malformed tokens before building the chunk and disable them so they
      // stop poisoning future sends.
      const validTokenRows = normalizedTokenRows.filter((r) => isValidExpoPushToken(r.normalizedToken))
      const malformedTokenRows = normalizedTokenRows.filter((r) => !isValidExpoPushToken(r.normalizedToken))
      const malformedOwners = new Set(malformedTokenRows.map((r) => r.profile_id))
      if (malformedTokenRows.length > 0) {
        const malformedTokens = malformedTokenRows
          .map((r) => r.rawToken)
          .filter((token): token is string => typeof token === 'string')
        if (malformedTokens.length > 0) {
          // push_tokens has no last_failed_at column in production; writing one
          // made this update (and the old dead-token prune) fail on every call.
          const { error: disableMalformedErr } = await supabaseAdmin
            .from('push_tokens')
            .update({ enabled: false })
            .in('token', malformedTokens)
          if (disableMalformedErr) {
            console.error('[process-notification] failed to disable malformed tokens', disableMalformedErr)
          }
        }
      }

      // Positionally aligned: tokensList[i] belongs to tokenOwners[i]. Kept as
      // parallel arrays (not objects) because createMessages/extractInvalidTokens
      // already index by position.
      const tokensList = validTokenRows.map((r) => r.normalizedToken)
      const tokenOwners = validTokenRows.map((r) => r.profile_id)

      // A recipient who wanted a push but has zero deliverable tokens is a
      // delivery failure for THEM specifically, whether or not other recipients
      // on the same outbox row have deliverable devices.
      const recipientsWithToken = new Set(tokenOwners)
      const recipientsWithoutToken = pushRecipients.filter((userId) => !recipientsWithToken.has(userId))
      if (recipientsWithoutToken.length > 0) {
        // Absence of a deliverable token is otherwise indistinguishable from a
        // healthy send; the warning (and the notification_failed events below)
        // are the only signal that a delivery gap exists.
        console.warn(
          '[process-notification] some push recipients have no deliverable token',
          buildZeroTokenWarning({ notificationId: id, notificationType, pushRecipients: recipientsWithoutToken })
        )
        for (const userId of recipientsWithoutToken) {
          // A user whose only token was malformed gets a distinct reason so the
          // failure is diagnosable rather than an opaque "no token".
          const reason = malformedOwners.has(userId) ? 'invalid_token_format' : 'no_deliverable_token'
          markOutcome(userId, { status: 'failed', reason, code: null, message: null })
        }
      }

      // Build Expo messages, keeping them positionally aligned with tokensList so
      // we can map Expo error tickets back to the originating token (and, via
      // tokenOwners, the originating recipient).
      const messages = createMessages(tokensList, { title: rows.title || '', body: rows.body || '', data: outboxData, sound: 'default' })

      // Chunk and send directly to Expo Push API
      const chunkSize = 100
      for (let i = 0; i < messages.length; i += chunkSize) {
        const chunk = messages.slice(i, i + chunkSize)
        const chunkTokens = tokensList.slice(i, i + chunkSize)
        const chunkOwners = tokenOwners.slice(i, i + chunkSize)
        try {
          const resp = await fetch('https://exp.host/--/api/v2/push/send', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify(chunk),
          })

          if (!resp.ok) {
            const text = await resp.text().catch(() => '')
            errors.push({ status: resp.status, body: text })
            for (const userId of chunkOwners) {
              markOutcome(userId, { status: 'failed', reason: 'push_send_error', code: `http_${resp.status}`, message: truncateMessage(text) })
            }
            continue
          }

          // Inspect per-message tickets to detect dead tokens for pruning, and
          // to attribute this chunk's actual per-recipient outcome.
          const respBody = await resp.json().catch(() => null)
          const tickets = (respBody as { data?: unknown } | null)?.data
          if (Array.isArray(tickets)) {
            tickets.forEach((ticket: unknown, index: number) => {
              const owner = chunkOwners[index]
              if (!owner) return
              const isError = !!ticket && (ticket as { status?: string }).status === 'error'
              if (!isError) {
                markOutcome(owner, { status: 'sent' })
                const ticketId = (ticket as { id?: unknown } | null)?.id
                if ((emailFallback || messageEmail) && typeof ticketId === 'string' && ticketId && chunkTokens[index]) {
                  receiptRows.push({ ticket_id: ticketId, outbox_id: id, user_id: owner, notification_type: notificationType, token: chunkTokens[index] })
                }
                return
              }
              const { code, message } = describeTicketError(ticket)
              markOutcome(owner, { status: 'failed', reason: 'push_send_error', code, message })
            })
          } else {
            // Unexpected response shape from an otherwise-ok HTTP response:
            // no per-ticket detail to attribute, so treat the chunk as sent
            // rather than silently dropping its recipients from both funnels.
            for (const userId of chunkOwners) markOutcome(userId, { status: 'sent' })
          }
          for (const dead of extractInvalidTokens(chunkTokens, respBody)) {
            invalidTokens.push(dead)
          }

          sent += chunk.length
        } catch (e) {
          errors.push(String(e))
          for (const userId of chunkOwners) {
            markOutcome(userId, { status: 'failed', reason: 'push_send_error', code: 'exception', message: truncateMessage(e) })
          }
        }
      }

      // Remember the accepted tickets so their receipts can be checked. Best
      // effort: losing this write only loses the receipt safety net for this
      // notification, never the push or the ticket-time fallback.
      if (receiptRows.length > 0) {
        const { error: receiptErr } = await supabaseAdmin
          .from('push_receipt_tickets')
          .upsert(receiptRows, { onConflict: 'ticket_id', ignoreDuplicates: true })
        if (receiptErr) console.error('[process-notification] failed to store push receipt tickets (non-fatal)', receiptErr)
      }

      // Delete tokens Expo reported as DeviceNotRegistered. The app re-registers
      // a fresh token on its next foreground, so deleting is safe; retrying a
      // dead token forever is not.
      if (invalidTokens.length > 0) {
        const { error: pruneErr } = await supabaseAdmin
          .from('push_tokens')
          .delete()
          .in('token', invalidTokens)
        if (pruneErr) {
          console.error('[process-notification] failed to delete dead tokens', pruneErr)
        }
      }
    }

    for (const [userId, outcome] of pushOutcome.entries()) {
      if (outcome.status === 'failed') {
        deliveryErrors.push({ user_id: userId, channel: 'push', reason: outcome.reason, code: outcome.code, message: outcome.message })
      }
    }

    // ── Email fallback ────────────────────────────────────────────────────
    // For application (poster) and application_expired / application_closure_digest
    // (hunter) only: when push could not reach the recipient (failed, no
    // token, or push turned off), send ONE email per application (per digest
    // for the digest), respecting both preference tables.
    const fallbackResult = new Map<string, FallbackResult>()
    if (emailFallback) {
      const candidates = selectFallbackCandidates(recipients, pushOutcome, quietHoursBlocked)

      if (candidates.length > 0) {
        const legacyOptOut = await loadLegacyOptOut(supabaseAdmin, notificationType, candidates)
        const fallbackCtx = await loadFallbackContext(supabaseAdmin, notificationType, outboxData)

        for (const userId of candidates) {
          if (!emailRecipients.includes(userId) || legacyOptOut.has(userId)) {
            fallbackResult.set(userId, 'opted_out')
            continue
          }
          const outcome = pushOutcome.get(userId)
          const pushReason = outcome?.status === 'failed' ? outcome.reason : 'push_disabled'
          const sentFallback = await sendFallbackEmail(
            supabaseAdmin,
            { supabaseUrl, serviceRoleKey },
            { userId, notificationType, category, outboxId: id, outboxData, ctx: fallbackCtx, pushReason }
          )
          if (sentFallback.deliveryError) deliveryErrors.push(sentFallback.deliveryError)
          fallbackResult.set(userId, sentFallback.result)
        }
      }
    }

    // ── Messages ──────────────────────────────────────────────────────────
    // Quiet hours hold the push back; without this the message would never be
    // announced at all. Its email waits until they end.
    if (messageEmail) {
      for (const userId of recipients) {
        const outcome = pushOutcome.get(userId)
        if (outcome?.status === 'sent') continue
        if (!emailRecipients.includes(userId)) {
          fallbackResult.set(userId, 'opted_out')
          continue
        }
        const quiet = quietHoursByUser.get(userId)
        const queued = await queueMessageEmail(supabaseAdmin, {
          row: rows,
          data: outboxData,
          userId,
          pushReason: outcome?.status === 'failed' ? outcome.reason : quietHoursBlocked.has(userId) ? 'quiet_hours' : 'push_disabled',
          quietMinutesLeft: quiet ? quietMinutesLeft(quiet.start, quiet.end, quiet.tz, new Date()) : 0,
          now: new Date(),
        })
        fallbackResult.set(userId, queued)
        if (queued === 'failed') deliveryErrors.push({ user_id: userId, channel: 'email', reason: 'message_email_not_queued', code: null, message: null })
      }
    }

    // ── Delivery events ───────────────────────────────────────────────────
    // One outcome per recipient: notification_sent (with
    // notification_delivered_via = push | email | in_app) or
    // notification_failed. A push failure rescued by the email fallback is a
    // delivery, so it is reported as sent-via-email with the push error kept
    // as properties, never as both a failure and a send.
    const baseProps = { notification_type: notificationType, category, bounty_id: outboxData.bountyId ?? null }
    for (const userId of recipients) {
      const outcome = pushOutcome.get(userId)
      const fallback = fallbackResult.get(userId)
      if (outcome?.status === 'sent') {
        posthogEvents.push({
          event: 'notification_sent',
          distinct_id: userId,
          properties: { ...baseProps, channel: 'push', notification_delivered_via: 'push' },
        })
      } else if (fallback === 'sent') {
        posthogEvents.push({
          event: 'notification_sent',
          distinct_id: userId,
          properties: {
            ...baseProps,
            channel: 'email',
            notification_delivered_via: 'email',
            push_failure_reason: outcome?.status === 'failed' ? outcome.reason : 'push_disabled',
            provider_error_code: outcome?.status === 'failed' ? outcome.code : null,
            provider_error_message: outcome?.status === 'failed' ? outcome.message : null,
          },
        })
      } else if (fallback === 'queued') {
        // Reported once the waiting email is sent, or turns out not to be needed.
      } else if (outcome?.status === 'failed') {
        posthogEvents.push({
          event: 'notification_failed',
          distinct_id: userId,
          properties: {
            ...baseProps,
            reason: outcome.reason,
            // The Expo/APNs/FCM code and message (or HTTP status / exception),
            // so a push_send_error is nameable instead of opaque.
            provider_error_code: outcome.code,
            provider_error_message: outcome.message,
            email_fallback: emailFallback || messageEmail ? (fallback ?? 'not_attempted') : 'not_applicable',
          },
        })
      } else if (inAppInserted && inAppRecipients.includes(userId)) {
        // Push was intentionally not attempted (channel off / quiet hours) and
        // no email went out; the bell entry is this recipient's delivery.
        posthogEvents.push({
          event: 'notification_sent',
          distinct_id: userId,
          properties: { ...baseProps, channel: 'in_app', notification_delivered_via: 'in_app' },
        })
      }
    }

    schedulePostHogCapture(posthogEvents)

    const attempts = (rows.attempts || 0) + 1
    const deliveryErrorsValue = deliveryErrors.length > 0 ? deliveryErrors : null
    if (errors.length > 0) {
      await supabaseAdmin.from('notifications_outbox').update({ status: 'failed', last_error: JSON.stringify(errors), attempts, delivery_errors: deliveryErrorsValue }).eq('id', id).eq('status', 'processing')
      return jsonResponse({ ok: false, sent, errors, prunedTokens: invalidTokens.length }, 500)
    }

    await supabaseAdmin.from('notifications_outbox').update({ status: 'sent', attempts, delivery_errors: deliveryErrorsValue }).eq('id', id).eq('status', 'processing')

    return jsonResponse({
      ok: true,
      sent,
      inApp: inAppRecipients.length,
      prunedTokens: invalidTokens.length,
      emailFallbacks: [...fallbackResult.values()].filter((r) => r === 'sent').length,
    })
  } catch (error) {
    console.error('[process-notification] error', error)
    // Best-effort: persist the failure reason on the outbox row so the cause is
    // diagnosable in the DB instead of being lost as an opaque 500. Marks the row
    // 'failed' and bumps attempts, consistent with the Expo-delivery error path,
    // rather than leaving it stuck in 'pending' with no last_error.
    if (supabaseAdmin && outboxId) {
      try {
        if (targetingOutbox) {
          if (targetingAttemptId) {
            await supabaseAdmin.rpc('fn_finish_bounty_targeting_outbox', {
              p_outbox_id: outboxId, p_attempt_id: targetingAttemptId,
            })
          }
          return jsonResponse({ error: String(error) }, 500)
        }
        const { error: markFailedErr } = await supabaseAdmin
          .from('notifications_outbox')
          .update({ status: 'failed', last_error: String(error), attempts: outboxAttempts + 1 })
          .eq('id', outboxId)
          .eq('status', 'processing')
        if (markFailedErr) {
          console.error('[process-notification] failed to record error on outbox row', markFailedErr)
        }
      } catch (updateErr) {
        console.error('[process-notification] failed to record error on outbox row (exception)', updateErr)
      }
    }
    return jsonResponse({ error: String(error) }, 500)
  }
})
