// Supabase Edge Function: support-reply-webhook
//
// PostHog does not tell a widget customer that the team replied: its
// notifications are for the team. A person who wrote from the app would only
// find the answer by reopening Help & Support. This function closes that gap.
//
// A PostHog Workflow (Support trigger "Ticket message sent – team reply",
// event $conversation_message_sent) POSTs here with the ticket id, message id
// and message text. The function:
//   1. finds the ticket in public.support_tickets (only tickets opened from the
//      app or the website are there; email/Slack/GitHub tickets are answered
//      on their own channel and are skipped);
//   2. claims the message id on the row, so a retried webhook notifies once;
//   3. signed-in owner: queues a 'support_reply' notification (push + in-app
//      row, through process-notification) that opens the conversation;
//   4. emails the owner (account email, or the email a guest gave) the reply,
//      at most once per ticket per 30 minutes.
//
// Auth: header X-Support-Webhook-Secret must equal SUPPORT_WEBHOOK_SECRET
// (set the same value in the workflow's HTTP step). Fail-closed when unset.
// config.toml: verify_jwt = false (PostHog cannot present a Supabase JWT).
//
// The workflow body (see docs/support/POSTHOG_SUPPORT.md):
//   { "ticket_id": "{event.properties.ticket_id}",
//     "message_id": "{event.properties.message_id}",
//     "message_content": "{event.properties.message_content}",
//     "author_type": "{event.properties.author_type}" }

declare const Deno: any

// @ts-ignore: runtime URL import for the Deno edge runtime.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { buildNoticeSend, isDesignV2Enabled } from '../_shared/email-design-v2.ts'
import { capture } from '../_shared/posthog-capture.ts'
import { constantTimeEqual, escapeHtml, isTeamReply, parseReplyWebhook } from '../_shared/posthog-support-logic.ts'

const EMAIL_COOLDOWN_MS = 30 * 60_000
const TEMPLATE_REJECTED = new Set([400, 403, 404, 422])

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const secret = Deno.env.get('SUPPORT_WEBHOOK_SECRET')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!secret || !supabaseUrl || !serviceKey) {
    console.error('[support-reply-webhook] missing SUPPORT_WEBHOOK_SECRET / SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY')
    return json({ error: 'Not configured' }, 503)
  }
  if (!constantTimeEqual(req.headers.get('x-support-webhook-secret') ?? '', secret)) {
    return json({ error: 'Unauthorized' }, 401)
  }

  const input = parseReplyWebhook(await req.json().catch(() => null))
  if (!input) return json({ error: 'Invalid payload' }, 400)
  if (!isTeamReply(input.authorType)) return json({ ok: true, skipped: 'not_team_reply' })

  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })

  const { data: ticket, error: loadError } = await admin
    .from('support_tickets')
    .select('id, user_id, guest_email, channel, team_reply_count, last_reply_emailed_at, last_notified_message_id')
    .eq('posthog_ticket_id', input.ticketId)
    .maybeSingle()
  if (loadError) {
    console.error('[support-reply-webhook] ticket lookup failed', loadError.message)
    return json({ error: 'Lookup failed' }, 500) // PostHog retries
  }
  if (!ticket) return json({ ok: true, skipped: 'unknown_ticket' })
  if (ticket.last_notified_message_id === input.messageId) return json({ ok: true, skipped: 'duplicate' })

  const now = new Date()
  const emailDue = !ticket.last_reply_emailed_at || now.getTime() - Date.parse(ticket.last_reply_emailed_at) >= EMAIL_COOLDOWN_MS

  // Claim this message. Two deliveries of the same message race here; only
  // the one whose update matches a row goes on to notify.
  const { data: claimed, error: claimError } = await admin
    .from('support_tickets')
    .update({
      last_notified_message_id: input.messageId,
      last_team_reply_at: now.toISOString(),
      team_reply_count: (ticket.team_reply_count ?? 0) + 1,
      updated_at: now.toISOString(),
      ...(emailDue ? { last_reply_emailed_at: now.toISOString() } : {}),
    })
    .eq('id', ticket.id)
    .or(`last_notified_message_id.is.null,last_notified_message_id.neq.${input.messageId}`)
    .select('id')
  if (claimError) {
    console.error('[support-reply-webhook] claim failed', claimError.message)
    return json({ error: 'Claim failed' }, 500)
  }
  if (!claimed || claimed.length === 0) return json({ ok: true, skipped: 'duplicate' })

  const title = 'Bounty support replied'
  const body = input.preview || 'You have a new reply from the Bounty team.'

  // 3. push + in-app row, for a signed-in owner.
  let queued = false
  if (ticket.user_id) {
    const { error: outboxError } = await admin.from('notifications_outbox').insert({
      recipients: [ticket.user_id],
      title,
      body,
      data: { type: 'support_reply', ticketId: input.ticketId, messageId: input.messageId },
      status: 'pending',
    })
    if (outboxError) console.error('[support-reply-webhook] outbox insert failed', outboxError.message)
    else queued = true
  }

  // 4. email.
  let emailed = false
  if (emailDue) {
    let to: string | null = ticket.guest_email ?? null
    if (ticket.user_id) {
      const { data: u } = await admin.auth.admin.getUserById(ticket.user_id)
      to = u?.user?.email ?? null
    }
    if (to) emailed = await sendReplyEmail(to, body, ticket.channel === 'web')
  }

  // The team's reply reached the customer's channels. PostHog's own
  // $conversation_message_sent says it was written; this says it was delivered.
  capture(ticket.user_id ?? `support-ticket:${input.ticketId}`, 'support_message_received', {
    source: 'support-reply-webhook',
    platform: 'server',
    ticket_id: input.ticketId,
    push_queued: queued,
    emailed,
    guest: !ticket.user_id,
    channel: ticket.channel,
  })
  return json({ ok: true, queued, emailed })
})

