// Supabase Edge Function: calls-webhook
//
// Twilio's side of a Bounty call (see 20261201120000_poster_hunter_calls.sql
// for the whole flow). Every request must carry a valid X-Twilio-Signature,
// computed over CALLS_WEBHOOK_BASE_URL + this request's query string; there
// is no user JWT (config.toml: verify_jwt = false).
//
// Steps (?step=):
//   voice         The Bounty number's Voice URL. A person's phone dialed in:
//                 claim their session, say who they're calling, ring the
//                 other person from the Bounty number.
//   screen        The recipient answered: "Bounty call from Sam about <job>.
//                 Press 1 to talk."
//   screen_result Their key press. 1 = connected; anything else = declined.
//   dial_done     The <Dial> ended: completed / missed / declined / failed.
//   status        The Bounty number's status callback: the caller's own leg
//                 ended (hung up before an answer = canceled).
//
// Secrets: TWILIO_AUTH_TOKEN, CALLS_WEBHOOK_BASE_URL, TWILIO_CALLS_NUMBER,
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Optional: POSTHOG_PROJECT_API_KEY.
// Nothing here logs a phone number.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  afterDialSpeech,
  callEventFor,
  formToParams,
  isUuid,
  isValidTwilioSignature,
  normalizeUsPhone,
  parseWebhookStep,
  planDialOutcome,
  planInboundStatus,
  planScreenResult,
  refusalSpeech,
  spokenJobTitle,
  spokenName,
  stableEventUuid,
  twimlConnect,
  twimlEmpty,
  twimlHangup,
  twimlSayAndHangup,
  twimlScreen,
  webhookUrl,
  type CallChange,
} from '../_shared/calls-core.ts'
import { capture } from '../_shared/posthog-capture.ts'

const XML = { 'Content-Type': 'text/xml; charset=utf-8' }
const xml = (body: string, status = 200) => new Response(body, { status, headers: XML })

async function track(change: CallChange | null | undefined) {
  const e = change ? callEventFor(change) : null
  if (!e) return
  const uuid = await stableEventUuid(`${change!.session_id}:${e.event}`)
  capture(e.distinctId, e.event, { ...e.properties, platform: 'server', source: 'calls' }, { uuid })
}

