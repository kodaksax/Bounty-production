// Supabase Edge Function: support-conversations
//
// The app's support chat with the Bounty team, backed by PostHog Support
// (Conversations). One POST endpoint; `action` picks what to do:
//   status    { }                              -> { available, mode, unread_count }
//   tickets   { }                              -> { tickets: [...] }
//   messages  { ticket_id, after? }            -> { status, messages, has_more, unread_count }
//   send      { message, ticket_id?, entry_point?, bounty_id?, platform?,
//               app_version?, environment?, session_id?, guest_email?, guest_name? }
//                                              -> { ticket_id, message_id, status, created_at, new_ticket }
//   read      { ticket_id }                    -> { unread_count }
//
// WHO IS ASKING
//   - Authorization: Bearer <Supabase access token>: a signed-in person. The
//     function verifies the token, then speaks to PostHog as that person with
//     identity_distinct_id = their user id and identity_hash =
//     HMAC-SHA256(POSTHOG_SUPPORT_IDENTITY_SECRET, user id). Their tickets
//     follow them to every device; nobody else's are reachable. An invalid
//     token is a 401, never a silent fall back to guest.
//   - No Authorization: a guest (e.g. someone who cannot sign in). The body
//     must carry guest_session_id, a random UUID the device generated and
//     keeps in secure storage; PostHog scopes tickets to it. A new guest
//     ticket needs an email so the team can answer.
//
// AVAILABILITY
//   `available` is false until all of these hold: Support is enabled in
//   PostHog (remote config), the conversations token is readable, and
//   POSTHOG_SUPPORT_IDENTITY_SECRET is set. The app then shows the older
//   email form (contact-support), so removing the secret is the kill switch.
//
// Auth is done here (config.toml verify_jwt = false) because guests have no
// JWT and the browser preflight carries none.

declare const Deno: any

// @ts-ignore: runtime URL import for the Deno edge runtime.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  buildContextFooter,
  deriveRole,
  isUuid,
  normalizeAfter,
  normalizeEmail,
  normalizeEntryPoint,
  normalizeMessage,
  normalizeTicketId,
  sha256Hex,
  shortToken,
  MAX_NAME_LENGTH,
  type BountyContext,
  type TicketContext,
} from '../_shared/posthog-support-logic.ts'
import {
  getConversationsConfig,
  getMessages,
  identityFor,
  isIdentityConfigured,
  listTickets,
  markRead,
  sendMessage,
  SupportUpstreamError,
  type SupportAuth,
} from '../_shared/posthog-support.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-request-id',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

function fail(status: number, code: string, error: string) {
  return json({ ok: false, code, error }, status)
}

// Per window, counted in support_rate_events. Reads are not limited here
// (the app polls an open conversation every 15s); PostHog limits them itself.
const LIMITS = {
  identityMessages: { max: 20, windowMs: 10 * 60_000 },
  identityNewTickets: { max: 5, windowMs: 60 * 60_000 },
  guestMessages: { max: 10, windowMs: 10 * 60_000 },
  guestNewTickets: { max: 3, windowMs: 60 * 60_000 },
  ipMessages: { max: 30, windowMs: 10 * 60_000 },
  ipNewTickets: { max: 10, windowMs: 60 * 60_000 },
}

// The other functions here pass the client untyped too; the generic default does not match createClient()'s.
type Admin = any

/** Reserve a slot, then count; over the limit releases the slot. Fails closed. */
async function takeSlot(admin: Admin, bucket: string, limit: { max: number; windowMs: number }): Promise<'ok' | 'limited' | 'error'> {
  const { data: row, error } = await admin.from('support_rate_events').insert({ bucket }).select('id').single()
  if (error || !row) {
    console.error('[support-conversations] rate slot insert failed', error?.message)
    return 'error'
  }
  const since = new Date(Date.now() - limit.windowMs).toISOString()
  const { count, error: countError } = await admin
    .from('support_rate_events')
    .select('id', { count: 'exact', head: true })
    .eq('bucket', bucket)
    .gte('created_at', since)
  if (countError || count === null) {
    console.error('[support-conversations] rate count failed', countError?.message)
    await admin.from('support_rate_events').delete().eq('id', row.id)
    return 'error'
  }
  if (count > limit.max) {
    await admin.from('support_rate_events').delete().eq('id', row.id)
    return 'limited'
  }
  return 'ok'
}