async function sendReplyEmail(to: string, preview: string, fromWeb: boolean): Promise<boolean> {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  if (!resendKey) {
    console.error('[support-reply-webhook] RESEND_API_KEY missing; reply email skipped')
    return false
  }
  const from = Deno.env.get('NOTIFICATION_FROM_EMAIL') || 'Bounty <notifications@bountyfinder.app>'
  const replyTo = Deno.env.get('SUPPORT_TO_EMAIL') || 'support@bountyfinder.app'
  const where = fromWeb
    ? 'Read the whole conversation and reply in the Bounty app under Help & Support, or send us another message from bountyfinder.net.'
    : 'Read the whole conversation and reply in the Bounty app under Help & Support.'
  const text = `${preview}\n\n${where}`
  const subject = 'Bounty support replied to your message'

  const inline = () =>
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        reply_to: replyTo,
        subject,
        text,
        html: `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:600px;padding:16px;color:#121A15;">
  <h2 style="margin:0 0 12px;font-size:18px;">Bounty support replied</h2>
  <p style="margin:0 0 16px;font-size:15px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(preview)}</p>
  <p style="margin:0;font-size:14px;line-height:1.5;color:#4B5563;">${escapeHtml(where)}</p>
</div>`,
      }),
    })

  try {
    let resp: Response
    if (isDesignV2Enabled(Deno.env.get('EMAIL_DESIGN_V2'))) {
      const notice = buildNoticeSend({
        type: 'support_reply',
        category: 'messages',
        title: 'Bounty support replied',
        body: text,
        cta: null,
        helpUrl: null,
        postal: Deno.env.get('NOTIFICATION_POSTAL_ADDRESS') || '',
      })
      resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, template: { id: notice.id, variables: notice.variables } }),
      })
      if (!resp.ok && TEMPLATE_REJECTED.has(resp.status)) resp = await inline()
    } else {
      resp = await inline()
    }
    if (!resp.ok) {
      console.error('[support-reply-webhook] Resend error', resp.status, (await resp.text().catch(() => '')).slice(0, 200))
      return false
    }
    return true
  } catch (e) {
    console.error('[support-reply-webhook] email failed', (e as Error)?.message)
    return false
  }
}
