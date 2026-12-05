-- =====================================================================
-- Phone calls between a poster and the helper they hired, through a
-- Bounty phone number, so neither side ever sees the other's number.
--
-- HOW A CALL WORKS (Twilio Programmable Voice; Twilio Proxy is closed to new
-- customers, so the masking is ours)
--   1. In the app, Sam taps Call. The `calls` edge function runs
--      fn_call_start: permission, rate limits, busy checks, then a
--      call_sessions row in 'dialing' that lives 2 minutes.
--   2. The app opens the phone's own dialer on the Bounty number. Twilio
--      receives the call and asks `calls-webhook`, which runs
--      fn_call_claim_inbound(From, CallSid): Sam's verified number finds his
--      'dialing' row, permission is checked again, the row moves to
--      'ringing', and Maria gets an "is calling you" push.
--   3. Twilio rings Maria from the Bounty number. When she answers she hears
--      "Bounty call from Sam about <job>. Press 1 to talk." Only pressing 1
--      moves the row to 'connected', so a voicemail greeting can never count
--      as answered.
--   4. Twilio's callbacks end the row: completed, missed, declined,
--      canceled or failed (fn_call_apply_event, once per provider event).
--      A missed call writes Maria an in-app notice and a push.
--   Calling the Bounty number back from the phone's recent calls reaches the
--   last person who called you in the past 24 hours, if calls between you
--   are still allowed (same fn_call_start checks, entry_point 'phone_callback').
--
-- WHO MAY CALL WHOM (fn_call_eligibility), the same rule both ways
--   * Only the job's poster and the helper they hired (bounties.accepted_by).
--     No calls before hiring; never an applicant, a rejected or not-chosen
--     helper, or anyone else.
--   * While the job is in_progress or cancellation_requested, and for
--     fn_call_after_completion_window() (7 days) after it completes. Never
--     after it is cancelled, archived or deleted.
--   * Not while a dispute is open or under review (messages and support only).
--   * Not if either has blocked the other, or either account is suspended or
--     gone.
--   * Both need a verified number in user_call_numbers; the person called
--     must have calls switched on. Quiet hours: the call isn't placed.
--
-- PRIVACY
--   * user_call_numbers is readable by the service role only. The app sees
--     "verified, ends in 42" through rpc_my_call_number.
--   * call_sessions holds no phone numbers. Its two participants can read
--     their own rows (RLS) and get live updates; nobody but the service role
--     writes.
--   * Nothing is recorded.
--
-- Additive only: three new tables, new functions, one cron job, and the
-- notification type list rebuilt as a superset (+ call_missed, call_incoming).
-- Nothing existing is altered in shape.
--
-- Deploy order: this migration, then the `calls` and `calls-webhook` edge
-- functions and process-notification (which learns the two call types).
-- Rollback: supabase/rollbacks/production/20261201120000_poster_hunter_calls.down.sql
-- =====================================================================

BEGIN;

-- ─── 0. Preconditions ───────────────────────────────────────────────────────
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(f, ', ') INTO v_missing
  FROM (VALUES ('public.is_blocked_pair(uuid,uuid)'),
               ('public.is_account_active(uuid)')) AS x(f)
  WHERE to_regprocedure(f) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'poster hunter calls: missing function(s): %', v_missing;
  END IF;

  SELECT string_agg(c, ', ') INTO v_missing
  FROM (VALUES ('bounties.accepted_by'), ('bounties.poster_id'), ('bounties.completed_at'),
               ('profiles.quiet_hours_start'), ('profiles.notification_timezone'),
               ('bounty_disputes.bounty_id'), ('notifications_outbox.recipients')) AS x(c)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = split_part(c, '.', 1)
      AND column_name = split_part(c, '.', 2));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'poster hunter calls: missing column(s): %', v_missing;
  END IF;
END $$;

