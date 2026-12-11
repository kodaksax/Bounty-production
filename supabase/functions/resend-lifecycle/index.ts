// Supabase Edge Function: resend-lifecycle
// POST { action: 'signed_up' | 'name_changed', userId, role?, source? } from the
// profiles trigger fn_resend_profile_lifecycle(). Server-only: the caller must
// present the service role key, since this resolves any user's email.
//
// Uses the same RESEND_API_KEY secret as send-notification-email. It needs full
// access: a sending-only key cannot write contacts or events.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleLifecycleRequest } from '../_shared/resend-events.ts'
import { secretMatches } from '../_shared/secret-compare.ts'

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return jsonResponse({ error: 'Invalid method' }, 405)

  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  if (!serviceRoleKey || !supabaseUrl) return jsonResponse({ error: 'Server misconfigured' }, 500)

  const authHeader = req.headers.get('Authorization')
  const presentedToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!secretMatches(presentedToken, serviceRoleKey)) return jsonResponse({ error: 'Unauthorized' }, 401)

  const apiKey = Deno.env.get('RESEND_API_KEY')
  if (!apiKey) {
    console.error('[resend-lifecycle] RESEND_API_KEY is not set; event dropped')
    return jsonResponse({ ok: false, error: 'No email provider configured' })
  }

  let payload: unknown
  try {
    payload = await req.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400)
  }

  const client = createClient(supabaseUrl, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const result = await handleLifecycleRequest(client, { apiKey }, (payload ?? {}) as Record<string, unknown>)
  return jsonResponse(result.body, result.status)
})
