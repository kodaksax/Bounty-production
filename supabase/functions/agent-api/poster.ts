// agent-api phase 2: tools for a signed-in poster.
//
// The agent acts for one person who signed in to Bounty through OAuth
// (Supabase Auth's OAuth 2.1 server) and approved the agent on Bounty's
// consent page. Every call is forwarded to poster-web WITH THE PERSON'S OWN
// TOKEN, so poster-web's ownership checks and row security decide what they
// can see and change, exactly as on bountyfinder.net/manage.
//
// What an agent can do here: list the person's bounties, read one with its
// applicants and any finished-work report, and decline an applicant.
// What it cannot do: hire, pay, or confirm work done. Hiring can charge a
// saved card and confirming done releases the helper's payment, so those
// come back as links to the Bounty page where the person does it themselves.
//
// Pure: no network or Deno APIs. index.ts supplies the calls (AgentDeps).

import type { AgentDeps, CallContext } from './logic.ts'
import { webManageLink } from '../_shared/web-links.ts'
import { AgentFailure, type NextAction, type ToolDef, UNTRUSTED_NOTICE, displayText, helperReceives, isUuid } from './shared.ts'

/**
 * The Bounty web page where the person acts, built by the shared email-link
 * helper (ids and analytics tags only; the page signs them in and poster-web
 * re-checks ownership), tagged as coming from an agent.
 */
export function agentManageLink(
  base: string | null | undefined,
  p: { bountyId?: string | null; requestId?: string | null; view?: 'applicant' | 'complete' | 'help' | null; campaign: string }
): string {
  const url = new URL(webManageLink(base, { bountyId: p.bountyId, requestId: p.requestId, view: p.view ?? undefined, campaign: p.campaign }))
  url.searchParams.set('utm_source', 'agent_api')
  url.searchParams.set('utm_medium', 'agent')
  return url.toString()
}

export const SIGN_IN_TOOLS = ['list_my_bounties', 'get_my_bounty', 'decline_applicant']

export function requiresSignIn(name: string): boolean {
  return SIGN_IN_TOOLS.includes(name)
}

