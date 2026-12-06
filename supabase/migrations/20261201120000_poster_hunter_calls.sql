-- =====================================================================
-- Phone calls between a poster and the helper they hired, on the phones'
-- own dialers. No phone provider: Bounty hands the caller the other
-- person's verified number, and the call goes phone to phone.
--
-- HOW A CALL WORKS
--   1. In the app, Sam taps Call. The app runs rpc_call_reveal_number:
--      the same rules as the Call button (fn_call_eligibility), plus the
--      other person's quiet hours. If allowed, the server logs the reveal
--      (call_number_reveals) and returns Maria's verified number.
--   2. The app opens the phone's dialer on that number. Bounty never sees
--      the call itself: whether it was answered, or how long it lasted.
--
-- NUMBERS ARE SHARED, NOT MASKED. Each side sees the other's real number
-- (in the dialer, the call log, and as caller ID) and keeps it after the
-- job. The terms of service cover this. The rules below decide only when
-- the Call button works, not who can phone whom once a number is known.
--
-- WHO MAY CALL WHOM (fn_call_eligibility), the same rule both ways
--   * Only the job's poster and the helper they hired (bounties.accepted_by).
--     No calls before hiring; never an applicant, a rejected or not-chosen
--     helper, or anyone else.
--   * Only while the job is in_progress or cancellation_requested AND its
--     money is held right now (fn_bounty_funding_held, the predicate behind
--     the "money is held" line: v1 wallet escrow, v2 authorized/captured
--     Stripe payment, v3 funding). So never on an honor bounty, an unfunded
--     or refunded one, or after completion (the money has been released).
--   * Not while a dispute is open or under review (messages and support only).
--   * Not if either has blocked the other, or either account is suspended or
--     gone.
--   * Both need a phone number verified with Supabase Auth
--     (auth.users.phone with phone_confirmed_at), so nobody gets a number
--     without sharing their own, and a number typed in without a code is
--     never handed out. The person called must not have switched calls off.
--   * Not during the other person's quiet hours.
--
-- PRIVACY
--   * Numbers stay in auth.users; nothing here copies them. The app sees
--     its own as "verified, ends in 42" (rpc_my_call_number) and the other
--     person's only from rpc_call_reveal_number, at the moment of a call.
--   * call_number_reveals records who got whose number, for which job, and
--     when: for support and safety reports. It holds no phone numbers and
--     is readable by the service role only.
--
-- Additive only: two new tables and new functions. Nothing existing is
-- altered. Rollback:
--   supabase/rollbacks/production/20261201120000_poster_hunter_calls.down.sql
-- =====================================================================

BEGIN;

-- ─── 0. Preconditions ───────────────────────────────────────────────────────
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(f, ', ') INTO v_missing
  FROM (VALUES ('public.is_blocked_pair(uuid,uuid)'),
               ('public.is_account_active(uuid)'),
               ('public.fn_bounty_funding_held(uuid)')) AS x(f)
  WHERE to_regprocedure(f) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'poster hunter calls: missing function(s): %', v_missing;
  END IF;

  SELECT string_agg(c, ', ') INTO v_missing
  FROM (VALUES ('public.bounties.accepted_by'), ('public.bounties.poster_id'),
               ('public.profiles.quiet_hours_start'), ('public.profiles.notification_timezone'),
               ('public.bounty_disputes.bounty_id'),
               ('auth.users.phone'), ('auth.users.phone_confirmed_at')) AS x(c)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = split_part(c, '.', 1)
      AND table_name = split_part(c, '.', 2)
      AND column_name = split_part(c, '.', 3));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'poster hunter calls: missing column(s): %', v_missing;
  END IF;
END $$;

