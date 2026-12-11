// Resend events for the "Senior guide · Welcome series" automation.
//
//   user.signed_up  { role, source }       once per user, role picked in onboarding
//                                          (resend-lifecycle, from a profiles trigger)
//   bounty.posted   { bounty_id, is_first } every published bounty
//                                          (send-notification-email)
//
// Nothing here throws: a Resend outage must not affect signup, posting or the
// notification email. Logs carry status codes and ids, never an address.
//
// Pure module (no Deno APIs) so jest can pin the requests.

const RESEND_API = 'https://api.resend.com'
const MAX_ATTEMPTS = 3
const REQUEST_TIMEOUT_MS = 4000

export interface ResendDeps {
  apiKey: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  sleep?: (ms: number) => Promise<void>
}

/**
 * One Resend call, retried on 429, 5xx and network errors (Resend rate-limits
 * per second, and these calls run next to notification sends). Every call made
 * here is safe to repeat. Returns null when no response was received.
 */
async function resendRequest(
  deps: ResendDeps,
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
  idempotencyKey?: string
): Promise<Response | null> {
  const doFetch = deps.fetch ?? fetch
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let response: Response | null = null
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      response = await doFetch(`${RESEND_API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${deps.apiKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.status !== 429 && response.status < 500) return response
    } catch (e) {
      console.warn('[resend-events] request failed', { method, attempt, error: (e as Error)?.name })
      response = null
    }
    if (attempt < MAX_ATTEMPTS) await sleep(attempt * 700)
  }
  return response
}

/**
 * The name the emails greet someone by, or null (the templates then say
 * "Hello there"). Usernames and email prefixes are not names, so anything with
 * digits, "_" or "@" is rejected.
 */
export function firstNameFrom(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const first = candidate.trim().split(/\s+/)[0] ?? ''
    if (/^\p{L}[\p{L}\p{M}'’.-]{0,39}$/u.test(first)) return first
  }
  return null
}

/** Sets first_name on the contact, creating it if needed. Never touches `unsubscribed`. */
export async function upsertResendContact(deps: ResendDeps, email: string, firstName: string): Promise<boolean> {
  let response = await resendRequest(deps, 'PATCH', `/contacts/${encodeURIComponent(email)}`, { first_name: firstName })
  if (response?.status === 404) {
    response = await resendRequest(deps, 'POST', '/contacts', { email, first_name: firstName })
  }
  if (!response?.ok) {
    console.error('[resend-events] contact upsert failed', response?.status ?? 'no response')
    return false
  }
  return true
}

async function sendResendEvent(
  deps: ResendDeps,
  event: 'user.signed_up' | 'bounty.posted',
  email: string,
  payload: Record<string, unknown>,
  idempotencyKey: string
): Promise<boolean> {
  const response = await resendRequest(deps, 'POST', '/events/send', { event, email, payload }, idempotencyKey)
  if (!response?.ok) {
    console.error('[resend-events] event failed', { event, status: response?.status ?? 'no response', key: idempotencyKey })
    return false
  }
  return true
}

export interface SignedUpInput {
  userId: string
  email: string
  firstName: string | null
  role: 'poster' | 'hunter'
  source: 'app' | 'web'
}

/**
 * Contact first, because the welcome email goes out as soon as the event lands.
 * A failed contact write still sends the event: "Hello there" beats no email.
 */
export async function sendSignedUp(deps: ResendDeps, input: SignedUpInput): Promise<boolean> {
  if (input.firstName) await upsertResendContact(deps, input.email, input.firstName)
  return sendResendEvent(
    deps,
    'user.signed_up',
    input.email,
    { role: input.role, source: input.source },
    // Resend forgets keys after 24 hours; the lasting once-only guard is the
    // resend_signed_up_events row written by the profiles trigger.
    `user-signed-up/${input.userId}`
  )
}

export function sendBountyPosted(
  deps: ResendDeps,
  input: { email: string; bountyId: string; isFirst: boolean }
): Promise<boolean> {
  return sendResendEvent(
    deps,
    'bounty.posted',
    input.email,
    { bounty_id: input.bountyId, is_first: input.isFirst },
    `bounty-posted-event/${input.bountyId}`
  )
}

/**
 * Whether this is the poster's first bounty ever. analytics_user_facts keeps one
 * row per bounty posted, and keeps it when the bounty is deleted. An unreadable
 * table reports false.
 */
// deno-lint-ignore no-explicit-any
export async function isFirstBounty(client: any, userId: string, bountyId: string): Promise<boolean> {
  const { count, error } = await client
    .from('analytics_user_facts')
    .select('source_id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('metric', 'bounties_posted')
    .neq('source_id', bountyId)
  if (error) {
    console.error('[resend-events] first-bounty lookup failed', error.code)
    return false
  }
  return count === 0
}

export interface LifecycleRequest {
  action?: unknown
  userId?: unknown
  role?: unknown
  source?: unknown
}

/**
 * The resend-lifecycle request body, handled. `signed_up` syncs the contact and
 * sends the event; `name_changed` only syncs the contact, for the common case
 * of a name entered after the role was picked.
 */
// deno-lint-ignore no-explicit-any
export async function handleLifecycleRequest(client: any, deps: ResendDeps, request: LifecycleRequest): Promise<{ status: number; body: Record<string, unknown> }> {
  const action = request.action
  const userId = typeof request.userId === 'string' ? request.userId : ''
  if (!userId || (action !== 'signed_up' && action !== 'name_changed')) {
    return { status: 400, body: { error: 'Invalid request' } }
  }
  const role = request.role === 'poster' || request.role === 'hunter' ? request.role : null
  if (action === 'signed_up' && !role) return { status: 400, body: { error: 'Invalid role' } }

  const { data: userResp, error } = await client.auth.admin.getUserById(userId)
  const user = userResp?.user
  if (error || !user?.email) {
    console.error('[resend-events] could not resolve email for user', userId)
    return { status: 404, body: { error: 'User has no email' } }
  }
  const { data: profile } = await client
    .from('profiles')
    .select('display_name, full_name')
    .eq('id', userId)
    .maybeSingle()
  const metadata = user.user_metadata ?? {}
  const firstName = firstNameFrom(
    profile?.display_name,
    metadata.given_name,
    profile?.full_name,
    metadata.full_name,
    metadata.name
  )

  if (action === 'name_changed') {
    const ok = firstName ? await upsertResendContact(deps, user.email, firstName) : true
    return { status: 200, body: { ok } }
  }
  const ok = await sendSignedUp(deps, {
    userId,
    email: user.email,
    firstName,
    role: role as 'poster' | 'hunter',
    source: request.source === 'web' ? 'web' : 'app',
  })
  return { status: 200, body: { ok } }
}
