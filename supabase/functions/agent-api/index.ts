// Supabase Edge Function: agent-api
//
// Bounty as headless software for AI agents. One set of task-shaped tools,
// offered three ways:
//   POST /agent-api/mcp            MCP server, Streamable HTTP, stateless
//                                  (2026-07-28 per-request _meta, and the
//                                  2025-xx initialize handshake, no sessions)
//   /agent-api/v1/...              the same tools as REST (see /openapi.json)
//   GET  /agent-api/llms.txt       plain-text guide for agents
//
// Phase 1: find bounties, view one, check a draft, get the checkout link that
// publishes it, check its status. No sign-in.
// Phase 2: a poster who signed in to Bounty (Supabase Auth OAuth 2.1 server,
// approved on Bounty's consent page) can list their bounties, see applicants
// and decline one. Calls are forwarded to poster-web with the person's own
// token, so ownership and row security decide. Hiring and confirming done move
// money, so they come back as links to bountyfinder.net/manage (poster.ts).
//
// What this function never does:
//   * charge or move money. create_checkout_link calls bounty-checkout, which
//     returns a Stripe page where a PERSON saves a card; they are charged when
//     they hire, inside Bounty.
//   * write bounties itself. Posts go bounty-checkout -> Stripe -> webhooks ->
//     fn_create_bounty_from_pending*, the same path and the same triggers and
//     moderation as website posts.
//   * return poster ids, usernames, avatars, exact addresses or coordinates.
//
// Tagging: every post carries pending_bounties.source = 'agent_mcp:<client>'
// or 'agent_rest:<client>'. Count funded / completed / paid agent posts by
// joining pending_bounties.resulting_bounty_id to bounties and payments.
//
// Config (all optional):
//   AGENT_API_PUBLIC_URL      public base URL (default <SUPABASE_URL>/functions/v1/agent-api)
//   AGENT_BOUNTY_PAGE_BASE    per-bounty page base (default the share-bounty function)
//   AGENT_API_ALLOWED_ORIGINS extra browser origins for /mcp, comma-separated
//   WEB_MANAGE_BASE           poster dashboard base (default https://www.bountyfinder.net/manage/)

declare const Deno: any

// @ts-ignore: Allow runtime URL import for Deno/edge function.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
// @ts-ignore: Allow runtime npm import for Deno/edge function.
import Stripe from 'npm:stripe@14'
import {
  AgentFailure,
  type AgentAuth,
  type AgentDeps,
  type PostDraft,
  RateLimiter,
  TOOL_NAMES,
  clientFromUserAgent,
  handleMcpPost,
  internalError,
  isWriteTool,
  llmsTxt,
  openApiDocument,
  originAllowed,
  restRoute,
  runTool,
  samePost,
  SERVER_INFO,
  SUPPORTED_VERSIONS,
} from './logic.ts'
import { geocodePlace } from './geocode.ts'
import { agentManageLink, authChallenge, jwtClaims, protectedResourceMetadata } from './poster.ts'
import { capture } from '../_shared/posthog-capture.ts'

const DB_TIMEOUT_MS = 8000
function withTimeout<T>(p: PromiseLike<T>, ms = DB_TIMEOUT_MS): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })), ms)),
  ])
}

// Per instance. bounty-checkout separately limits posts per email per hour.
const readLimiter = new RateLimiter(120, 60_000)
const writeLimiter = new RateLimiter(10, 10 * 60_000)

const PUBLIC_COLUMNS = 'id, title, description, amount, category, work_type, generalized_location, created_at, status, completed_at'

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Retry-After',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  }
}

function json(data: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { ...extra, ...(data === null ? {} : { 'Content-Type': 'application/json' }), 'Cache-Control': 'no-store' },
  })
}