async function rpc(db: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<any> {
  const { data, error } = await db.rpc(fn, args)
  if (error) throw new Error(`${fn}: ${error.message}`)
  return data
}

async function sessionFacts(db: SupabaseClient, sessionId: string) {
  const { data } = await db
    .from('call_sessions')
    .select('id, status, caller_id, recipient_id, bounty_id')
    .eq('id', sessionId)
    .maybeSingle()
  if (!data) return null
  const [{ data: people }, { data: job }] = await Promise.all([
    db.from('profiles').select('id, username').in('id', [data.caller_id, data.recipient_id].filter(Boolean)),
    db.from('bounties').select('title').eq('id', data.bounty_id).maybeSingle(),
  ])
  const nameOf = (id: string | null) => (people ?? []).find((p: any) => p.id === id)?.username ?? null
  return {
    ...data,
    callerName: spokenName(nameOf(data.caller_id), 'Someone'),
    recipientName: spokenName(nameOf(data.recipient_id), 'They'),
    jobTitle: spokenJobTitle(job?.title ?? null),
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  const authToken = Deno.env.get('TWILIO_AUTH_TOKEN')
  const base = Deno.env.get('CALLS_WEBHOOK_BASE_URL')
  const bountyNumber = Deno.env.get('TWILIO_CALLS_NUMBER')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!authToken || !base || !bountyNumber || !supabaseUrl || !serviceKey) {
    console.error('[calls-webhook] missing configuration')
    return xml(twimlSayAndHangup(refusalSpeech('calls_paused')), 200)
  }

  const reqUrl = new URL(req.url)
  // Twilio signs the URL it requested: our public base + this query string.
  const signedUrl = `${base.replace(/\/+$/, '')}${reqUrl.search}`
  const params = formToParams(await req.text())
  const valid = await isValidTwilioSignature(authToken, signedUrl, params, req.headers.get('X-Twilio-Signature'))
  if (!valid) {
    console.warn('[calls-webhook] rejected: bad signature', { step: reqUrl.searchParams.get('step') })
    return new Response('Forbidden', { status: 403 })
  }

  const step = parseWebhookStep(reqUrl.searchParams.get('step'))
  const sid = reqUrl.searchParams.get('sid')
  const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })

  try {
    switch (step) {
      case 'voice': {
        const from = normalizeUsPhone(params.From)
        if (!from || !params.CallSid) return xml(twimlSayAndHangup(refusalSpeech('unknown_number')))
        const claim = await rpc(db, 'fn_call_claim_inbound', { p_from_e164: from, p_call_sid: params.CallSid })
        // A call back from the phone's recent calls starts its session here,
        // not in the app, so it gets its call_initiated here too.
        if (claim?.ok && claim.changed && claim.entry_point === 'phone_callback') await track({ ...claim, status: 'dialing' })
        if (claim?.changed) await track({ ...claim, status: claim.ok ? 'ringing' : claim.status })
        if (!claim?.ok) {
          return xml(twimlSayAndHangup(refusalSpeech(claim?.reason, spokenName(claim?.recipient_name, 'They'))))
        }
        return xml(
          twimlConnect({
            recipientName: spokenName(claim.recipient_name, 'them'),
            jobTitle: spokenJobTitle(claim.job_title),
            recipientPhone: claim.recipient_phone,
            bountyNumber,
            screenUrl: webhookUrl(base, 'screen', claim.session_id),
            dialDoneUrl: webhookUrl(base, 'dial_done', claim.session_id),
          }),
        )
      }

      case 'screen': {
        if (!isUuid(sid)) return xml(twimlHangup())
        const facts = await sessionFacts(db, sid)
        if (!facts || facts.status !== 'ringing') return xml(twimlHangup())
        return xml(twimlScreen({
          callerName: facts.callerName,
          jobTitle: facts.jobTitle,
          resultUrl: webhookUrl(base, 'screen_result', sid),
        }))
      }

      case 'screen_result': {
        if (!isUuid(sid)) return xml(twimlHangup())
        const plan = planScreenResult(params.Digits)
        const leg = params.CallSid ?? 'leg'
        if (plan.connect) {
          const res = await rpc(db, 'fn_call_apply_event', {
            p_session_id: sid, p_event_key: `screen:${leg}:1`, p_status: 'connected',
            p_ended_reason: null, p_duration: null, p_dial_call_id: params.CallSid ?? null,
          })
          await track(res)
          // Still ringing means the caller hung up in the meantime: don't join.
          if (res?.status !== 'connected') return xml(twimlSayAndHangup('This call has ended. Goodbye.'))
          return xml(twimlEmpty()) // an empty response joins the two calls
        }
        if (plan.end) {
          const res = await rpc(db, 'fn_call_apply_event', {
            p_session_id: sid, p_event_key: `screen:${leg}:${params.Digits ?? ''}`, p_status: plan.end.status,
            p_ended_reason: plan.end.endedReason, p_duration: null, p_dial_call_id: params.CallSid ?? null,
          })
          await track(res)
          return xml(twimlSayAndHangup("OK. We'll let them know you can't talk right now. Goodbye."))
        }
        return xml(twimlSayAndHangup('Goodbye.'))
      }

      case 'dial_done': {
        if (!isUuid(sid)) return xml(twimlHangup())
        const plan = planDialOutcome(params.DialCallStatus)
        const duration = Number.parseInt(params.DialCallDuration ?? '', 10)
        const res = await rpc(db, 'fn_call_apply_event', {
          p_session_id: sid,
          p_event_key: `dial:${params.CallSid ?? ''}:${params.DialCallStatus ?? ''}`,
          p_status: plan.status,
          p_ended_reason: plan.endedReason,
          p_duration: Number.isFinite(duration) ? duration : null,
          p_dial_call_id: params.DialCallSid ?? null,
        })
        await track(res)
        const finalStatus: string = res?.status ?? plan.status
        const facts = finalStatus === 'completed' ? null : await sessionFacts(db, sid)
        const speech = afterDialSpeech(finalStatus, facts?.recipientName ?? 'They')
        return xml(speech ? twimlSayAndHangup(speech) : twimlHangup())
      }

      case 'status': {
        const plan = planInboundStatus(params.CallStatus)
        if (!plan || !params.CallSid) return xml(twimlEmpty())
        const { data: row } = await db
          .from('call_sessions')
          .select('id')
          .eq('provider_call_id', params.CallSid)
          .maybeSingle()
        if (!row) return xml(twimlEmpty())
        const res = await rpc(db, 'fn_call_apply_event', {
          p_session_id: row.id,
          p_event_key: `status:${params.CallSid}:${params.CallStatus}`,
          p_status: plan.status,
          p_ended_reason: plan.endedReason,
          p_duration: null,
          p_dial_call_id: null,
        })
        await track(res)
        return xml(twimlEmpty())
      }

      default:
        return new Response('Unknown step', { status: 400 })
    }
  } catch (err) {
    // The caller hears a plain sorry; the error is logged without numbers.
    console.error('[calls-webhook] step failed', { step, sid, error: (err as Error).message })
    return xml(twimlSayAndHangup(refusalSpeech(null)))
  }
})
