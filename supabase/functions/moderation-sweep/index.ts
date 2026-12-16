// Supabase Edge Function: moderation-sweep
//
// Runs the bounty moderation sweep and fans out founder alerts.
//
//   1. rpc('run_moderation_sweep') -- recomputes velocity / duplicate /
//      repeated / new-account signals, auto-flags listings that cross the
//      signal_score threshold (never further than FLAGGED), evaluates every
//      enabled row in moderation_alert_thresholds, and returns the alerts it
//      created this run.
//   2. For each new alert: rpc('fn_notify_admins'), which pages the
//      admin_recipients list (push + in-app bell via the outbox, and a direct
//      email for critical/high). A failed alert is logged, never fatal. Since
//      20261001140000 the sweep returns every alert not yet fanned out,
//      including report-driven reviews and escalation reviews raised outside
//      the sweep.
//   0. Before the sweep: scans the last 30 minutes of chat for contact details
//      (plain or disguised) and inserts one founder alert per sender per day
//      (see _shared/chat-contact-alerts.ts). The sweep below fans it out in
//      the same run. Set CHAT_CONTACT_ALERTS=off to turn this step off.
//   3. Forwards uncaptured reports to PostHog as `report_submitted` (see
//      _shared/report-submitted-events.ts). Best-effort; never fails the run.
//
// Invocation:
//   * Supabase scheduled function -- configure a cron trigger in the Supabase
//     Dashboard -> Edge Functions -> moderation-sweep -> Schedules,
//     e.g. "*/10 * * * *". NOT scheduled by the change that adds this file.
//   * Manual / test:
//       curl -X POST https://<project>.supabase.co/functions/v1/moderation-sweep \
//         -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY"
//
// Auth: same pattern as expire-bounties / send-expo-push -- verify_jwt is
// disabled in config.toml and the function requires the service role key as a
// bearer token (it reads auth.users and writes notifications for arbitrary
// admins).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { bearerMatchesSecret } from '../_shared/secret-compare.ts';
import {
  raiseChatContactAlerts,
  type ChatContactAlertsClient,
  type ChatContactAlertsOutcome,
} from '../_shared/chat-contact-alerts.ts';
import {
  forwardReportSubmittedEvents,
  type PostHogEvent,
} from '../_shared/report-submitted-events.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

