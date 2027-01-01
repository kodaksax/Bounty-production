// Bounty · Marketing brief endpoint (Phase 6 guidance + Phase 7 report data)
//
//   GET /marketing-brief?days=7            -> { guidance, report }
//   GET /marketing-brief?days=7&only=guidance
//   GET /marketing-brief?days=7&only=report
//
// Auth: x-marketing-key header, or ?key= query param for callers that cannot set
// headers. FAILS CLOSED - if MARKETING_INGEST_KEY is not configured on the function,
// every request is rejected. That is deliberate: this endpoint exposes CAC and
// conversion data and must never be accidentally public.

import { createClient } from 'jsr:@supabase/supabase-js@2'

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)
const INGEST_KEY = Deno.env.get('MARKETING_INGEST_KEY')
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  const url = new URL(req.url)

  if (!INGEST_KEY) {
    return json({
      error: 'not_configured',
      detail: 'Set the MARKETING_INGEST_KEY secret on this function before use. Failing closed.',
    }, 503)
  }
  const supplied = req.headers.get('x-marketing-key') ?? url.searchParams.get('key')
  if (supplied !== INGEST_KEY) return json({ error: 'unauthorized' }, 401)

  try {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 7), 1), 365)
    const lookback = Math.min(Math.max(Number(url.searchParams.get('lookback') ?? 60), 1), 365)
    const only = url.searchParams.get('only')

    const out: Record<string, unknown> = { generated_at: new Date().toISOString() }

    if (only !== 'report') {
      const { data, error } = await admin.rpc('rpc_marketing_guidance', {
        p_lookback_days: lookback, p_min_creatives: 3,
      })
      if (error) return json({ error: error.message }, 400)
      out.guidance = data
    }

    if (only !== 'guidance') {
      const { data, error } = await admin.rpc('rpc_marketing_report', { p_days: days })
      if (error) return json({ error: error.message }, 400)
      out.report = data
    }

    return json(out)
  } catch (e) {
    console.error('brief error', e)
    return json({ error: 'internal_error' }, 500)
  }
})
