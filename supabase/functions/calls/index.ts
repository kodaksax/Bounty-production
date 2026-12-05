// Supabase Edge Function: calls
//
// The app's side of a Bounty call (see 20261201120000_poster_hunter_calls.sql).
// Signed-in users only: the function checks the bearer token itself
// (config.toml: verify_jwt = false, same as payments/completion).
//
// POST { action, ... }
//   start        { bountyId, recipientId, entryPoint } -> { ok, sessionId, dialNumber } | { ok: false, reason }
//                The app then opens the phone's dialer on dialNumber (the
//                Bounty number); calls-webhook takes it from there.
//   cancel       { sessionId } -> { ok, status }
//   phone_start  { phone } -> { ok } | { ok: false, reason }   (texts a code via Twilio Verify)
//   phone_check  { phone, code } -> { ok, number } | { ok: false, reason }
//
// Every permission decision is made in SQL (fn_call_start / fn_call_eligibility),
// never from what the app sends: a manipulated request can at most be refused.
//
// Secrets: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SERVICE_SID,
// TWILIO_CALLS_NUMBER, CALLS_ENABLED ('true' to allow new calls),
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Optional: POSTHOG_PROJECT_API_KEY.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { callEventFor, isUuid, normalizeUsPhone, stableEventUuid, type CallChange } from '../_shared/calls-core.ts'
import { capture } from '../_shared/posthog-capture.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

const ENTRY_POINTS = new Set(['thread_header', 'job_page', 'call_sheet', 'call_back'])

async function track(change: CallChange | null | undefined) {
  const e = change ? callEventFor(change) : null
  if (!e) return
  const uuid = await stableEventUuid(`${change!.session_id}:${e.event}`)
  capture(e.distinctId, e.event, { ...e.properties, platform: 'server', source: 'calls' }, { uuid })
}

function twilioAuth(): string | null {
  const sid = Deno.env.get('TWILIO_ACCOUNT_SID')
  const token = Deno.env.get('TWILIO_AUTH_TOKEN')
  return sid && token ? `Basic ${btoa(`${sid}:${token}`)}` : null
}

async function twilioPost(url: string, form: Record<string, string>): Promise<{ status: number; body: any }> {
  const auth = twilioAuth()
  if (!auth) return { status: 503, body: { code: 'not_configured' } }
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(10_000),
  })
  let body: any = null
  try { body = await res.json() } catch { body = null }
  return { status: res.status, body }
}

/** Twilio Verify error codes -> what the app tells the person. */
function verifyReason(status: number, code: unknown): string {
  switch (Number(code)) {
    case 60200: return 'invalid_phone'
    case 60203: return 'too_many_attempts'
    case 60202: return 'too_many_attempts'
    case 60410: return 'blocked'
    case 20404: return 'code_expired'
  }
  if (status === 429) return 'too_many_attempts'
  if (status === 404) return 'code_expired'
  return 'send_failed'
}