-- ─── 1. The on/off switch (service role only) ───────────────────────────────
-- No row = calls on. Off = nobody can get this person's number through the
-- Call button. They can still call (and so share their own number).
CREATE TABLE IF NOT EXISTS public.user_call_settings (
  user_id       uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  calls_enabled boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_call_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_call_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_call_settings TO service_role;

COMMENT ON TABLE public.user_call_settings IS
  'Whether the people a user works with can get their number through the Call button. No row = on. Read and written only through rpc_my_call_number / rpc_set_calls_enabled.';

-- ─── 2. Who got whose number (service role only) ────────────────────────────
CREATE TABLE IF NOT EXISTS public.call_number_reveals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bounty_id    uuid NOT NULL REFERENCES public.bounties(id) ON DELETE CASCADE,
  -- SET NULL: a deleted account's history stays with the other side.
  caller_id    uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  recipient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  caller_role  text NOT NULL CHECK (caller_role IN ('poster', 'hunter')),
  entry_point  text NOT NULL DEFAULT 'unknown'
                 CHECK (entry_point IN ('thread_header', 'job_page', 'call_sheet', 'unknown')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS call_number_reveals_bounty_created ON public.call_number_reveals (bounty_id, created_at DESC);
CREATE INDEX IF NOT EXISTS call_number_reveals_caller_created ON public.call_number_reveals (caller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS call_number_reveals_recipient_created ON public.call_number_reveals (recipient_id, created_at DESC);

ALTER TABLE public.call_number_reveals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.call_number_reveals FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.call_number_reveals TO service_role;

COMMENT ON TABLE public.call_number_reveals IS
  'One row each time the Call button handed someone the other person''s phone number (rpc_call_reveal_number). No phone numbers. For support and safety reports; service role only.';

-- ─── 3. Rules ───────────────────────────────────────────────────────────────

-- The person's phone number as verified by Supabase Auth, in E.164, or null.
-- auth.users.phone is stored without the '+'. A number added but not yet
-- confirmed with its code (phone_change) never counts.
CREATE OR REPLACE FUNCTION public.fn_call_verified_phone(p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT '+' || d
  FROM (
    SELECT regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g') AS d
    FROM auth.users u
    WHERE u.id = p_user_id AND u.phone_confirmed_at IS NOT NULL
  ) x
  WHERE length(d) BETWEEN 8 AND 15
$function$;

CREATE OR REPLACE FUNCTION public.fn_call_enabled(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT COALESCE((SELECT s.calls_enabled FROM public.user_call_settings s WHERE s.user_id = p_user_id), true)
$function$;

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
-- are checked: not_participants, not_hired, job_closed, not_funded,
-- dispute_open, account_inactive (the caller), unavailable (recipient
-- gone/suspended or a block either way; deliberately one word so a block is
-- never revealed), caller_no_phone, caller_calls_off, recipient_no_phone (no
-- verified number or calls off: also one word).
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
  v_other          uuid;
  v_caller_role    text;
  v_recipient_role text;
  v_roles          jsonb;
BEGIN
  IF p_bounty_id IS NULL OR p_caller_id IS NULL OR p_recipient_id IS NULL OR p_caller_id = p_recipient_id THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_participants');
  END IF;

  SELECT COALESCE(b.poster_id, b.user_id), b.accepted_by, b.status::text
    INTO v_poster, v_hunter, v_status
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
  v_roles := jsonb_build_object('caller_role', v_caller_role, 'recipient_role', v_recipient_role);

  -- The non-poster side must be the hired helper. An applicant (pending,
  -- rejected or not chosen) gets 'not_hired'; anyone else 'not_participants'.
  IF v_hunter IS NULL OR v_other <> v_hunter THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', CASE WHEN EXISTS (
                       SELECT 1 FROM public.bounty_requests r
                       WHERE r.bounty_id = p_bounty_id AND r.hunter_id = v_other)
                     THEN 'not_hired' ELSE 'not_participants' END) || v_roles;
  END IF;

  IF v_status NOT IN ('in_progress', 'cancellation_requested') THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'job_closed') || v_roles;
  END IF;

  -- The money must be held for this job right now. Being in progress is not
  -- enough on its own: trg_bounties_enforce_funding_before_work only guards
  -- pay-at-accept bounties, and honor bounties never hold money.
  IF NOT public.fn_bounty_funding_held(p_bounty_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_funded') || v_roles;
  END IF;

  IF EXISTS (SELECT 1 FROM public.bounty_disputes d
             WHERE d.bounty_id = p_bounty_id AND d.status IN ('open', 'under_review')) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'dispute_open') || v_roles;
  END IF;

  -- is_account_active() is true for a missing profile, so check existence too.
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_caller_id)
     OR NOT public.is_account_active(p_caller_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'account_inactive') || v_roles;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_recipient_id)
     OR NOT public.is_account_active(p_recipient_id)
     OR public.is_blocked_pair(p_caller_id, p_recipient_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'unavailable') || v_roles;
  END IF;

  -- The caller's own number first. Checking the other person first would
  -- deadlock two people who both lack a number: each would be told "they
  -- can't take calls" and neither would ever be asked to verify theirs.
  IF public.fn_call_verified_phone(p_caller_id) IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'caller_no_phone') || v_roles;
  END IF;
  IF NOT public.fn_call_enabled(p_caller_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'caller_calls_off') || v_roles;
  END IF;
  IF public.fn_call_verified_phone(p_recipient_id) IS NULL OR NOT public.fn_call_enabled(p_recipient_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'recipient_no_phone') || v_roles;
  END IF;

  RETURN jsonb_build_object('allowed', true, 'reason', null) || v_roles;