function buildDeps(env: { supabaseUrl: string; anonKey: string; serviceKey: string; stripeKey: string | null; clientIp: string | null }): AgentDeps {
  const anon = createClient(env.supabaseUrl, env.anonKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const admin = createClient(env.supabaseUrl, env.serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const functionsBase = `${env.supabaseUrl.replace(/\/$/, '')}/functions/v1`
  const pageBase = (Deno.env.get('AGENT_BOUNTY_PAGE_BASE') ?? `${functionsBase}/share-bounty/`).replace(/\/?$/, '/')
  const stripe = env.stripeKey ? new Stripe(env.stripeKey, { apiVersion: '2023-10-16', httpClient: Stripe.createFetchHttpClient() }) : null

  // Signed-in poster calls: the person's own token, never the service role.
  const callPoster = async (path: string, token: string, init: RequestInit = { method: 'GET' }) => {
    const res = await withTimeout(
      fetch(`${functionsBase}/poster-web${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), apikey: env.anonKey, Authorization: `Bearer ${token}` },
      }),
      20_000
    )
    const body = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, body }
  }
  const manageBase = Deno.env.get('WEB_MANAGE_BASE') ?? null

  const callCheckout = async (path: string, init: RequestInit) => {
    const res = await withTimeout(
      fetch(`${functionsBase}/bounty-checkout${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          apikey: env.anonKey,
          ...(env.clientIp ? { 'x-forwarded-for': env.clientIp } : {}),
        },
      }),
      15_000
    )
    const body = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, body }
  }

  return {
    async searchNearby(p) {
      const { data, error } = (await withTimeout(
        anon.rpc('search_bounties_nearby', {
          p_lat: p.lat,
          p_lng: p.lng,
          p_radius_miles: p.radius,
          p_category: p.category,
          p_limit: p.limit,
          p_offset: p.offset,
          p_include_test: false,
          p_include_online: p.includeOnline,
        })
      )) as any
      if (error) throw new Error(`search failed: ${error.message}`)
      return data ?? []
    },
    async getPublicBounty(id) {
      const { data, error } = (await withTimeout(anon.from('public_bounties').select(PUBLIC_COLUMNS).eq('id', id).maybeSingle())) as any
      if (error) throw new Error(`lookup failed: ${error.message}`)
      return data ?? null
    },
    geocode: geocodePlace,
    async findReusableCheckout(email: string, draft: PostDraft) {
      if (!stripe) return null
      try {
        const since = new Date(Date.now() - 30 * 60 * 1000).toISOString()
        const { data, error } = (await withTimeout(
          admin
            .from('pending_bounties')
            .select('id, title, description, amount, work_type, location, stripe_checkout_session_id')
            .eq('email', email)
            .eq('status', 'pending_payment')
            .like('source', 'agent_%')
            .gte('created_at', since)
            .not('stripe_checkout_session_id', 'is', null)
            .order('created_at', { ascending: false })
            .limit(5)
        )) as any
        if (error) throw error
        const match = (data ?? []).find((c: any) => samePost(c, draft))
        if (!match) return null
        const session = await withTimeout(stripe.checkout.sessions.retrieve(match.stripe_checkout_session_id), 8000)
        if ((session as any)?.status !== 'open' || !(session as any)?.url) return null
        return { pending_bounty_id: match.id, checkout_url: (session as any).url, expires_at: (session as any).expires_at ?? null }
      } catch (err: any) {
        // A failed lookup must not block the post; bounty-checkout still limits per email.
        console.warn('[agent-api] dedupe lookup failed', { message: err?.message })
        return null
      }
    },
    createCheckout: (body) =>
      callCheckout('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    checkoutStatus: (pendingId) => callCheckout(`/status?pending_bounty_id=${encodeURIComponent(pendingId)}`, { method: 'GET' }),
    bountyUrl: (id) => `${pageBase}${encodeURIComponent(id)}`,
    posterList: (token) => callPoster('/bounties', token),
    posterBounty: (token, id) => callPoster(`/bounties/${encodeURIComponent(id)}`, token),
    posterDecline: (token, requestId) =>
      callPoster(`/requests/${encodeURIComponent(requestId)}/decline`, token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
    manageLink: (p) => agentManageLink(manageBase, p),
  }
}

/**
 * Reads a Bearer token and verifies it with Supabase Auth. No header (or the
 * public anon key) is an anonymous caller. A token Auth rejects is "invalid",
 * which the caller answers with 401 so the MCP client signs in again.
 */
async function resolveAuth(req: Request, supabaseUrl: string, serviceKey: string, anonKey: string): Promise<{ user: AgentAuth | null; invalid: boolean }> {
  const header = req.headers.get('Authorization') ?? ''
  if (!/^Bearer\s+/i.test(header)) return { user: null, invalid: false }
  const token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token || token === anonKey || token.startsWith('sb_publishable_')) return { user: null, invalid: false }
  const claims = jwtClaims(token)
  if (claims.role === 'anon') return { user: null, invalid: false }
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data, error } = (await withTimeout(admin.auth.getUser(token))) as any
  if (error || !data?.user?.id) return { user: null, invalid: true }
  const clientId = typeof claims.client_id === 'string' ? claims.client_id.slice(0, 64) : null
  return { user: { token, userId: data.user.id, clientId }, invalid: false }
}