export const POSTER_TOOLS: ToolDef[] = [
  {
    name: 'list_my_bounties',
    title: 'See my posted tasks',
    description:
      'Signed-in: list the tasks the person has posted on Bounty, newest first, with status, how many people applied, whether the helper ' +
      'says the work is done, and how payment stands. Needs the person to sign in to Bounty.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'See my posted tasks', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_bounty',
    title: 'See who applied to my task',
    description:
      'Signed-in: one of the person\'s posted tasks with everyone who applied (name, ratings, completed jobs, verification, their message) ' +
      'and the helper\'s report when the work is marked done. Gives a link for each applicant where the person can hire them, and a link to ' +
      'confirm the work is done. Hiring and confirming happen on that Bounty page, because they move money.',
    inputSchema: {
      type: 'object',
      properties: { bounty_id: { type: 'string', description: 'The bounty id from list_my_bounties.' } },
      required: ['bounty_id'],
      additionalProperties: false,
    },
    annotations: { title: 'See who applied to my task', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'decline_applicant',
    title: 'Decline an applicant',
    description:
      'Signed-in: decline one person who applied to the signed-in person\'s task. Bounty tells the applicant kindly and the task stays open ' +
      'for others. This cannot be undone. Confirm with the person before calling it.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The applicant\'s request_id from get_my_bounty.' },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Decline an applicant', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
]

function fail(code: string, message: string, fix: string, status = 400): never {
  throw new AgentFailure({ code, message, fix }, status)
}

function needAuth(ctx: CallContext): string {
  if (!ctx.auth?.token) {
    fail('sign_in_required', 'This needs the person to sign in to Bounty.', 'Connect Bounty with sign-in in your AI app, then try again.', 401)
  }
  return ctx.auth.token
}

function upstreamFailure(status: number, body: any): never {
  if (status === 401) fail('sign_in_expired', 'The Bounty sign-in has expired.', 'Sign in to Bounty again from your AI app.', 401)
  if (status === 404) fail('not_found', String(body?.error ?? body?.message ?? 'That is not on this Bounty account.'), 'Use an id from list_my_bounties or get_my_bounty.', 404)
  if (status >= 500) throw new AgentFailure({ code: 'unavailable', message: 'Bounty could not answer just now. Nothing changed.', fix: 'Try again in a minute.', retryable: true }, 503)
  fail('refused', String(body?.message ?? body?.error ?? 'Bounty could not do that.'), 'Check the task with get_my_bounty.', status)
}

function money(n: unknown): number | null {
  const v = Number(n)
  return Number.isFinite(v) ? v : null
}

// Async so a missing sign-in comes back as a rejected promise, like every other failure.
// deno-lint-ignore require-await
export async function runPosterTool(name: string, args: Record<string, unknown>, ctx: CallContext, deps: AgentDeps): Promise<Record<string, unknown>> {
  const token = needAuth(ctx)
  if (name === 'list_my_bounties') return listMine(token, deps)
  if (name === 'get_my_bounty') return getMine(token, args, deps)
  if (name === 'decline_applicant') return decline(token, args, deps)
  fail('unknown_tool', `There is no tool named "${name.slice(0, 64)}".`, 'Use list_my_bounties, get_my_bounty or decline_applicant.', 404)
}

async function listMine(token: string, deps: AgentDeps) {
  const res = await deps.posterList(token)
  if (!res.ok) upstreamFailure(res.status, res.body)
  const rows: any[] = Array.isArray(res.body?.bounties) ? res.body.bounties : []
  const held: any[] = Array.isArray(res.body?.held_posts) ? res.body.held_posts : []
  const bounties = rows.map((b) => ({
    bounty_id: String(b.id),
    title: displayText(b.title),
    reward_usd: money(b.amount),
    helper_receives_usd: helperReceives(money(b.amount)),
    status: String(b.status ?? ''),
    status_text: displayText(b.status_info?.label),
    what_next: displayText(b.status_info?.explanation),
    applicants_waiting: Math.max(0, Number(b.pending_applicants) || 0),
    work_marked_done: b.has_submission === true,
    payment: displayText(b.payment?.explanation ?? b.payment?.label),
    manage_url: deps.manageLink({ bountyId: String(b.id), campaign: 'agent_list' }),
  }))
  const waiting = held.map((h) => ({
    post_id: String(h.id),
    title: displayText(h.title),
    reward_usd: money(h.amount),
    note: 'Posted with this email while signed out. The person confirms or declines it on Bounty.',
    confirm_url: deps.manageLink({ campaign: 'agent_held_post' }),
  }))
  const next: NextAction[] = []
  if (bounties.some((b) => b.applicants_waiting > 0 || b.work_marked_done)) next.push({ tool: 'get_my_bounty', why: 'See who applied, or the helper\'s report, for a task that needs the person.' })
  next.push({ tool: 'draft_bounty_post', why: 'Post another task.' })
  return {
    count: bounties.length,
    bounties,
    ...(waiting.length ? { posts_waiting_for_confirmation: waiting } : {}),
    content_notice: UNTRUSTED_NOTICE,
    next_actions: next,
  }
}

async function getMine(token: string, args: Record<string, unknown>, deps: AgentDeps) {
  const id = String(args.bounty_id ?? '').trim().toLowerCase()
  if (!isUuid(id)) fail('invalid_bounty_id', 'bounty_id must be a bounty id.', 'Use a bounty_id from list_my_bounties.')
  const res = await deps.posterBounty(token, id)
  if (!res.ok) upstreamFailure(res.status, res.body)
  const b = res.body?.bounty ?? {}
  const open = b.status === 'open'
  const applicants = (Array.isArray(res.body?.applicants) ? res.body.applicants : []).map((a: any) => {
    const h = a.hunter ?? {}
    const pending = a.status === 'pending'
    return {
      request_id: String(a.request_id),
      status: String(a.status ?? ''),
      ...(a.closed_reason ? { closed_reason: displayText(a.closed_reason) } : {}),
      name: displayText(h.name ?? 'Bounty helper'),
      id_verified: h.id_verified === true,
      phone_verified: h.phone_verified === true,
      rating_average: money(h.rating_average),
      rating_count: Math.max(0, Number(h.rating_count) || 0),
      completed_jobs: Math.max(0, Number(h.completed_jobs) || 0),
      member_since: typeof h.member_since === 'string' ? h.member_since : null,
      recent_reviews: (Array.isArray(h.recent_reviews) ? h.recent_reviews : []).map((r: any) => ({
        rating: money(r.rating),
        comment: r.comment ? displayText(r.comment) : null,
      })),
      message: a.message ? displayText(a.message) : null,
      applied_at: a.applied_at ?? null,
      ...(pending && open ? { hire_url: deps.manageLink({ bountyId: id, requestId: String(a.request_id), view: 'applicant', campaign: 'agent_hire' }) } : {}),
    }
  })
  const sub = res.body?.submission
  const workDone = sub?.status === 'pending'
  const next: NextAction[] = []
  if (applicants.some((a: any) => a.hire_url)) {
    next.push({ why: 'To hire someone, the person opens that applicant\'s hire_url and confirms on Bounty. Hiring can charge their saved card.' })
    next.push({ tool: 'decline_applicant', why: 'Decline someone the person does not want, after they say so.' })
  }
  if (workDone) next.push({ why: 'The helper says the job is done. The person checks it, then confirms at confirm_done_url, which releases the payment.' })
  return {
    bounty: {
      bounty_id: id,
      title: displayText(b.title),
      description: displayText(b.description),
      reward_usd: money(b.amount),
      helper_receives_usd: helperReceives(money(b.amount)),
      status: String(b.status ?? ''),
      status_text: displayText(b.status_info?.label),
      what_next: displayText(b.status_info?.explanation),
      payment: displayText(res.body?.payment?.explanation ?? res.body?.payment?.label),
      manage_url: deps.manageLink({ bountyId: id, campaign: 'agent_bounty' }),
    },
    applicants,
    work_report: sub
      ? {
          status: String(sub.status ?? ''),
          message: sub.message ? displayText(sub.message) : null,
          submitted_at: sub.submitted_at ?? null,
          photos_or_files: Math.max(0, Number(sub.proof_count) || 0),
          ...(workDone ? { confirm_done_url: deps.manageLink({ bountyId: id, view: 'complete', campaign: 'agent_confirm_done' }) } : {}),
        }
      : null,
    content_notice: UNTRUSTED_NOTICE,
    next_actions: next,
  }
}

async function decline(token: string, args: Record<string, unknown>, deps: AgentDeps) {
  const requestId = String(args.request_id ?? '').trim().toLowerCase()
  if (!isUuid(requestId)) fail('invalid_request_id', 'request_id must be an applicant\'s request_id.', 'Use a request_id from get_my_bounty.')
  const res = await deps.posterDecline(token, requestId)
  const outcome = String(res.body?.outcome ?? '')
  if (res.ok && (outcome === 'declined' || outcome === 'already_declined')) {
    return {
      request_id: requestId,
      outcome,
      message: displayText(res.body?.message),
      next_actions: [{ tool: 'get_my_bounty', why: 'See who else applied.' }],
    }
  }
  upstreamFailure(res.status, res.body)
}

// ─── OAuth protected resource metadata (RFC 9728) ───────────────────────────

export function protectedResourceMetadata(publicBase: string, supabaseUrl: string): Record<string, unknown> {
  return {
    resource: `${publicBase}/mcp`,
    authorization_servers: [`${supabaseUrl.replace(/\/$/, '')}/auth/v1`],
    bearer_methods_supported: ['header'],
    scopes_supported: ['openid', 'email', 'profile'],
    resource_name: 'Bounty',
    resource_documentation: `${publicBase}/llms.txt`,
  }
}

export function authChallenge(publicBase: string, error?: 'invalid_token'): string {
  const parts = [`resource_metadata="${publicBase}/.well-known/oauth-protected-resource"`, 'scope="openid email profile"']
  if (error) parts.push(`error="${error}"`, 'error_description="The Bounty sign-in is missing, expired or not valid."')
  return `Bearer ${parts.join(', ')}`
}

/** Reads claims from a JWT without verifying it. Only for labels: the token is verified by Supabase Auth first. */
export function jwtClaims(token: string): Record<string, unknown> {
  try {
    const part = token.split('.')[1] ?? ''
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4)
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))))
  } catch {
    return {}
  }
}