-- ─── 1. Verified numbers (service role only) ────────────────────────────────
CREATE TABLE IF NOT EXISTS public.user_call_numbers (
  user_id       uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  -- US/Canada only (Bounty is US-only): +1, then a NANP area code and exchange.
  phone_e164    text NOT NULL CHECK (phone_e164 ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  verified_at   timestamptz NOT NULL DEFAULT now(),
  -- Off = nobody can call this person. They can still make calls.
  calls_enabled boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- One account per number, so a call to the Bounty number from it routes to
-- exactly one person. A new verification of a number moves it (the SMS code
-- proves who holds the phone now; see fn_call_number_upsert).
CREATE UNIQUE INDEX IF NOT EXISTS user_call_numbers_phone_key ON public.user_call_numbers (phone_e164);

ALTER TABLE public.user_call_numbers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_call_numbers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_call_numbers TO service_role;

COMMENT ON TABLE public.user_call_numbers IS
  'Verified phone numbers for Bounty calls. Service role only: never returned to a client except as the last 4 digits (rpc_my_call_number).';

-- ─── 2. Call sessions ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.call_sessions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bounty_id             uuid NOT NULL REFERENCES public.bounties(id) ON DELETE CASCADE,
  -- SET NULL: a deleted account's call history stays with the other side.
  caller_id             uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  recipient_id          uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  caller_role           text NOT NULL CHECK (caller_role IN ('poster', 'hunter')),
  entry_point           text NOT NULL DEFAULT 'unknown'
                          CHECK (entry_point IN ('thread_header', 'job_page', 'call_sheet', 'call_back', 'phone_callback', 'unknown')),
  status                text NOT NULL DEFAULT 'dialing'
                          CHECK (status IN ('dialing', 'ringing', 'connected', 'completed', 'missed', 'declined', 'canceled', 'failed')),
  ended_reason          text CHECK (ended_reason IS NULL OR ended_reason IN (
                          'hung_up', 'no_answer', 'busy', 'not_confirmed', 'pressed_other',
                          'caller_canceled', 'superseded', 'caller_hung_up', 'not_dialed',
                          'permission_revoked', 'recipient_busy', 'provider_error',
                          'abandoned')),
  provider              text NOT NULL DEFAULT 'twilio',
  -- The caller's leg into the Bounty number (Twilio CallSid). Never a phone number.
  provider_call_id      text,
  -- The leg Twilio placed to the recipient.
  provider_dial_call_id text,
  started_at            timestamptz NOT NULL DEFAULT now(),
  ringing_at            timestamptz,
  answered_at           timestamptz,
  ended_at              timestamptz,
  duration_seconds      integer CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  -- How long a 'dialing' row waits for the caller's phone to reach Twilio.
  expires_at            timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
  missed_notified_at    timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_sessions_two_people CHECK (caller_id IS NULL OR recipient_id IS NULL OR caller_id <> recipient_id),
  CONSTRAINT call_sessions_connected_has_answer CHECK (status NOT IN ('connected', 'completed') OR answered_at IS NOT NULL),
  CONSTRAINT call_sessions_terminal_has_end CHECK (status IN ('dialing', 'ringing', 'connected') OR ended_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_provider_call_key
  ON public.call_sessions (provider_call_id) WHERE provider_call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS call_sessions_caller_created ON public.call_sessions (caller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS call_sessions_recipient_created ON public.call_sessions (recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS call_sessions_bounty_created ON public.call_sessions (bounty_id, created_at DESC);
CREATE INDEX IF NOT EXISTS call_sessions_live ON public.call_sessions (status, created_at)
  WHERE status IN ('dialing', 'ringing', 'connected');

DROP TRIGGER IF EXISTS trg_call_sessions_updated_at ON public.call_sessions;
CREATE TRIGGER trg_call_sessions_updated_at
  BEFORE UPDATE ON public.call_sessions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.call_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.call_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.call_sessions TO authenticated;
GRANT ALL ON TABLE public.call_sessions TO service_role;

DROP POLICY IF EXISTS call_sessions_participant_read ON public.call_sessions;
CREATE POLICY call_sessions_participant_read ON public.call_sessions
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = caller_id OR (SELECT auth.uid()) = recipient_id);

COMMENT ON TABLE public.call_sessions IS
  'One row per Bounty call attempt. Server-authoritative: only the service role writes (calls / calls-webhook). Participants read their own rows.';

-- ─── 3. Provider events, for idempotent webhooks ───────────────────────────
CREATE TABLE IF NOT EXISTS public.call_provider_events (
  id              bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  call_session_id uuid NOT NULL REFERENCES public.call_sessions(id) ON DELETE CASCADE,
  -- e.g. 'dial:CA..:no-answer'. Twilio retries a callback that timed out;
  -- the second copy hits this key and changes nothing.
  event_key       text NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_session_id, event_key)
);

ALTER TABLE public.call_provider_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.call_provider_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.call_provider_events TO service_role;

-- ─── 4. Notification types: the repo's list + call_missed, call_incoming ────
-- Rebuilt from 20261128200000_notify_offers_not_chosen.sql, the latest list
-- in the repo. Compare the target's live list first: a type live there but
-- missing here would be dropped, and the ADD fails if rows of it exist.
-- Also carries 'support_reply' from the open support-chat PR (#1062,
-- 20261202120000_posthog_support_tickets.sql), which rebuilds this same
-- constraint and lists the two call types in turn: both write the same
-- union, so neither can drop the other's types whatever the apply order.
-- Allowing a type before its feature ships is harmless.
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[
  'application', 'acceptance', 'completion', 'payment', 'message', 'follow',
  'cancellation_request', 'cancellation_accepted', 'cancellation_rejected',
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created',
  'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed',
  'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated',
  'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled',
  'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed',
  'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled',
  'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge',
  'application_pending_reminder', 'application_expired', 'rating_reminder',
  'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter',
  'bounty_location_nudge', 'application_closure_digest',
  'proof_consent_request',
  'moderation_alert',
  'offer_not_chosen',
  'support_reply',
  'call_missed',
  'call_incoming'
]::text[]));

-- ─── 5. Rules ───────────────────────────────────────────────────────────────

-- How long after a job completes the two can still call. One place to change.
CREATE OR REPLACE FUNCTION public.fn_call_after_completion_window()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog'
AS $function$ SELECT interval '7 days' $function$;

-- Is the person in their own quiet hours right now? Same rule as
-- process-notification's isInQuietHours: minutes since midnight in their
-- notification_timezone, wrapping midnight when start > end.
CREATE OR REPLACE FUNCTION public.fn_call_in_quiet_hours(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_start smallint;
  v_end   smallint;
  v_tz    text;
  v_now   integer;
BEGIN
  SELECT p.quiet_hours_start, p.quiet_hours_end, p.notification_timezone
    INTO v_start, v_end, v_tz
  FROM public.profiles p WHERE p.id = p_user_id;
  IF v_start IS NULL OR v_end IS NULL OR v_tz IS NULL OR v_start = v_end THEN
    RETURN false;
  END IF;
  BEGIN
    v_now := (EXTRACT(hour FROM now() AT TIME ZONE v_tz) * 60 + EXTRACT(minute FROM now() AT TIME ZONE v_tz))::integer;
  EXCEPTION WHEN OTHERS THEN
    RETURN false; -- an unknown time zone never blocks a call
  END;
  IF v_start < v_end THEN
    RETURN v_now >= v_start AND v_now < v_end;
  END IF;
  RETURN v_now >= v_start OR v_now < v_end;
END;
$function$;

-- May p_caller_id call p_recipient_id about p_bounty_id right now?
-- {allowed, reason, caller_role, recipient_role}. Reasons, in the order they
-- are checked: not_participants, not_hired, job_closed, dispute_open,
-- account_inactive (the caller), unavailable (recipient gone/suspended or a
-- block either way; deliberately one word so a block is never revealed),
-- caller_no_phone, caller_calls_off, recipient_no_phone (no number or calls
-- off: also one word).
CREATE OR REPLACE FUNCTION public.fn_call_eligibility(p_bounty_id uuid, p_caller_id uuid, p_recipient_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_poster         uuid;
  v_hunter         uuid;
  v_status         text;
  v_closed_at      timestamptz;
  v_other          uuid;
  v_caller_role    text;
  v_recipient_role text;
  v_caller_on      boolean;
BEGIN
  IF p_bounty_id IS NULL OR p_caller_id IS NULL OR p_recipient_id IS NULL OR p_caller_id = p_recipient_id THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_participants');
  END IF;

  SELECT COALESCE(b.poster_id, b.user_id), b.accepted_by, b.status::text,
         -- completed_at is timestamp without time zone, in UTC, on the live
         -- databases (see 20261124184705); the cast also accepts timestamptz.
         COALESCE(b.completed_at::timestamp AT TIME ZONE 'UTC', b.updated_at)
    INTO v_poster, v_hunter, v_status, v_closed_at
  FROM public.bounties b
  WHERE b.id = p_bounty_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_participants');
  END IF;

  IF p_caller_id = v_poster THEN
    v_caller_role := 'poster'; v_recipient_role := 'hunter'; v_other := p_recipient_id;
  ELSIF p_recipient_id = v_poster THEN
    v_caller_role := 'hunter'; v_recipient_role := 'poster'; v_other := p_caller_id;
  ELSE
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_participants');
  END IF;

  -- The non-poster side must be the hired helper. An applicant (pending,
  -- rejected or not chosen) gets 'not_hired'; anyone else 'not_participants'.
  IF v_hunter IS NULL OR v_other <> v_hunter THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', CASE WHEN EXISTS (
                       SELECT 1 FROM public.bounty_requests r
                       WHERE r.bounty_id = p_bounty_id AND r.hunter_id = v_other)
                     THEN 'not_hired' ELSE 'not_participants' END,
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;

  IF v_status IN ('in_progress', 'cancellation_requested') THEN
    NULL;
  ELSIF v_status = 'completed' AND v_closed_at IS NOT NULL
        AND v_closed_at > now() - public.fn_call_after_completion_window() THEN
    NULL;
  ELSE
    RETURN jsonb_build_object('allowed', false, 'reason', 'job_closed',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;

  IF EXISTS (SELECT 1 FROM public.bounty_disputes d
             WHERE d.bounty_id = p_bounty_id AND d.status IN ('open', 'under_review')) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'dispute_open',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;

  -- is_account_active() is true for a missing profile, so check existence too.
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_caller_id)
     OR NOT public.is_account_active(p_caller_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'account_inactive',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_recipient_id)
     OR NOT public.is_account_active(p_recipient_id)
     OR public.is_blocked_pair(p_caller_id, p_recipient_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'unavailable',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;

  -- The caller's own number first. Checking the other person first would
  -- deadlock two people who both lack a number: each would be told "they
  -- can't take calls" and neither would ever be asked to add theirs.
  SELECT n.calls_enabled INTO v_caller_on FROM public.user_call_numbers n WHERE n.user_id = p_caller_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'caller_no_phone',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;
  IF NOT v_caller_on THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'caller_calls_off',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_call_numbers n
                 WHERE n.user_id = p_recipient_id AND n.calls_enabled) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'recipient_no_phone',
      'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
  END IF;

  RETURN jsonb_build_object('allowed', true, 'reason', null,
    'caller_role', v_caller_role, 'recipient_role', v_recipient_role);
END;
$function$;

-- Is p_user_id the poster or hired helper on a job where calls are possible
-- now? Gates sending a phone-verification text, so SMS can't be triggered by
-- accounts that could never make or take a call.
CREATE OR REPLACE FUNCTION public.fn_call_user_has_callable_job(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.bounties b
    WHERE b.accepted_by IS NOT NULL
      AND (b.accepted_by = p_user_id OR COALESCE(b.poster_id, b.user_id) = p_user_id)
      AND (b.status::text IN ('in_progress', 'cancellation_requested')
           OR (b.status::text = 'completed'
               AND COALESCE(b.completed_at::timestamp AT TIME ZONE 'UTC', b.updated_at)
                   > now() - public.fn_call_after_completion_window())))
$function$;

-- ─── 6. What the app may call ───────────────────────────────────────────────

-- Can I call this person about this job? Drives the Call button.
CREATE OR REPLACE FUNCTION public.rpc_call_availability(p_bounty_id uuid, p_other_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_me     uuid := auth.uid();
  v_result jsonb;
BEGIN
  IF v_me IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_signed_in');
  END IF;
  v_result := public.fn_call_eligibility(p_bounty_id, v_me, p_other_user_id);
  IF (v_result ->> 'allowed')::boolean AND public.fn_call_in_quiet_hours(p_other_user_id) THEN
    v_result := v_result || jsonb_build_object('allowed', false, 'reason', 'quiet_hours');
  END IF;
  RETURN v_result;
END;
$function$;

-- My calling number, as the app may see it.
CREATE OR REPLACE FUNCTION public.rpc_my_call_number()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT COALESCE(
    (SELECT jsonb_build_object('has_phone', true, 'last4', right(n.phone_e164, 4),
                               'calls_enabled', n.calls_enabled, 'verified_at', n.verified_at)
     FROM public.user_call_numbers n WHERE n.user_id = auth.uid()),
    jsonb_build_object('has_phone', false, 'last4', null, 'calls_enabled', false, 'verified_at', null))
$function$;

CREATE OR REPLACE FUNCTION public.rpc_set_calls_enabled(p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not signed in' USING ERRCODE = '42501';
  END IF;
  UPDATE public.user_call_numbers
     SET calls_enabled = COALESCE(p_enabled, calls_enabled), updated_at = now()
   WHERE user_id = auth.uid();
  RETURN public.rpc_my_call_number();
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_remove_call_number()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not signed in' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.user_call_numbers WHERE user_id = auth.uid();
  RETURN public.rpc_my_call_number();
END;
$function$;

-- ─── 7. Server side (service role: the calls / calls-webhook functions) ─────

-- Store a number Twilio Verify just approved for p_user_id. The code proves
-- who holds the phone now, so the number moves off any other account.
CREATE OR REPLACE FUNCTION public.fn_call_number_upsert(p_user_id uuid, p_phone_e164 text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF p_user_id IS NULL OR p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' THEN
    RAISE EXCEPTION 'invalid phone number' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.user_call_numbers WHERE phone_e164 = p_phone_e164 AND user_id <> p_user_id;
  INSERT INTO public.user_call_numbers (user_id, phone_e164, verified_at, calls_enabled)
  VALUES (p_user_id, p_phone_e164, now(), true)
  ON CONFLICT (user_id) DO UPDATE
    SET phone_e164 = EXCLUDED.phone_e164, verified_at = now(), calls_enabled = true, updated_at = now();
  RETURN jsonb_build_object('has_phone', true, 'last4', right(p_phone_e164, 4), 'calls_enabled', true);
END;
$function$;

-- Serialise everything that decides whether two people may start a call, so
-- a double tap, or both people tapping at once, can't both get through.
-- Locks are per person, always taken in the same order.
CREATE OR REPLACE FUNCTION public.fn_call_lock_people(p_a uuid, p_b uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('call_person:' || LEAST(p_a, p_b)::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('call_person:' || GREATEST(p_a, p_b)::text, 0));
END;
$function$;

-- Start a call: checks, then a 'dialing' row. {ok, reason?, session_id?, ...}
-- Refusal reasons beyond fn_call_eligibility's: quiet_hours,
-- they_are_calling_you, you_are_on_a_call, busy, too_soon, rate_limited.
CREATE OR REPLACE FUNCTION public.fn_call_start(
  p_caller_id    uuid,
  p_bounty_id    uuid,
  p_recipient_id uuid,
  p_entry_point  text DEFAULT 'unknown'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_elig  jsonb;
  v_entry text := CASE WHEN p_entry_point IN ('thread_header', 'job_page', 'call_sheet', 'call_back', 'phone_callback')
                       THEN p_entry_point ELSE 'unknown' END;
  v_id    uuid;
BEGIN
  v_elig := public.fn_call_eligibility(p_bounty_id, p_caller_id, p_recipient_id);
  IF NOT (v_elig ->> 'allowed')::boolean THEN
    RETURN v_elig || jsonb_build_object('ok', false);
  END IF;

  PERFORM public.fn_call_lock_people(p_caller_id, p_recipient_id);

  -- A 'dialing' row whose 2 minutes are up is dead; close it before counting.
  UPDATE public.call_sessions
     SET status = 'failed', ended_reason = 'not_dialed', ended_at = now()
   WHERE status = 'dialing' AND expires_at < now()
     AND (caller_id IN (p_caller_id, p_recipient_id));

  IF public.fn_call_in_quiet_hours(p_recipient_id) THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'quiet_hours');
  END IF;

  -- Both tapped Call at once: the second one is told to pick up instead.
  IF EXISTS (SELECT 1 FROM public.call_sessions s
             WHERE s.caller_id = p_recipient_id AND s.recipient_id = p_caller_id
               AND s.status IN ('dialing', 'ringing')) THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'they_are_calling_you');
  END IF;

  IF EXISTS (SELECT 1 FROM public.call_sessions s
             WHERE s.status IN ('ringing', 'connected')
               AND (s.caller_id = p_caller_id OR s.recipient_id = p_caller_id)) THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'you_are_on_a_call');
  END IF;

  IF EXISTS (SELECT 1 FROM public.call_sessions s
             WHERE (s.recipient_id = p_recipient_id AND s.status IN ('ringing', 'connected'))
                OR (s.caller_id = p_recipient_id AND s.status IN ('dialing', 'ringing', 'connected'))) THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'busy');
  END IF;

  -- No ringing someone again within 2 minutes of a call they didn't take.
  IF EXISTS (SELECT 1 FROM public.call_sessions s
             WHERE s.caller_id = p_caller_id AND s.recipient_id = p_recipient_id
               AND s.status IN ('missed', 'declined')
               AND s.ended_at > now() - interval '2 minutes') THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'too_soon');
  END IF;

  -- Rate limits. Rings count against the person called; starts that never
  -- rang anyone only against the caller's hourly cap.
  IF (SELECT count(*) FROM public.call_sessions s
      WHERE s.caller_id = p_caller_id AND s.recipient_id = p_recipient_id
        AND s.ringing_at > now() - interval '10 minutes') >= 3
     OR (SELECT count(*) FROM public.call_sessions s
         WHERE s.caller_id = p_caller_id AND s.ringing_at > now() - interval '24 hours') >= 20
     OR (SELECT count(*) FROM public.call_sessions s
         WHERE s.caller_id = p_caller_id AND s.created_at > now() - interval '1 hour') >= 30 THEN
    RETURN v_elig || jsonb_build_object('ok', false, 'allowed', false, 'reason', 'rate_limited');
  END IF;

  -- A second tap replaces the first, still-dialing attempt.
  UPDATE public.call_sessions
     SET status = 'canceled', ended_reason = 'superseded', ended_at = now()
   WHERE caller_id = p_caller_id AND status = 'dialing';

  INSERT INTO public.call_sessions (bounty_id, caller_id, recipient_id, caller_role, entry_point, status, expires_at)
  VALUES (p_bounty_id, p_caller_id, p_recipient_id, v_elig ->> 'caller_role', v_entry, 'dialing', now() + interval '2 minutes')
  RETURNING id INTO v_id;

  RETURN v_elig || jsonb_build_object('ok', true, 'session_id', v_id, 'entry_point', v_entry);
END;
$function$;

-- The caller cancels from the app. A 'dialing' row ends here; a ringing or
-- connected one is returned with its CallSid so the edge function can hang
-- up through Twilio, whose callback then ends the row.
CREATE OR REPLACE FUNCTION public.fn_call_cancel(p_session_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_s public.call_sessions%ROWTYPE;
BEGIN
  SELECT * INTO v_s FROM public.call_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_s.caller_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_s.status = 'dialing' THEN
    UPDATE public.call_sessions
       SET status = 'canceled', ended_reason = 'caller_canceled', ended_at = now()
     WHERE id = p_session_id;
    RETURN jsonb_build_object('ok', true, 'changed', true, 'previous', 'dialing', 'status', 'canceled',
      'bounty_id', v_s.bounty_id, 'caller_id', v_s.caller_id, 'recipient_id', v_s.recipient_id,
      'caller_role', v_s.caller_role, 'entry_point', v_s.entry_point);
  END IF;
  RETURN jsonb_build_object('ok', true, 'changed', false, 'status', v_s.status,
    'provider_call_id', CASE WHEN v_s.status IN ('ringing', 'connected') THEN v_s.provider_call_id END);
END;
$function$;

-- In-app notice + push for a call the recipient didn't take. Once per call.
-- Never raises: a notice failure must not undo a call state change.
CREATE OR REPLACE FUNCTION public.fn_call_notify_missed(p_session_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_s      public.call_sessions%ROWTYPE;
  v_caller text;
  v_job    text;
  v_title  text;
  v_body   text;
  v_data   jsonb;
BEGIN
  UPDATE public.call_sessions SET missed_notified_at = now()
   WHERE id = p_session_id AND missed_notified_at IS NULL AND recipient_id IS NOT NULL AND caller_id IS NOT NULL
  RETURNING * INTO v_s;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') INTO v_caller FROM public.profiles p WHERE p.id = v_s.caller_id;
  SELECT NULLIF(btrim(b.title), '') INTO v_job FROM public.bounties b WHERE b.id = v_s.bounty_id;

  v_title := 'Missed call';
  v_body  := COALESCE(v_caller, CASE WHEN v_s.caller_role = 'poster' THEN 'The poster' ELSE 'Your helper' END)
          || ' called you'
          || CASE WHEN v_job IS NULL THEN '' ELSE ' about ''' || v_job || '''' END
          || '. Open the chat to call back or send a message.';
  v_data := jsonb_build_object(
    'type', 'call_missed',
    'bountyId', v_s.bounty_id,
    'callSessionId', v_s.id,
    'otherUserId', v_s.caller_id,
    -- The recipient's side of the job, for the thread link.
    'role', CASE WHEN v_s.caller_role = 'poster' THEN 'hunter' ELSE 'poster' END
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.notification_channel_preferences p
    WHERE p.user_id = v_s.recipient_id AND p.category = 'messages' AND p.channel = 'in_app' AND p.enabled = false
  ) THEN
    INSERT INTO public.notifications (user_id, type, category, title, body, data, read, count)
    VALUES (v_s.recipient_id, 'call_missed', 'messages', v_title, v_body, v_data, false, 1);
  END IF;

  -- process-notification applies push preferences and quiet hours.
  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (jsonb_build_array(v_s.recipient_id), v_title, v_body,
          v_data || jsonb_build_object('skipInApp', true), v_s.bounty_id::text);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_call_notify_missed: no notice for call %: %', p_session_id, SQLERRM;
END;
$function$;

-- "Sam is calling you" push while the phone rings. Push only, not kept.
CREATE OR REPLACE FUNCTION public.fn_call_notify_incoming(p_session_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_s      public.call_sessions%ROWTYPE;
  v_caller text;
  v_job    text;
BEGIN
  SELECT * INTO v_s FROM public.call_sessions WHERE id = p_session_id;
  IF NOT FOUND OR v_s.recipient_id IS NULL THEN
    RETURN;
  END IF;
  SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') INTO v_caller FROM public.profiles p WHERE p.id = v_s.caller_id;
  SELECT NULLIF(btrim(b.title), '') INTO v_job FROM public.bounties b WHERE b.id = v_s.bounty_id;

  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(v_s.recipient_id),
    COALESCE(v_caller, CASE WHEN v_s.caller_role = 'poster' THEN 'The poster' ELSE 'Your helper' END) || ' is calling you',
    CASE WHEN v_job IS NULL THEN 'Answer the call from Bounty.' ELSE 'About ''' || v_job || '''. Answer the call from Bounty.' END,
    jsonb_build_object(
      'type', 'call_incoming',
      'bountyId', v_s.bounty_id,
      'callSessionId', v_s.id,
      'otherUserId', v_s.caller_id,
      'role', CASE WHEN v_s.caller_role = 'poster' THEN 'hunter' ELSE 'poster' END,
      'skipInApp', true),
    v_s.bounty_id::text);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_call_notify_incoming: no push for call %: %', p_session_id, SQLERRM;
END;
$function$;

-- A call reached the Bounty number. Find (or, for a call back, create) the
-- session it belongs to and move it to 'ringing'. Returns what the webhook
-- needs to place the second leg, including the recipient's number.
-- {ok, reason?, session_id, recipient_phone, caller_name, recipient_name, job_title, ...}
CREATE OR REPLACE FUNCTION public.fn_call_claim_inbound(p_from_e164 text, p_call_sid text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_user   uuid;
  v_s      public.call_sessions%ROWTYPE;
  v_prev   public.call_sessions%ROWTYPE;
  v_start  jsonb;
  v_elig   jsonb;
  v_phone  text;
  v_replay boolean := false;
BEGIN
  IF p_call_sid IS NULL OR p_call_sid = '' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_request');
  END IF;

  -- A retried webhook for the same call answers the same way, and says it
  -- changed nothing (so no second "ringing" event or push).
  SELECT * INTO v_s FROM public.call_sessions WHERE provider_call_id = p_call_sid;
  v_replay := FOUND;
  IF v_replay AND v_s.status NOT IN ('ringing', 'connected') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ended', 'session_id', v_s.id, 'changed', false);
  END IF;

  IF NOT v_replay THEN
    SELECT n.user_id INTO v_user FROM public.user_call_numbers n WHERE n.phone_e164 = p_from_e164;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'unknown_number');
    END IF;

    SELECT * INTO v_s FROM public.call_sessions s
    WHERE s.caller_id = v_user AND s.status = 'dialing' AND s.expires_at >= now()
    ORDER BY s.created_at DESC LIMIT 1;

    IF NOT FOUND THEN
      -- Calling back: the latest call to them they didn't take, last 24 hours.
      SELECT * INTO v_prev FROM public.call_sessions s
      WHERE s.recipient_id = v_user AND s.caller_id IS NOT NULL
        AND s.status IN ('missed', 'declined', 'canceled') AND s.ringing_at IS NOT NULL
        AND s.created_at > now() - interval '24 hours'
      ORDER BY s.created_at DESC LIMIT 1;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'no_pending_call');
      END IF;
      v_start := public.fn_call_start(v_user, v_prev.bounty_id, v_prev.caller_id, 'phone_callback');
      IF NOT (v_start ->> 'ok')::boolean THEN
        RETURN v_start;
      END IF;
      SELECT * INTO v_s FROM public.call_sessions WHERE id = (v_start ->> 'session_id')::uuid;
    END IF;

    PERFORM public.fn_call_lock_people(v_s.caller_id, v_s.recipient_id);
    SELECT * INTO v_s FROM public.call_sessions WHERE id = v_s.id FOR UPDATE;
    IF v_s.status <> 'dialing' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'ended', 'session_id', v_s.id);
    END IF;

    -- Permission may have changed since the tap (a dispute, a block, the job ended).
    v_elig := public.fn_call_eligibility(v_s.bounty_id, v_s.caller_id, v_s.recipient_id);
    IF NOT (v_elig ->> 'allowed')::boolean THEN
      UPDATE public.call_sessions
         SET status = 'failed', ended_reason = 'permission_revoked', ended_at = now(), provider_call_id = p_call_sid
       WHERE id = v_s.id;
      RETURN v_elig || jsonb_build_object('ok', false, 'session_id', v_s.id, 'changed', true, 'status', 'failed',
        'ended_reason', 'permission_revoked');
    END IF;

    IF EXISTS (SELECT 1 FROM public.call_sessions s
               WHERE s.id <> v_s.id AND s.status IN ('ringing', 'connected')
                 AND (s.caller_id = v_s.recipient_id OR s.recipient_id = v_s.recipient_id)) THEN
      UPDATE public.call_sessions
         SET status = 'failed', ended_reason = 'recipient_busy', ended_at = now(), provider_call_id = p_call_sid
       WHERE id = v_s.id;
      RETURN jsonb_build_object('ok', false, 'reason', 'busy', 'session_id', v_s.id, 'changed', true,
        'status', 'failed', 'ended_reason', 'recipient_busy');
    END IF;

    UPDATE public.call_sessions
       SET status = 'ringing', ringing_at = now(), provider_call_id = p_call_sid
     WHERE id = v_s.id
    RETURNING * INTO v_s;
    PERFORM public.fn_call_notify_incoming(v_s.id);
  END IF;

  SELECT n.phone_e164 INTO v_phone FROM public.user_call_numbers n
  WHERE n.user_id = v_s.recipient_id AND n.calls_enabled;
  IF v_phone IS NULL THEN
    UPDATE public.call_sessions
       SET status = 'failed', ended_reason = 'permission_revoked', ended_at = now()
     WHERE id = v_s.id AND status = 'ringing';
    RETURN jsonb_build_object('ok', false, 'reason', 'recipient_no_phone', 'session_id', v_s.id,
      'changed', true, 'status', 'failed', 'ended_reason', 'permission_revoked');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'changed', NOT v_replay,
    'status', v_s.status,
    'session_id', v_s.id,
    'bounty_id', v_s.bounty_id,
    'caller_id', v_s.caller_id,
    'recipient_id', v_s.recipient_id,
    'caller_role', v_s.caller_role,
    'entry_point', v_s.entry_point,
    'recipient_phone', v_phone,
    'caller_name', (SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') FROM public.profiles p WHERE p.id = v_s.caller_id),
    'recipient_name', (SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') FROM public.profiles p WHERE p.id = v_s.recipient_id),
    'job_title', (SELECT NULLIF(btrim(b.title), '') FROM public.bounties b WHERE b.id = v_s.bounty_id)
  );
END;
$function$;

-- Apply one provider event, once. Forward only: dialing -> ringing ->
-- connected -> an end state; an end state never changes. 'connected' only
-- from 'ringing'; 'completed' only after 'connected' (otherwise it is a
-- missed call that was never confirmed). Returns {changed, previous, status,
-- ...} so the webhook sends analytics only for a real change.
CREATE OR REPLACE FUNCTION public.fn_call_apply_event(
  p_session_id   uuid,
  p_event_key    text,
  p_status       text,
  p_ended_reason text DEFAULT NULL,
  p_duration     integer DEFAULT NULL,
  p_dial_call_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_s      public.call_sessions%ROWTYPE;
  v_old    text;
  v_final  text := p_status;
  v_reason text := p_ended_reason;
  v_rows   integer;
BEGIN
  IF p_status NOT IN ('connected', 'completed', 'missed', 'declined', 'canceled', 'failed') THEN
    RAISE EXCEPTION 'fn_call_apply_event: unknown status %', p_status USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.call_provider_events (call_session_id, event_key)
  VALUES (p_session_id, p_event_key)
  ON CONFLICT (call_session_id, event_key) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('changed', false, 'duplicate', true);
  END IF;

  SELECT * INTO v_s FROM public.call_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('changed', false, 'reason', 'not_found');
  END IF;
  v_old := v_s.status;

  IF v_old NOT IN ('dialing', 'ringing', 'connected') THEN
    RETURN jsonb_build_object('changed', false, 'status', v_old);
  END IF;

  IF v_final = 'connected' THEN
    IF v_old <> 'ringing' THEN
      RETURN jsonb_build_object('changed', false, 'status', v_old);
    END IF;
    UPDATE public.call_sessions
       SET status = 'connected', answered_at = now(),
           provider_dial_call_id = COALESCE(p_dial_call_id, provider_dial_call_id)
     WHERE id = p_session_id
    RETURNING * INTO v_s;
  ELSE
    IF v_old = 'connected' THEN
      -- Once both people talked, however it ends, the call happened.
      v_final := 'completed';
      v_reason := COALESCE(v_reason, 'hung_up');
    ELSIF v_final = 'completed' THEN
      v_final := 'missed';
      v_reason := COALESCE(NULLIF(v_reason, 'hung_up'), 'not_confirmed');
    END IF;
    UPDATE public.call_sessions
       SET status = v_final,
           ended_reason = v_reason,
           ended_at = now(),
           provider_dial_call_id = COALESCE(p_dial_call_id, provider_dial_call_id),
           duration_seconds = CASE
             WHEN v_final = 'completed' THEN GREATEST(0, COALESCE(p_duration, EXTRACT(epoch FROM now() - answered_at)::integer))
             ELSE NULL END
     WHERE id = p_session_id
    RETURNING * INTO v_s;

    IF v_final IN ('missed', 'declined') OR (v_final = 'canceled' AND v_s.ringing_at IS NOT NULL) THEN
      PERFORM public.fn_call_notify_missed(p_session_id);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'changed', true,
    'previous', v_old,
    'status', v_s.status,
    'ended_reason', v_s.ended_reason,
    'duration_seconds', v_s.duration_seconds,
    'session_id', v_s.id,
    'bounty_id', v_s.bounty_id,
    'caller_id', v_s.caller_id,
    'recipient_id', v_s.recipient_id,
    'caller_role', v_s.caller_role,
    'entry_point', v_s.entry_point);
END;
$function$;

-- Every 5 minutes: close what no callback will close. Returns counts.
CREATE OR REPLACE FUNCTION public.fn_call_sweep()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_not_dialed integer;
  v_ringing    integer;
  v_connected  integer;
  v_events     integer;
BEGIN
  -- Tapped Call, never dialed.
  UPDATE public.call_sessions
     SET status = 'failed', ended_reason = 'not_dialed', ended_at = now()
   WHERE status = 'dialing' AND expires_at < now();
  GET DIAGNOSTICS v_not_dialed = ROW_COUNT;

  -- Twilio stops ringing after 25 seconds; 5 minutes means a lost callback.
  UPDATE public.call_sessions
     SET status = 'failed', ended_reason = 'abandoned', ended_at = now()
   WHERE status = 'ringing' AND ringing_at < now() - interval '5 minutes';
  GET DIAGNOSTICS v_ringing = ROW_COUNT;

  -- Calls are capped at 60 minutes (<Dial timeLimit>).
  UPDATE public.call_sessions
     SET status = 'completed', ended_reason = 'abandoned', ended_at = now(),
         duration_seconds = LEAST(3600, GREATEST(0, EXTRACT(epoch FROM now() - answered_at)::integer))
   WHERE status = 'connected' AND answered_at < now() - interval '65 minutes';
  GET DIAGNOSTICS v_connected = ROW_COUNT;

  DELETE FROM public.call_provider_events WHERE received_at < now() - interval '30 days';
  GET DIAGNOSTICS v_events = ROW_COUNT;

  RETURN jsonb_build_object('not_dialed', v_not_dialed, 'abandoned_ringing', v_ringing,
    'abandoned_connected', v_connected, 'events_pruned', v_events);
END;
$function$;

-- ─── 8. Grants ──────────────────────────────────────────────────────────────
-- Supabase grants EXECUTE to anon directly on every new function, so each is
-- revoked from anon by name, not only from PUBLIC.
REVOKE ALL ON FUNCTION public.fn_call_after_completion_window() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_in_quiet_hours(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_eligibility(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_user_has_callable_job(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_number_upsert(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_lock_people(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_start(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_cancel(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_notify_missed(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_notify_incoming(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_claim_inbound(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_apply_event(uuid, text, text, text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_sweep() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fn_call_eligibility(uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_user_has_callable_job(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_number_upsert(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_start(uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_cancel(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_claim_inbound(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_apply_event(uuid, text, text, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_call_sweep() TO service_role;

REVOKE ALL ON FUNCTION public.rpc_call_availability(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_my_call_number() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_set_calls_enabled(boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_remove_call_number() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_call_availability(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_my_call_number() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_calls_enabled(boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_remove_call_number() TO authenticated;

-- ─── 9. Live updates + the sweep ────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables
                     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'call_sessions') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.call_sessions;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'call-sessions-sweep';
    PERFORM cron.schedule(
      'call-sessions-sweep', '3-59/5 * * * *',
      $cron$SELECT public.fn_call_sweep(); SELECT public.record_job_heartbeat('call-sessions-sweep');$cron$
    );
  END IF;
END $$;

COMMIT;