function clientIp(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for') ?? ''
  return fwd.split(',')[0].trim() || req.headers.get('cf-connecting-ip') || 'unknown'
}

interface Caller {
  auth: SupportAuth
  userId: string | null
  email: string | null
  name: string | null
  /** Rate-limit bucket prefix: u:<user id> or g:<session hash>. */
  bucket: string
  guestSessionHash: string | null
  primaryRole: unknown
}

async function loadBountyContext(admin: Admin, bountyId: string, userId: string): Promise<BountyContext | null> {
  const { data: b } = await admin
    .from('bounties')
    .select('id, title, status, user_id, poster_id, accepted_by')
    .eq('id', bountyId)
    .maybeSingle()
  if (!b) return null
  const poster = (b.poster_id ?? b.user_id) as string | null
  let relation: BountyContext['relation'] | null = null
  if (poster === userId) relation = 'poster'
  else if (b.accepted_by === userId) relation = 'hunter'
  else {
    const { count } = await admin
      .from('bounty_requests')
      .select('bounty_id', { count: 'exact', head: true })
      .eq('bounty_id', bountyId)
      .eq('hunter_id', userId)
    if ((count ?? 0) > 0) relation = 'applicant'
  }
  // A job the person has no part in is not attached: the context line would
  // otherwise let anyone label a ticket with someone else's job.
  if (!relation) return null
  const { data: disputes } = await admin.from('bounty_disputes').select('status').eq('bounty_id', bountyId)
  const disputeOpen = (disputes ?? []).some((d: { status: string | null }) => {
    const s = (d.status ?? '').toLowerCase()
    return !s.startsWith('resolved') && !['closed', 'withdrawn', 'cancelled', 'canceled'].includes(s)
  })
  return { id: b.id as string, title: (b.title as string | null) ?? null, status: (b.status as string | null) ?? null, relation, disputeOpen }
}

