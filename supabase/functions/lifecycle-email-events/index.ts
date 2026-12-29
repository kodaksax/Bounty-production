// Sends one queued row of public.lifecycle_email_events to Resend. Invoked only
// by drain_lifecycle_email_events() (pg_cron, every minute) with the
// service-role bearer token.
//
// Secrets:
//   LIFECYCLE_EMAIL_EVENTS_ENABLED  must be 'true' or nothing leaves the
//                                   database (queued rows are marked skipped).
//   RESEND_EVENTS_API_KEY           optional; falls back to RESEND_API_KEY. The
//                                   key needs full access: a sending-only key
//                                   cannot use the events or contacts APIs.

// eslint-disable-next-line import/no-unresolved
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  SIGNED_UP_EVENT,
  firstNameFrom,
  regionFromZip,
  skipReason,
} from '../_shared/lifecycle-email-events.ts';
import { withRateLimitRetry } from '../_shared/rate-limit-retry.ts';
import { bearerMatchesSecret } from '../_shared/secret-compare.ts';

const RESEND_API = 'https://api.resend.com';

const jsonResponse = (body: Record<string, unknown>, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function resend(key: string, method: string, path: string, body?: unknown, idempotencyKey?: string) {
  return withRateLimitRetry(() =>
    fetch(`${RESEND_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      signal: AbortSignal.timeout(10_000),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

/**
 * Give the contact a first name for the greeting. Best effort: the templates
 * fall back to "there". Never writes `unsubscribed`, so an opt-out survives.
 */
async function ensureContactName(key: string, email: string, firstName: string | undefined) {
  if (!firstName) return;
  try {
    const path = `/contacts/${encodeURIComponent(email)}`;
    const existing = await resend(key, 'GET', path);
    if (existing.status === 404) {
      await resend(key, 'POST', '/contacts', { email, first_name: firstName });
    } else if (existing.ok && !(await existing.json()).first_name) {
      await resend(key, 'PATCH', path, { first_name: firstName });
    }
  } catch (error) {
    console.warn('[lifecycle-email-events] contact name not set', (error as Error).name);
  }
}

Deno.serve(async request => {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authorization = request.headers.get('Authorization');
  if (!supabaseUrl || !serviceRoleKey || !bearerMatchesSecret(authorization, serviceRoleKey)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const { id } = (await request.json()) as { id?: string };
  if (!id) return jsonResponse({ error: 'id is required' }, 400);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: row, error: rowError } = await supabase
    .from('lifecycle_email_events')
    .select('id, user_id, event_name, subject_id, payload, sent_at, skipped_reason')
    .eq('id', id)
    .maybeSingle();
  if (rowError) return jsonResponse({ error: 'Failed to read event' }, 500);
  if (!row || row.sent_at || row.skipped_reason) {
    return jsonResponse({ success: true, skipped: true }, 200);
  }

  const update = (values: Record<string, unknown>) =>
    supabase.from('lifecycle_email_events').update(values).eq('id', row.id);
  const skip = async (reason: string) => {
    await update({ skipped_reason: reason });
    return jsonResponse({ success: true, skipped: true, reason }, 200);
  };

  if (Deno.env.get('LIFECYCLE_EMAIL_EVENTS_ENABLED') !== 'true') return skip('disabled');

  const resendKey = Deno.env.get('RESEND_EVENTS_API_KEY') || Deno.env.get('RESEND_API_KEY');
  if (!resendKey) {
    await update({ last_error: 'No Resend API key configured' });
    return jsonResponse({ error: 'Resend is not configured' }, 503);
  }

  const [profileResult, userResult, preferenceResult, bountyResult] = await Promise.all([
    supabase
      .from('profiles')
      .select(
        'full_name, display_name, primary_role, zip_code, is_internal, deleted_at, account_restricted'
      )
      .eq('id', row.user_id)
      .maybeSingle(),
    supabase.auth.admin.getUserById(row.user_id),
    supabase
      .from('notification_channel_preferences')
      .select('enabled')
      .eq('user_id', row.user_id)
      .eq('category', 'marketing')
      .eq('channel', 'email')
      .maybeSingle(),
    supabase.from('bounties').select('id').eq('poster_id', row.user_id).limit(1),
  ]);

  // Fail closed: an unreadable opt-out must not become a send.
  const readError =
    profileResult.error ?? userResult.error ?? preferenceResult.error ?? bountyResult.error;
  const profile = profileResult.data;
  if (readError || !profile) {
    await update({ last_error: 'Failed to read recipient' });
    return jsonResponse({ error: 'Failed to read recipient' }, 500);
  }

  const user = userResult.data.user;
  const email = user?.email;
  const reason = skipReason(row.event_name, {
    email,
    isInternal: profile.is_internal === true,
    isDeleted: !!profile.deleted_at,
    isRestricted: profile.account_restricted === true,
    optedOutOfMarketing: preferenceResult.data?.enabled === false,
    hasPosted: (bountyResult.data?.length ?? 0) > 0,
  });
  if (reason || !email) return skip(reason ?? 'no_email');

  let payload = row.payload as Record<string, unknown>;
  if (row.event_name === SIGNED_UP_EVENT) {
    await ensureContactName(resendKey, email, firstNameFrom(profile.full_name, profile.display_name));
    payload = {
      role: profile.primary_role ?? 'unknown',
      source: String(user?.app_metadata?.provider ?? 'unknown'),
      region: regionFromZip(profile.zip_code),
    };
  }

  try {
    const response = await resend(
      resendKey,
      'POST',
      '/events/send',
      { event: row.event_name, email, payload },
      `${row.event_name}/${row.subject_id}`
    );
    // The status only: a provider error body can repeat the address.
    if (!response.ok) throw new Error(`Resend answered ${response.status}`);
    await update({ sent_at: new Date().toISOString(), last_error: null });
    return jsonResponse({ success: true }, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    console.error('[lifecycle-email-events] send failed', { id: row.id, message });
    await update({ last_error: message.slice(0, 200) });
    return jsonResponse({ error: 'Event send failed' }, 502);
  }
});
