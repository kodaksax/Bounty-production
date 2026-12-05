// Poster <-> helper calls: the pure parts shared by the `calls` and
// `calls-webhook` edge functions. No Deno, no network, no env: everything here
// is unit-tested from jest (__tests__/unit/calls-core.test.ts).
//
// The call state machine itself lives in SQL (fn_call_start,
// fn_call_claim_inbound, fn_call_apply_event in
// 20261201120000_poster_hunter_calls.sql). This file only translates between
// Twilio's words and ours, builds the spoken TwiML, and names analytics events.

// ─── Phone numbers ──────────────────────────────────────────────────────────

/**
 * A US/Canada number in E.164 (+1XXXXXXXXXX), or null. Accepts what people
 * type: "(202) 555-0101", "202.555.0101", "1 202 555 0101", "+12025550101".
 * Same shape the database CHECK allows (NANP area code and exchange 2-9).
 */
export function normalizeUsPhone(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const digits = input.replace(/\D/g, '')
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
  if (ten.length !== 10) return null
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null
  return `+1${ten}`
}

// ─── Twilio request signatures ──────────────────────────────────────────────

type Subtle = {
  importKey: (...args: any[]) => Promise<any>
  sign: (...args: any[]) => Promise<ArrayBuffer>
  digest: (...args: any[]) => Promise<ArrayBuffer>
}

function defaultSubtle(): Subtle {
  const subtle = (globalThis as any)?.crypto?.subtle
  if (!subtle) throw new Error('WebCrypto is not available')
  return subtle
}

function toBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return typeof btoa === 'function' ? btoa(bin) : (globalThis as any).Buffer.from(bin, 'binary').toString('base64')
}

/**
 * Twilio's X-Twilio-Signature for a form POST: base64(HMAC-SHA1(authToken,
 * url + every POST param as key+value, keys sorted)). `url` is the full URL
 * Twilio requested, query string included.
 */