async function loadRole(admin: Admin, userId: string, primaryRole: unknown) {
  const [{ count: posted }, { count: hired }] = await Promise.all([
    admin.from('bounties').select('id', { count: 'exact', head: true }).or(`poster_id.eq.${userId},user_id.eq.${userId}`).limit(1),
    admin.from('bounties').select('id', { count: 'exact', head: true }).eq('accepted_by', userId).limit(1),
  ])
  return deriveRole(primaryRole, (posted ?? 0) > 0, (hired ?? 0) > 0)
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Method not allowed')

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceKey) {
    console.error('[support-conversations] missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY')
    return fail(500, 'server_misconfigured', 'Support chat is unavailable right now.')
  }
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'invalid_input', 'Invalid request body')
  const action = typeof body.action === 'string' ? body.action : ''

  // ── availability ──────────────────────────────────────────────────────
  const config = await getConversationsConfig()
  const available = config.enabled && Boolean(config.token) && isIdentityConfigured()
  if (!available) {
    if (action === 'status') return json({ ok: true, available: false })
    return fail(503, 'support_unavailable', 'Support chat is unavailable right now.')
  }
  const token = config.token as string

  // ── caller ────────────────────────────────────────────────────────────
  let caller: Caller
  const authHeader = req.headers.get('Authorization') ?? ''
  if (authHeader.startsWith('Bearer ')) {
    const { data: { user }, error } = await admin.auth.getUser(authHeader.slice(7))
    if (error || !user) return fail(401, 'unauthorized', 'Please sign in again to message support.')
    const auth = await identityFor(user.id)
    if (!auth) return fail(503, 'support_unavailable', 'Support chat is unavailable right now.')
    const { data: profile } = await admin
      .from('profiles')
      .select('username, display_name, full_name, primary_role')
      .eq('id', user.id)
      .maybeSingle()
    const name = ((profile?.display_name || profile?.full_name || profile?.username || '') as string).slice(0, MAX_NAME_LENGTH) || null
    caller = { auth, userId: user.id, email: user.email ?? null, name, bucket: `u:${user.id}`, guestSessionHash: null, primaryRole: profile?.primary_role ?? null }
  } else {
    if (!isUuid(body.guest_session_id)) return fail(400, 'invalid_input', 'Missing guest session.')
    const sessionId = (body.guest_session_id as string).toLowerCase()
    const hash = await sha256Hex(sessionId)
    // The device's PostHog anonymous id, when it sent one, so the ticket joins
    // that visitor's events; otherwise the session id stands in.
    const distinctId = isUuid(body.posthog_distinct_id) ? (body.posthog_distinct_id as string) : sessionId
    caller = { auth: { kind: 'guest', sessionId, distinctId }, userId: null, email: null, name: null, bucket: `g:${hash.slice(0, 32)}`, guestSessionHash: hash, primaryRole: null }
  }

  try {
    // ── status ──────────────────────────────────────────────────────────
    if (action === 'status') {
      const { tickets } = await listTickets(token, caller.auth, { limit: 50 })
      const unread = tickets.reduce((n, t) => n + (t.unread_count || 0), 0)
      return json({ ok: true, available: true, mode: caller.auth.kind, unread_count: unread, ticket_count: tickets.length })
    }

    // ── tickets ─────────────────────────────────────────────────────────
    if (action === 'tickets') {
      const { tickets, count } = await listTickets(token, caller.auth, { limit: 50 })
      return json({ ok: true, count, tickets })
    }

    // ── messages ────────────────────────────────────────────────────────
    if (action === 'messages') {
      const ticketId = normalizeTicketId(body.ticket_id)
      if (!ticketId) return fail(400, 'invalid_input', 'Missing conversation.')
      const r = await getMessages(token, caller.auth, ticketId, normalizeAfter(body.after))
      return json({ ok: true, status: r.status, messages: r.messages, has_more: r.hasMore, unread_count: r.unreadCount })
    }

    // ── read ────────────────────────────────────────────────────────────
    if (action === 'read') {
      const ticketId = normalizeTicketId(body.ticket_id)
      if (!ticketId) return fail(400, 'invalid_input', 'Missing conversation.')
      const r = await markRead(token, caller.auth, ticketId)
      if (caller.userId) {
        // The bell row for this ticket's replies is read too.
        await admin
          .from('notifications')
          .update({ read: true })
          .eq('user_id', caller.userId)
          .eq('type', 'support_reply')
          .eq('read', false)
          .contains('data', { ticketId })
      }
      return json({ ok: true, unread_count: r.unreadCount })
    }

    // ── send ────────────────────────────────────────────────────────────
    if (action === 'send') {
      const { message, error: messageError } = normalizeMessage(body.message)
      if (!message) return fail(400, 'invalid_input', messageError ?? 'Please write a message.')
      const existingTicketId = body.ticket_id == null ? null : normalizeTicketId(body.ticket_id)
      if (body.ticket_id != null && !existingTicketId) return fail(400, 'invalid_input', 'Missing conversation.')
      const isNew = !existingTicketId

      let traits = { name: caller.name, email: caller.email }
      if (caller.auth.kind === 'guest') {
        const email = normalizeEmail(body.guest_email)
        if (isNew && !email) return fail(400, 'email_required', 'Please add an email so we can reply.')
        const name = typeof body.guest_name === 'string' ? body.guest_name.trim().slice(0, MAX_NAME_LENGTH) || null : null
        traits = { name, email }
      }

      // Rate limits: the account or device, and for guests the network too.
      const ipHash = (await sha256Hex(clientIp(req))).slice(0, 32)
      const checks: Array<[string, { max: number; windowMs: number }]> =
        caller.auth.kind === 'identity'
          ? [[`${caller.bucket}:msg`, LIMITS.identityMessages], ...(isNew ? [[`${caller.bucket}:new`, LIMITS.identityNewTickets] as [string, { max: number; windowMs: number }]] : [])]
          : [
              [`${caller.bucket}:msg`, LIMITS.guestMessages],
              [`ip:${ipHash}:msg`, LIMITS.ipMessages],
              ...(isNew
                ? ([[`${caller.bucket}:new`, LIMITS.guestNewTickets], [`ip:${ipHash}:new`, LIMITS.ipNewTickets]] as Array<[string, { max: number; windowMs: number }]>)
                : []),
            ]
      for (const [bucket, limit] of checks) {
        const r = await takeSlot(admin, bucket, limit)
        if (r === 'limited') return fail(429, 'rate_limited', 'You’ve sent a lot of messages in a short time. Please wait a few minutes and try again.')
        if (r === 'error') return fail(503, 'support_unavailable', 'Support chat is unavailable right now. Please try again shortly.')
      }
      if (Math.random() < 0.02) {
        // Opportunistic prune; nothing reads rows older than an hour.
        await admin.from('support_rate_events').delete().lt('created_at', new Date(Date.now() - 24 * 60 * 60_000).toISOString())
      }

      // Context for a new ticket: shown as one line under the first message
      // and kept in support_tickets for the admin pages.
      const entryPoint = normalizeEntryPoint(body.entry_point)
      const platform = shortToken(body.platform, 16)
      const appVersion = shortToken(body.app_version, 32)
      const environment = shortToken(body.environment, 16)
      let bounty: BountyContext | null = null
      let role: TicketContext['role'] = 'unknown'
      let outgoing = message
      if (isNew) {
        if (caller.userId) {
          if (isUuid(body.bounty_id)) bounty = await loadBountyContext(admin, body.bounty_id as string, caller.userId)
          role = await loadRole(admin, caller.userId, caller.primaryRole)
        }
        outgoing = message + buildContextFooter({ entryPoint, role, platform, appVersion, environment, bounty })
      }

      const sessionId = typeof body.session_id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(body.session_id) ? body.session_id : null
      const sent = await sendMessage(token, caller.auth, {
        message: outgoing,
        ticketId: existingTicketId,
        traits,
        sessionId,
        currentUrl: `bounty-app://support/${entryPoint}${bounty ? `/${bounty.id}` : ''}`,
      })

      const now = new Date().toISOString()
      if (isNew) {
        const { error: insertError } = await admin.from('support_tickets').upsert(
          {
            posthog_ticket_id: sent.ticketId,
            user_id: caller.userId,
            guest_session_hash: caller.guestSessionHash,
            guest_email: caller.auth.kind === 'guest' ? traits.email : null,
            channel: 'app',
            entry_point: entryPoint,
            bounty_id: bounty?.id ?? null,
            bounty_status_at_open: bounty?.status ?? null,
            bounty_relation: bounty?.relation ?? null,
            user_role: role,
            app_platform: platform,
            app_version: appVersion,
            environment,
            status: sent.status,
            last_customer_message_at: now,
          },
          { onConflict: 'posthog_ticket_id', ignoreDuplicates: true }
        )
        // The message is already with the team; a missing row only costs the
        // admin link and the reply notification, so it is logged, not fatal.
        if (insertError) console.error('[support-conversations] support_tickets insert failed', insertError.message)
      } else {
        await admin
          .from('support_tickets')
          .update({ last_customer_message_at: now, status: sent.status, updated_at: now })
          .eq('posthog_ticket_id', sent.ticketId)
      }

      return json({ ok: true, ticket_id: sent.ticketId, message_id: sent.messageId, status: sent.status, created_at: sent.createdAt ?? now, new_ticket: isNew })
    }

    return fail(400, 'invalid_input', 'Unknown action')
  } catch (e) {
    if (e instanceof SupportUpstreamError) return fail(e.status, e.code, e.message)
    console.error('[support-conversations] unhandled', { action, message: (e as Error)?.message })
    return fail(500, 'server_error', 'Something went wrong on our side. Please try again in a moment.')
  }
})