function recordCall(tool: string, transport: 'mcp' | 'rest', client: string | null, ok: boolean, code?: string) {
  console.log('[agent-api] call', { tool, transport, client, ok, code })
  try {
    // Ids and enums only, never the post text or an email.
    capture(`agent:${(client ?? 'unknown').slice(0, 40)}`, 'agent_tool_called', {
      tool,
      transport,
      client: (client ?? 'unknown').slice(0, 40),
      ok,
      error_code: code ?? null,
      $process_person_profile: false,
    })
  } catch (_e) {
    // analytics never breaks a call
  }
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url)
  const parts = url.pathname.split('/agent-api')
  const path = (parts.length > 1 ? parts.slice(1).join('/agent-api') : url.pathname).replace(/\/+$/, '') || '/'
  const origin = req.headers.get('Origin')
  const extraOrigins = (Deno.env.get('AGENT_API_ALLOWED_ORIGINS') ?? '').split(',').map((s: string) => s.trim()).filter(Boolean)
  const cors = corsHeaders(origin)

  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const publicBase = (Deno.env.get('AGENT_API_PUBLIC_URL') ?? `${supabaseUrl.replace(/\/$/, '')}/functions/v1/agent-api`).replace(/\/$/, '')
  const clientIp = (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || null
  const uaClient = clientFromUserAgent(req.headers.get('User-Agent'))

  // ── Discovery documents ──
  if (req.method === 'GET' && path === '/llms.txt') {
    return new Response(llmsTxt(publicBase), { headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } })
  }
  if (req.method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
    return new Response(JSON.stringify(protectedResourceMetadata(publicBase, supabaseUrl)), {
      headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
    })
  }
  if (req.method === 'GET' && path === '/openapi.json') {
    return new Response(JSON.stringify(openApiDocument(publicBase, `${supabaseUrl.replace(/\/$/, '')}/auth/v1`)), { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } })
  }
  if (req.method === 'GET' && path === '/') {
    return json(
      {
        name: SERVER_INFO.title,
        version: SERVER_INFO.version,
        mcp: `${publicBase}/mcp`,
        mcp_protocol_versions: SUPPORTED_VERSIONS,
        openapi: `${publicBase}/openapi.json`,
        llms_txt: `${publicBase}/llms.txt`,
        oauth_protected_resource: `${publicBase}/.well-known/oauth-protected-resource`,
        tools: TOOL_NAMES,
      },
      200,
      cors
    )
  }

  const deps = () =>
    buildDeps({
      supabaseUrl,
      anonKey: Deno.env.get('SUPABASE_ANON_KEY')!,
      serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      stripeKey: Deno.env.get('STRIPE_SECRET_KEY') ?? null,
      clientIp,
    })
  const ipKey = clientIp ?? 'unknown'

  // Sign-in (phase 2). Only a request that carries a Bearer token is checked.
  let auth: { user: AgentAuth | null; invalid: boolean } = { user: null, invalid: false }
  if (path === '/mcp' || path.startsWith('/v1/')) {
    try {
      auth = await resolveAuth(req, supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, Deno.env.get('SUPABASE_ANON_KEY')!)
    } catch (err: any) {
      console.error('[agent-api] sign-in check failed', { message: err?.message })
      return json({ error: { code: 'unavailable', message: 'Bounty could not check the sign-in just now.', fix: 'Try again in a minute.', retryable: true } }, 503, cors)
    }
  }
  const signInHeaders = (error?: 'invalid_token') => ({ 'WWW-Authenticate': authChallenge(publicBase, error) })

  // ── MCP ──
  if (path === '/mcp') {
    if (!originAllowed(origin, extraOrigins)) {
      return json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed.' } }, 403, cors)
    }
    if (req.method !== 'POST') {
      // Stateless: no GET stream, no sessions to DELETE.
      return json({ jsonrpc: '2.0', error: { code: -32600, message: 'Use POST. This server has no GET stream and no sessions.' } }, 405, { ...cors, Allow: 'POST, OPTIONS' })
    }
    const raw = await req.text()
    if (raw.length > 64_000) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large.' } }, 413, cors)
    if (auth.invalid) {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'The Bounty sign-in is expired or not valid. Sign in again.' } }, 401, { ...cors, ...signInHeaders('invalid_token') })
    }

    let peek: any = null
    try {
      peek = JSON.parse(raw)
    } catch {
      /* handleMcpPost answers parse errors */
    }
    if (peek?.method === 'tools/call') {
      const tool = String(peek?.params?.name ?? '')
      const wait = (isWriteTool(tool) ? writeLimiter : readLimiter).check(`${isWriteTool(tool) ? 'w' : 'r'}:${ipKey}`)
      if (wait > 0) {
        return json(
          {
            jsonrpc: '2.0',
            id: peek.id ?? null,
            result: {
              content: [{ type: 'text', text: `Too many requests. Wait ${wait} seconds and try again.` }],
              structuredContent: { error: { code: 'rate_limited', message: 'Too many requests.', fix: `Wait ${wait} seconds.`, retryable: true } },
              isError: true,
            },
          },
          200,
          { ...cors, 'Retry-After': String(wait) }
        )
      }
    }

    try {
      const answer = await handleMcpPost(raw, (n) => req.headers.get(n), deps(), uaClient, { user: auth.user, challenge: authChallenge(publicBase) })
      if (peek?.method === 'tools/call') {
        const r = (answer.body as any)?.result
        recordCall(String(peek?.params?.name ?? ''), 'mcp', peek?.params?._meta?.['io.modelcontextprotocol/clientInfo']?.name ?? uaClient, r?.isError === false, r?.structuredContent?.error?.code)
      }
      return json(answer.body, answer.status, { ...cors, ...(answer.headers ?? {}) })
    } catch (err: any) {
      console.error('[agent-api] mcp failure', { message: err?.message })
      return json({ jsonrpc: '2.0', id: peek?.id ?? null, error: { code: -32603, message: 'Internal error. Nothing was created or charged. Try again.' } }, 500, cors)
    }
  }

  // ── REST ──
  if (path.startsWith('/v1/')) {
    let body: Record<string, unknown> | null = null
    if (req.method === 'POST') {
      const text = await req.text()
      if (text.length > 64_000) return json({ error: { code: 'too_large', message: 'Request too large.' } }, 413, cors)
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        return json({ error: { code: 'invalid_json', message: 'The body is not valid JSON.', fix: 'Send a JSON object with Content-Type: application/json.' } }, 400, cors)
      }
    }
    const route = restRoute(req.method, path, url.searchParams, body)
    if (!route) {
      return json({ error: { code: 'not_found', message: `No endpoint ${req.method} ${path}.`, fix: `See ${publicBase}/openapi.json.` } }, 404, cors)
    }
    const write = isWriteTool(route.tool)
    const wait = (write ? writeLimiter : readLimiter).check(`${write ? 'w' : 'r'}:${ipKey}`)
    if (wait > 0) {
      return json({ error: { code: 'rate_limited', message: 'Too many requests.', fix: `Wait ${wait} seconds.`, retryable: true } }, 429, { ...cors, 'Retry-After': String(wait) })
    }
    const client = cleanClient(req.headers.get('X-Agent-Client')) ?? uaClient
    if (auth.invalid) {
      return json({ error: { code: 'sign_in_expired', message: 'The Bounty sign-in is expired or not valid.', fix: 'Sign in to Bounty again.' } }, 401, { ...cors, ...signInHeaders('invalid_token') })
    }
    try {
      const data = await runTool(route.tool, route.args, { transport: 'rest', client, auth: auth.user }, deps())
      recordCall(route.tool, 'rest', client, true)
      return json(data, 200, cors)
    } catch (err: any) {
      if (err instanceof AgentFailure) {
        recordCall(route.tool, 'rest', client, false, err.error.code)
        return json({ error: err.error }, err.httpStatus, { ...cors, ...(err.httpStatus === 401 ? signInHeaders() : {}) })
      }
      console.error('[agent-api] rest failure', { tool: route.tool, message: err?.message })
      recordCall(route.tool, 'rest', client, false, 'internal_error')
      return json({ error: internalError() }, 500, cors)
    }
  }

  return json({ error: { code: 'not_found', message: 'Not found.', fix: `Start at ${publicBase}/llms.txt.` } }, 404, cors)
})

function cleanClient(v: string | null): string | null {
  const s = String(v ?? '').trim().slice(0, 36)
  return s || null
}