export async function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  subtle: Subtle = defaultSubtle(),
): Promise<string> {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('')
  const enc = new TextEncoder()
  const key = await subtle.importKey('raw', enc.encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const sig = await subtle.sign('HMAC', key, enc.encode(data))
  return toBase64(new Uint8Array(sig))
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** Fails closed: a missing token, URL or header is never valid. */
export async function isValidTwilioSignature(
  authToken: string | null | undefined,
  url: string | null | undefined,
  params: Record<string, string>,
  signature: string | null | undefined,
  subtle?: Subtle,
): Promise<boolean> {
  if (!authToken || !url || !signature) return false
  const expected = await computeTwilioSignature(authToken, url, params, subtle)
  return timingSafeEqual(expected, signature)
}

// ─── What we say ────────────────────────────────────────────────────────────

/** A username said aloud: first word, separators as spaces, no digits. */
export function spokenName(username: string | null | undefined, fallback: string): string {
  const first = (username ?? '').trim().split(/\s+/)[0] ?? ''
  const words = first.replace(/[_.\-]+/g, ' ').replace(/[^A-Za-z' ]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!words) return fallback
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** A job title said aloud, short enough to sit inside a sentence. */
export function spokenJobTitle(title: string | null | undefined): string | null {
  const t = (title ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return null
  return t.length > 60 ? `${t.slice(0, 57).trimEnd()}...` : t
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>'

function say(text: string): string {
  return `<Say language="en-US">${xmlEscape(text)}</Say>`
}

export function twimlSayAndHangup(text: string): string {
  return `${HEAD}<Response>${say(text)}<Hangup/></Response>`
}

export function twimlEmpty(): string {
  return `${HEAD}<Response/>`
}

export function twimlHangup(): string {
  return `${HEAD}<Response><Hangup/></Response>`
}

/** Seconds the recipient's phone rings before we call it missed. */
export const RING_TIMEOUT_SECONDS = 25
/** Longest call: matches fn_call_sweep's 65-minute safety net. */
export const CALL_TIME_LIMIT_SECONDS = 3600

/**
 * The caller reached the Bounty number and may be connected: tell them who
 * they're calling, then ring the recipient from the Bounty number. The
 * recipient hears the screen (twimlScreen) before the two are joined.
 */
export function twimlConnect(opts: {
  recipientName: string
  jobTitle: string | null
  recipientPhone: string
  bountyNumber: string
  screenUrl: string
  dialDoneUrl: string
}): string {
  const about = opts.jobTitle ? ` about ${opts.jobTitle}` : ''
  return (
    `${HEAD}<Response>` +
    say(`Connecting you to ${opts.recipientName}${about}. Please hold.`) +
    `<Dial callerId="${xmlEscape(opts.bountyNumber)}" timeout="${RING_TIMEOUT_SECONDS}" timeLimit="${CALL_TIME_LIMIT_SECONDS}"` +
    ` action="${xmlEscape(opts.dialDoneUrl)}" method="POST">` +
    `<Number url="${xmlEscape(opts.screenUrl)}" method="POST">${xmlEscape(opts.recipientPhone)}</Number>` +
    `</Dial></Response>`
  )
}

/**
 * Played to the recipient when they answer, before the two are joined. Only
 * pressing 1 connects, so a voicemail greeting never counts as an answer.
 */
export function twimlScreen(opts: { callerName: string; jobTitle: string | null; resultUrl: string }): string {
  const about = opts.jobTitle ? ` about ${opts.jobTitle}` : ''
  return (
    `${HEAD}<Response>` +
    `<Gather numDigits="1" timeout="8" actionOnEmptyResult="true" action="${xmlEscape(opts.resultUrl)}" method="POST">` +
    say(`This is a Bounty call from ${opts.callerName}${about}. Press 1 to talk.`) +
    '<Pause length="1"/>' +
    say(`Press 1 to talk to ${opts.callerName}.`) +
    `</Gather>` +
    say('Goodbye.') +
    `<Hangup/></Response>`
  )
}

/** What the caller hears when the call can't go through. */
export function refusalSpeech(reason: string | null | undefined, otherName = 'They'): string {
  switch (reason) {
    case 'unknown_number':
      return "Hello, this is Bounty. This phone number isn't set up for Bounty calls. To call someone about a job, open the Bounty app. Goodbye."
    case 'no_pending_call':
      return 'Hello, this is Bounty. To call someone about a job, open the Bounty app and tap Call. Goodbye.'
    case 'busy':
    case 'recipient_busy':
      return `${otherName} is on another call. Please try again in a few minutes. Goodbye.`
    case 'quiet_hours':
      return `${otherName} has quiet hours right now. You can send a message in the Bounty app. Goodbye.`
    case 'too_soon':
    case 'rate_limited':
      return 'Please wait a few minutes before calling again. You can send a message in the Bounty app. Goodbye.'
    case 'recipient_no_phone':
      return `${otherName} can't take calls on Bounty right now. You can send a message in the app. Goodbye.`
    case 'they_are_calling_you':
      return `${otherName} is calling you right now. Please hang up and answer their call. Goodbye.`
    case 'ended':
      return 'This call has ended. Goodbye.'
    case 'calls_paused':
      return 'Bounty calls are not available right now. Please send a message in the app. Goodbye.'
    default:
      return "This call can't go through right now. Please check the job in the Bounty app. Goodbye."
  }
}

/** What the caller hears after the recipient's phone stops ringing. */
export function afterDialSpeech(status: string, otherName: string): string | null {
  switch (status) {
    case 'completed':
      return null
    case 'declined':
      return `${otherName} can't talk right now. You can send a message in the Bounty app. Goodbye.`
    case 'missed':
      return `${otherName} didn't answer. You can send a message in the Bounty app, or try again later. Goodbye.`
    default:
      return "Sorry, the call didn't go through. Please try again later. Goodbye."
  }
}

// ─── Twilio outcomes -> our statuses ────────────────────────────────────────

export type CallEndStatus = 'completed' | 'missed' | 'declined' | 'canceled' | 'failed'
export interface PlannedEnd {
  status: CallEndStatus
  endedReason: string
}

/**
 * The <Dial action> callback (DialCallStatus). 'completed' means the
 * recipient's phone answered; fn_call_apply_event turns it into a missed call
 * ('not_confirmed') unless they pressed 1 first.
 */
export function planDialOutcome(dialCallStatus: string | null | undefined): PlannedEnd {
  switch (dialCallStatus) {
    case 'completed':
      return { status: 'completed', endedReason: 'hung_up' }
    case 'busy':
      return { status: 'declined', endedReason: 'busy' }
    case 'no-answer':
      return { status: 'missed', endedReason: 'no_answer' }
    case 'canceled':
      return { status: 'canceled', endedReason: 'caller_hung_up' }
    default:
      return { status: 'failed', endedReason: 'provider_error' }
  }
}

/**
 * The caller's own leg ended (the number's status callback). Before the
 * recipient answered, that is the caller hanging up; after, the call is over
 * (fn_call_apply_event turns canceled into completed for a connected call).
 * Null for statuses that aren't an end.
 */
export function planInboundStatus(callStatus: string | null | undefined): PlannedEnd | null {
  switch (callStatus) {
    case 'completed':
    case 'canceled':
      return { status: 'canceled', endedReason: 'caller_hung_up' }
    case 'busy':
    case 'no-answer':
    case 'failed':
      return { status: 'failed', endedReason: 'provider_error' }
    default:
      return null
  }
}

/** The recipient's key press during the screen. */
export function planScreenResult(digits: string | null | undefined): { connect: boolean; end: PlannedEnd | null } {
  const d = (digits ?? '').trim()
  if (d === '1') return { connect: true, end: null }
  if (d === '') return { connect: false, end: null } // silence: the leg hangs up; the Dial callback ends the call
  return { connect: false, end: { status: 'declined', endedReason: 'pressed_other' } }
}

// ─── Analytics ──────────────────────────────────────────────────────────────

/** One row of a fn_call_* result, as the edge functions read it. */
export interface CallChange {
  changed?: boolean
  previous?: string | null
  status?: string | null
  ended_reason?: string | null
  duration_seconds?: number | null
  session_id?: string | null
  bounty_id?: string | null
  caller_id?: string | null
  recipient_id?: string | null
  caller_role?: string | null
  entry_point?: string | null
}

export type CallEventName =
  | 'call_initiated'
  | 'call_ringing'
  | 'call_answered'
  | 'call_declined'
  | 'call_missed'
  | 'call_ended'
  | 'call_failed'

/**
 * The PostHog event for a state change, or null. Each call ends with exactly
 * one of call_ended (completed or canceled), call_missed, call_declined or
 * call_failed, so the four add up to the calls that rang or were dialed.
 * Properties are ids and enums only: never a name or phone number.
 */
export function callEventFor(change: CallChange): { distinctId: string; event: CallEventName; properties: Record<string, unknown> } | null {
  if (!change || change.changed === false || !change.status || !change.caller_id) return null
  const byStatus: Record<string, CallEventName> = {
    dialing: 'call_initiated',
    ringing: 'call_ringing',
    connected: 'call_answered',
    completed: 'call_ended',
    canceled: 'call_ended',
    missed: 'call_missed',
    declined: 'call_declined',
    failed: 'call_failed',
  }
  const event = byStatus[change.status]
  if (!event) return null
  const callerRole = change.caller_role === 'poster' || change.caller_role === 'hunter' ? change.caller_role : null
  return {
    distinctId: change.caller_id,
    event,
    properties: {
      bounty_id: change.bounty_id ?? null,
      call_session_id: change.session_id ?? null,
      caller_role: callerRole,
      recipient_role: callerRole === 'poster' ? 'hunter' : callerRole === 'hunter' ? 'poster' : null,
      call_entry_point: change.entry_point ?? null,
      call_status: change.status,
      call_ended_reason: change.ended_reason ?? null,
      call_duration: change.status === 'completed' ? change.duration_seconds ?? 0 : null,
    },
  }
}

/**
 * A stable uuid (RFC 4122 v5 layout) for one business fact, so PostHog drops
 * a retried send instead of counting it twice.
 */
export async function stableEventUuid(name: string, subtle: Subtle = defaultSubtle()): Promise<string> {
  const hash = new Uint8Array(await subtle.digest('SHA-1', new TextEncoder().encode(`bounty-calls:${name}`)))
  const b = hash.slice(0, 16)
  b[6] = (b[6] & 0x0f) | 0x50
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// ─── Webhook routing ────────────────────────────────────────────────────────

export type WebhookStep = 'voice' | 'screen' | 'screen_result' | 'dial_done' | 'status'

export function parseWebhookStep(value: string | null | undefined): WebhookStep | null {
  return value === 'voice' || value === 'screen' || value === 'screen_result' || value === 'dial_done' || value === 'status'
    ? value
    : null
}

/** A callback URL on the webhook, as Twilio will request it (and sign it). */
export function webhookUrl(base: string, step: WebhookStep, sessionId?: string | null): string {
  const u = `${base.replace(/\/+$/, '')}?step=${step}`
  return sessionId ? `${u}&sid=${encodeURIComponent(sessionId)}` : u
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

/** Twilio's form body as a flat string map (Twilio never repeats a key). */
export function formToParams(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(body)) out[k] = v
  return out
}
