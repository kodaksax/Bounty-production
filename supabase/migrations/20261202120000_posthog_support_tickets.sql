-- PostHog Support: the link between a PostHog ticket and a Bounty account.
--
-- Conversations live in PostHog (Support > Tickets). PostHog knows the
-- person's distinct_id (the Supabase user id) but not which job a ticket is
-- about, where in the app it was opened, or the person's role. This table
-- records that once, when support-conversations or poster-web opens a ticket,
-- so:
--   - the admin user page can list someone's support conversations with a
--     link straight to each ticket in PostHog;
--   - support-reply-webhook can find whom to notify when the team replies
--     (PostHog's reply event carries the ticket id, not the customer);
--   - "conversations by role / entry point / platform / job status" can be
--     answered without parsing message text.
--
-- Written only by edge functions (service role). Admins read it; nobody else
-- does: a person's own conversations come from PostHog under their verified
-- identity.
--
-- Also adds:
--   - support_rate_events, the per-account / per-device / per-IP counters
--     support-conversations rate-limits on (service role only);
--   - 'support_reply' to notifications_type_check (push + in-app row when the
--     team replies). The list below is the live list as of 2026-12-02 (prod
--     and staging identical) plus 'support_reply'.

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  posthog_ticket_id         uuid NOT NULL UNIQUE,
  -- Signed-in tickets. SET NULL keeps the ticket row (and its PostHog link)
  -- if the account is deleted.
  user_id                   uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  -- Guest tickets: a SHA-256 of the device's widget session id (the id itself
  -- is a bearer secret and is never stored) and the email the guest gave so a
  -- reply can reach them.
  guest_session_hash        text,
  guest_email               text,
  channel                   text NOT NULL DEFAULT 'app' CHECK (channel IN ('app', 'web')),
  entry_point               text NOT NULL DEFAULT 'other',
  bounty_id                 uuid REFERENCES public.bounties(id) ON DELETE SET NULL,
  bounty_status_at_open     text,
  bounty_relation           text CHECK (bounty_relation IS NULL OR bounty_relation IN ('poster', 'hunter', 'applicant')),
  user_role                 text,
  app_platform              text,
  app_version               text,
  environment               text,
  status                    text,
  last_customer_message_at  timestamptz,
  last_team_reply_at        timestamptz,
  team_reply_count          integer NOT NULL DEFAULT 0,
  -- The last team message a notification went out for, so a webhook retried
  -- by PostHog notifies once.
  last_notified_message_id  text,
  -- At most one reply email per ticket per 30 minutes, so a live back-and-
  -- forth in the app does not also fill the inbox.
  last_reply_emailed_at     timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_tickets_user_idx ON public.support_tickets (user_id, created_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS support_tickets_bounty_idx ON public.support_tickets (bounty_id) WHERE bounty_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS support_tickets_created_idx ON public.support_tickets (created_at DESC);

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS support_tickets_admin_select ON public.support_tickets;
CREATE POLICY support_tickets_admin_select ON public.support_tickets
  FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.support_tickets FROM anon, authenticated;
REVOKE ALL ON public.support_tickets FROM anon;

COMMENT ON TABLE public.support_tickets IS
  'One row per PostHog Support ticket opened from the app or website: whose it is, the job and entry point, role, platform. Written by support-conversations / poster-web, read by admins and support-reply-webhook. Conversation content lives in PostHog only.';

-- ── rate limiting ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.support_rate_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_rate_events_bucket_idx ON public.support_rate_events (bucket, created_at DESC);

ALTER TABLE public.support_rate_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.support_rate_events FROM anon, authenticated;

COMMENT ON TABLE public.support_rate_events IS
  'Counters for support-conversations rate limits (bucket = u:<user id>:msg|new, g:<guest session hash>:msg|new, ip:<ip hash>:msg|new). Service role only. Rows older than a day are pruned by the function itself.';

-- ── notification type ─────────────────────────────────────────────────────
-- The list also carries 'call_missed' and 'call_incoming' from the open
-- masked-calls PR (#1054, 20261201120000_poster_hunter_calls.sql), which
-- rebuilds this same constraint and lists 'support_reply' in turn. Both
-- migrations write the same union, so whichever is applied second cannot
-- drop the other's types (a validated ADD would otherwise fail on existing
-- rows, or silently refuse the other feature's notifications). Allowing a
-- type before its feature ships is harmless. Keep the two lists identical.

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[
  'application', 'acceptance', 'completion', 'payment', 'message', 'follow',
  'cancellation_request', 'cancellation_accepted', 'cancellation_rejected',
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created',
  'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update',
  'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry',
  'dispute_escalated', 'account_warning', 'account_restricted',
  'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed',
  'bank_disconnected', 'payout_method_changed',
  'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled',
  'marketing_promo', 'reconciliation_alert', 'reconciliation_digest',
  'bounty_quality_nudge', 'application_pending_reminder', 'application_expired',
  'rating_reminder', 'application_bounty_closed', 'payout_setup_required',
  'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest',
  'proof_consent_request', 'moderation_alert', 'offer_not_chosen',
  'support_reply',
  'call_missed', 'call_incoming'
]::text[]));