async function rpc(db: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<any> {
  const { data, error } = await db.rpc(fn, args)
  if (error) throw new Error(`${fn}: ${error.message}`)
  return data
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ ok: false, reason: 'method_not_allowed' }, 405)

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceKey) return json({ ok: false, reason: 'not_configured' }, 500)
  const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })

  const authHeader = req.headers.get('Authorization') ?? ''
  if (!authHeader.startsWith('Bearer ')) return json({ ok: false, reason: 'not_signed_in' }, 401)
  const { data: { user }, error: authError } = await db.auth.getUser(authHeader.substring(7))
  if (authError || !user) return json({ ok: false, reason: 'not_signed_in' }, 401)

  let body: any
  try { body = await req.json() } catch { return json({ ok: false, reason: 'bad_request' }, 400) }

  try {
    switch (body?.action) {
      case 'start': {
        if (!isUuid(body.bountyId) || !isUuid(body.recipientId)) return json({ ok: false, reason: 'bad_request' }, 400)
        const dialNumber = Deno.env.get('TWILIO_CALLS_NUMBER')
        if (Deno.env.get('CALLS_ENABLED') !== 'true' || !dialNumber) return json({ ok: false, reason: 'calls_paused' })
        const entryPoint = ENTRY_POINTS.has(body.entryPoint) ? body.entryPoint : 'unknown'
        const res = await rpc(db, 'fn_call_start', {
          p_caller_id: user.id, p_bounty_id: body.bountyId, p_recipient_id: body.recipientId, p_entry_point: entryPoint,
        })
        if (!res?.ok) {
          // How often each refusal happens (e.g. how many taps stop at "add
          // your phone"). Ids and enums only.
          capture(user.id, 'call_start_refused', {
            bounty_id: body.bountyId, call_refused_reason: res?.reason ?? 'unknown',
            caller_role: res?.caller_role ?? null, call_entry_point: entryPoint, platform: 'server', source: 'calls',
          })
          return json({ ok: false, reason: res?.reason ?? 'unknown' })
        }
        await track({
          changed: true, status: 'dialing', session_id: res.session_id, bounty_id: body.bountyId,
          caller_id: user.id, recipient_id: body.recipientId, caller_role: res.caller_role, entry_point: res.entry_point,
        })
        return json({ ok: true, sessionId: res.session_id, dialNumber, expiresInSeconds: 120 })
      }

      case 'cancel': {
        if (!isUuid(body.sessionId)) return json({ ok: false, reason: 'bad_request' }, 400)
        const res = await rpc(db, 'fn_call_cancel', { p_session_id: body.sessionId, p_user_id: user.id })
        if (!res?.ok) return json({ ok: false, reason: res?.reason ?? 'not_found' })
        if (res.changed) await track({ ...res, session_id: body.sessionId })
        if (res.provider_call_id) {
          // Ringing or connected: hang up the caller's leg; Twilio's callbacks
          // then end the session (calls-webhook ?step=status / dial_done).
          const sid = Deno.env.get('TWILIO_ACCOUNT_SID')
          const hang = await twilioPost(
            `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${encodeURIComponent(res.provider_call_id)}.json`,
            { Status: 'completed' },
          )
          if (hang.status >= 400) console.warn('[calls] hang up failed', { status: hang.status, code: hang.body?.code })
        }
        return json({ ok: true, status: res.status })
      }

      case 'phone_start': {
        const phone = normalizeUsPhone(body.phone)
        if (!phone) return json({ ok: false, reason: 'invalid_phone' })
        const service = Deno.env.get('TWILIO_VERIFY_SERVICE_SID')
        if (!service) return json({ ok: false, reason: 'calls_paused' })
        // Only someone who could make or take a call now gets a text.
        if (!(await rpc(db, 'fn_call_user_has_callable_job', { p_user_id: user.id }))) {
          return json({ ok: false, reason: 'no_callable_job' })
        }
        const res = await twilioPost(`https://verify.twilio.com/v2/Services/${service}/Verifications`, { To: phone, Channel: 'sms' })
        if (res.status >= 400) return json({ ok: false, reason: verifyReason(res.status, res.body?.code) })
        return json({ ok: true })
      }

      case 'phone_check': {
        const phone = normalizeUsPhone(body.phone)
        const code = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : ''
        if (!phone) return json({ ok: false, reason: 'invalid_phone' })
        if (code.length < 4 || code.length > 10) return json({ ok: false, reason: 'wrong_code' })
        const service = Deno.env.get('TWILIO_VERIFY_SERVICE_SID')
        if (!service) return json({ ok: false, reason: 'calls_paused' })
        const res = await twilioPost(`https://verify.twilio.com/v2/Services/${service}/VerificationCheck`, { To: phone, Code: code })
        if (res.status >= 400) return json({ ok: false, reason: verifyReason(res.status, res.body?.code) })
        if (res.body?.status !== 'approved') return json({ ok: false, reason: 'wrong_code' })
        const number = await rpc(db, 'fn_call_number_upsert', { p_user_id: user.id, p_phone_e164: phone })
        capture(user.id, 'call_phone_verified', { platform: 'server', source: 'calls' })
        return json({ ok: true, number })
      }

      default:
        return json({ ok: false, reason: 'bad_request' }, 400)
    }
  } catch (err) {
    console.error('[calls] failed', { action: body?.action, error: (err as Error).message })
    return json({ ok: false, reason: 'server_error' }, 500)
  }
})