interface ModerationAlert {
  id: string;
  alert_key: string;
  threshold_key: string;
  bounty_id: string | null;
  poster_id: string | null;
  severity: string;
  summary: string;
  detail: Record<string, unknown>;
  created_at: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[moderation-sweep] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
    return jsonResponse({ error: 'Server misconfiguration' }, 500);
  }

  // Require the service role key as a bearer token (verify_jwt is off at the
  // gateway, so this check is the auth boundary for the function itself).
  const auth = req.headers.get('Authorization') ?? '';
  if (!bearerMatchesSecret(auth, serviceRoleKey)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // Auth-only probe from public.ops_smoke_check_edge_auth(): proves the
  // caller's credential is accepted without running a sweep.
  if (req.headers.get('x-auth-probe') === '1') {
    return jsonResponse({ ok: true, probe: true });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  try {
    // Runs first so its alerts are returned (and delivered) by this sweep.
    let chatContact: ChatContactAlertsOutcome | { skipped: true } = { skipped: true };
    if ((Deno.env.get('CHAT_CONTACT_ALERTS') ?? 'on').toLowerCase() !== 'off') {
      chatContact = await raiseChatContactAlerts(chatContactClient(supabaseAdmin));
      if ('error' in chatContact && chatContact.error) {
        console.error('[moderation-sweep] chat contact scan failed (non-fatal)', chatContact.error);
        // The detail stays in the function log; the response only says it failed.
        chatContact = { ...chatContact, error: 'failed (see function logs)' };
      }
    }

    const { data: sweepData, error: sweepErr } = await supabaseAdmin.rpc('run_moderation_sweep');
    if (sweepErr) {
      console.error('[moderation-sweep] run_moderation_sweep error', sweepErr);
      return jsonResponse({ error: sweepErr.message }, 500);
    }

    let reportEvents: Awaited<ReturnType<typeof forwardReportSubmittedEvents>>;
    try {
      reportEvents = await forwardReportSubmittedEvents(supabaseAdmin, sendPostHogBatch);
    } catch (e) {
      reportEvents = { pending: 0, sent: 0, marked: 0, error: String(e) };
    }
    if (reportEvents.error) {
      console.error('[moderation-sweep] report_submitted forwarding failed (non-fatal)', reportEvents.error);
    }

    const alerts = (sweepData as ModerationAlert[] | null) ?? [];
    if (alerts.length === 0) {
      return jsonResponse({ ok: true, alerts_created: 0, notified: 0, report_events: reportEvents, chat_contact: chatContact });
    }

    let delivered = 0;

    for (const alert of alerts) {
      // public.fn_notify_admins picks recipients from admin_recipients by
      // severity, writes the outbox row (push + in-app bell via
      // process-notification) and, for critical/high, sends the email itself
      // so it never depends on a push token.
      const { data: result, error: notifyErr } = await supabaseAdmin.rpc('fn_notify_admins', {
        p_type: 'moderation_alert',
        p_severity: alert.severity,
        p_title: severityTitle(alert.severity),
        p_body: alert.summary,
        p_data: {
          alert_id: alert.id,
          threshold: alert.threshold_key,
          bounty_id: alert.bounty_id,
          ...alert.detail,
        },
        p_bounty_id: alert.bounty_id,
      });
      if (notifyErr) {
        console.error(`[moderation-sweep] fn_notify_admins failed for ${alert.id}`, notifyErr);
        continue;
      }
      if (((result as { recipients?: number } | null)?.recipients ?? 0) === 0) {
        console.warn(`[moderation-sweep] no admin_recipients row accepts ${alert.severity}; ${alert.id} not delivered`);
        continue;
      }
      delivered += 1;
    }

    return jsonResponse({ ok: true, alerts_created: alerts.length, notified: delivered, report_events: reportEvents, chat_contact: chatContact });
  } catch (err) {
    console.error('[moderation-sweep] unexpected error', err);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
});

// The service-role queries chat-contact-alerts needs. Reads only the columns it
// uses; the message text stays in this function and is never stored.
// deno-lint-ignore no-explicit-any
function chatContactClient(supabaseAdmin: any): ChatContactAlertsClient {
  return {
    recentMessages: (sinceIso, limit) =>
      supabaseAdmin
        .from('messages')
        .select('id, conversation_id, sender_id, text, created_at')
        .gte('created_at', sinceIso)
        .is('deleted_at', null)
        .is('event_type', null)
        .order('created_at', { ascending: true })
        .limit(limit),
    conversations: ids => supabaseAdmin.from('conversations').select('id, bounty_id').in('id', ids),
    bounties: ids => supabaseAdmin.from('bounties').select('id, poster_id, accepted_by').in('id', ids),
    profiles: ids => supabaseAdmin.from('profiles').select('id, username, is_internal').in('id', ids),
    insertAlerts: rows =>
      supabaseAdmin.from('moderation_alerts').upsert(rows, { onConflict: 'alert_key', ignoreDuplicates: true }),
  };
}

// Resolves true only when PostHog accepted the batch, so unaccepted reports
// stay uncaptured and are retried on the next run.
async function sendPostHogBatch(events: PostHogEvent[]): Promise<boolean> {
  const apiKey = Deno.env.get('POSTHOG_PROJECT_API_KEY');
  if (!apiKey) return false;
  const host = Deno.env.get('POSTHOG_HOST') ?? 'https://us.i.posthog.com';
  try {
    const res = await fetch(`${host}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ api_key: apiKey, batch: events }),
    });
    return res.ok;
  } catch (e) {
    console.error('[moderation-sweep] PostHog batch failed (non-fatal)', e);
    return false;
  }
}

function severityTitle(severity: string): string {
  switch (severity) {
    case 'critical':
      return 'Critical moderation alert';
    case 'high':
      return 'Suspicious marketplace activity';
    default:
      return 'Moderation alert';
  }
}