END;
$function$;

-- ─── 4. What the app may call ───────────────────────────────────────────────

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

-- The tap on Call: the same checks again (never trusting an earlier answer),
-- then the other person's number, logged. {ok, phone, caller_role} or
-- {ok: false, reason}.
CREATE OR REPLACE FUNCTION public.rpc_call_reveal_number(p_bounty_id uuid, p_other_user_id uuid, p_entry_point text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_me     uuid := auth.uid();
  v_check  jsonb;
  v_phone  text;
  v_entry  text;
BEGIN
  IF v_me IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_signed_in');
  END IF;
  v_check := public.rpc_call_availability(p_bounty_id, p_other_user_id);
  IF NOT COALESCE((v_check ->> 'allowed')::boolean, false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', COALESCE(v_check ->> 'reason', 'unavailable'));
  END IF;

  v_phone := public.fn_call_verified_phone(p_other_user_id);
  IF v_phone IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'recipient_no_phone');
  END IF;

  v_entry := CASE WHEN p_entry_point IN ('thread_header', 'job_page', 'call_sheet') THEN p_entry_point ELSE 'unknown' END;
  INSERT INTO public.call_number_reveals (bounty_id, caller_id, recipient_id, caller_role, entry_point)
  VALUES (p_bounty_id, v_me, p_other_user_id, v_check ->> 'caller_role', v_entry);

  RETURN jsonb_build_object('ok', true, 'phone', v_phone, 'caller_role', v_check ->> 'caller_role');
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
  SELECT jsonb_build_object(
    'has_phone', v.phone IS NOT NULL,
    'last4', CASE WHEN v.phone IS NOT NULL THEN right(v.phone, 4) END,
    'calls_enabled', public.fn_call_enabled(auth.uid()))
  FROM (SELECT public.fn_call_verified_phone(auth.uid()) AS phone) v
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
  IF p_enabled IS NOT NULL THEN
    INSERT INTO public.user_call_settings (user_id, calls_enabled, updated_at)
    VALUES (auth.uid(), p_enabled, now())
    ON CONFLICT (user_id) DO UPDATE SET calls_enabled = EXCLUDED.calls_enabled, updated_at = now();
  END IF;
  RETURN public.rpc_my_call_number();
END;
$function$;

-- ─── 5. Grants ──────────────────────────────────────────────────────────────
-- Supabase grants EXECUTE to anon directly on every new function, so each is
-- revoked from anon by name, not only from PUBLIC.
REVOKE ALL ON FUNCTION public.fn_call_verified_phone(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_enabled(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_in_quiet_hours(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_call_eligibility(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_call_eligibility(uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_call_availability(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_call_reveal_number(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_my_call_number() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_set_calls_enabled(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_call_availability(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_call_reveal_number(uuid, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_my_call_number() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_calls_enabled(boolean) TO authenticated;

COMMIT;
