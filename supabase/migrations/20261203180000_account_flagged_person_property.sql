-- account_flagged person property (funnel report fixes, 2026-12-03).
--
-- Why: suspended and banned accounts counted as external users in the
-- 2026-12-03 funnel report. PostHog had no way to tell them
-- apart. account_flagged is true when profiles.account_status is 'suspended'
-- or 'banned', false otherwise, and is synced exactly like lifetime_* and
-- is_internal: enqueue_analytics_person_snapshot() writes it into
-- analytics_person_outbox and process-analytics-person sends the outbox
-- properties as `$set` unchanged, so no edge function deploy is needed.
--
-- 1. enqueue_analytics_person_snapshot() is the live prod definition
--    (md5 2eb13857c7ce21c0175db7551981c1ae on 2026-12-03, identical to
--    20261124200000's) plus the one key.
-- 2. trg_queue_profile_analytics_snapshot also fires on account_status, so a
--    suspension, ban or reinstatement re-syncs the person. Until now it did
--    not: changing account_status never reached PostHog.
-- 3. backfill_account_flagged_person_property(p_dry_run, p_flagged_only)
--    re-enqueues current accounts once. With p_dry_run = true (the default)
--    it only reports counts and writes nothing. Applying this migration
--    enqueues nothing by itself.
--
-- Rollback: supabase/rollbacks/production/20261203180000_account_flagged_person_property.down.sql

-- ── Person snapshot ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.enqueue_analytics_person_snapshot(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_posted bigint;
  v_paid_posted bigint;
  v_claimed bigint;
  v_completed bigint;
  v_gmv numeric(14, 2);
  v_spend numeric(14, 2);
  v_earnings numeric(14, 2);
  v_behavior_role text;
  v_properties jsonb;
BEGIN
  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    count(*) FILTER (WHERE metric = 'bounties_posted'),
    count(*) FILTER (WHERE metric = 'paid_bounties_posted'),
    count(*) FILTER (WHERE metric = 'bounties_claimed'),
    count(*) FILTER (WHERE metric = 'bounties_completed'),
    COALESCE(sum(amount) FILTER (WHERE metric = 'lifetime_gmv'), 0),
    COALESCE(sum(amount) FILTER (WHERE metric = 'lifetime_spend'), 0),
    COALESCE(sum(amount) FILTER (WHERE metric = 'lifetime_earnings'), 0)
  INTO v_posted, v_paid_posted, v_claimed, v_completed, v_gmv, v_spend, v_earnings
  FROM public.analytics_user_facts
  WHERE user_id = p_user_id;

  v_behavior_role := CASE
    WHEN v_posted > 0 AND v_claimed > 0 THEN 'both'
    WHEN v_posted > 0 THEN 'poster'
    WHEN v_claimed > 0 THEN 'hunter'
    ELSE v_profile.primary_role
  END;

  v_properties := jsonb_build_object(
    'role', v_behavior_role,
    'signup_date', v_profile.created_at,
    'onboarding_completed_at', v_profile.onboarding_completed_at,
    'bounties_posted', v_posted,
    'paid_bounties_posted', v_paid_posted,
    'bounties_claimed', v_claimed,
    'bounties_completed', v_completed,
    -- Credited to BOTH poster and hunter: never sum across persons.
    'lifetime_gmv', v_gmv,
    'lifetime_spend', v_spend,
    'lifetime_earnings', v_earnings,
    'is_identity_verified', (
      COALESCE(v_profile.stripe_identity_status = 'verified', false)
      OR COALESCE(v_profile.id_verification_status = 'verified', false)
    ),
    'has_payment_method', EXISTS (
      SELECT 1 FROM public.payment_methods WHERE user_id = p_user_id
    ),
    'has_stripe_connect', (
      COALESCE(v_profile.stripe_connect_charges_enabled, false)
      AND COALESCE(v_profile.stripe_connect_payouts_enabled, false)
    ),
    'home_region', public.coarse_analytics_region(v_profile.location),
    -- `false OR NULL` is NULL, and a NULL here would ship as JSON `null`
    -- rather than a boolean, breaking any PostHog filter/insight that expects
    -- true/false. v_profile.is_internal is NOT NULL DEFAULT false and
    -- is_internal_analytics_email() already COALESCEs its own argument (both
    -- verified against the live prod definitions on 2026-09-28), so this can
    -- never actually be NULL today -- the outer COALESCE is defense-in-depth
    -- against either of those assumptions changing later, not a live bug fix.
    'is_internal', COALESCE(
      COALESCE(v_profile.is_internal, false)
      OR public.is_internal_analytics_email(v_profile.email),
      false
    ),
    -- Suspended or banned by an admin (admin-profiles updateStatus). Exclude
    -- these from "external users" alongside is_internal. account_status is
    -- NOT NULL with a CHECK, so the COALESCE is defense-in-depth only.
    'account_flagged', COALESCE(v_profile.account_status IN ('suspended', 'banned'), false)
  );

  INSERT INTO public.analytics_person_outbox (
    user_id, properties, status, attempts, scheduled_at, last_error, updated_at
  ) VALUES (
    p_user_id, v_properties, 'pending', 0, NULL, NULL, now()
  )
  ON CONFLICT (user_id) DO UPDATE SET
    properties = EXCLUDED.properties,
    status = 'pending',
    attempts = 0,
    scheduled_at = NULL,
    last_error = NULL,
    updated_at = EXCLUDED.updated_at;
END;
$function$;

-- ── Re-sync on suspend / ban / reinstate ────────────────────────────────────
-- The column list is the live prod one (2026-12-03) plus account_status.
DROP TRIGGER IF EXISTS trg_queue_profile_analytics_snapshot ON public.profiles;
CREATE TRIGGER trg_queue_profile_analytics_snapshot
  AFTER INSERT OR UPDATE OF email, primary_role, onboarding_completed, onboarding_completed_at,
    stripe_identity_status, id_verification_status, stripe_connect_charges_enabled,
    stripe_connect_payouts_enabled, location, is_internal, account_status
  ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.queue_profile_analytics_snapshot();

-- ── One-time backfill (dry run first) ───────────────────────────────────────
-- One row per value of account_flagged:
--   persons      profiles with that value
--   needs_sync   of those, persons whose outbox payload does not carry it yet
--   enqueued     what this call enqueued (0 on a dry run)
-- p_flagged_only = true limits the run to flagged accounts (the 21); false
-- also sends account_flagged = false to everyone else, so PostHog filters can
-- use `= false` rather than "is not set". The outbox drains 100 persons a
-- minute (drain-analytics-person-outbox): a full run over every profile takes
-- (profiles / 100) minutes to reach PostHog.
CREATE OR REPLACE FUNCTION public.backfill_account_flagged_person_property(
  p_dry_run boolean DEFAULT true,
  p_flagged_only boolean DEFAULT false
)
RETURNS TABLE (account_flagged boolean, persons bigint, needs_sync bigint, enqueued bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user uuid;
BEGIN
  CREATE TEMP TABLE _account_flagged_backfill ON COMMIT DROP AS
  SELECT
    p.id AS user_id,
    (p.account_status IN ('suspended', 'banned')) AS flagged,
    (o.properties -> 'account_flagged') IS DISTINCT FROM
      to_jsonb(p.account_status IN ('suspended', 'banned')) AS needs_sync
  FROM public.profiles p
  LEFT JOIN public.analytics_person_outbox o ON o.user_id = p.id;

  IF NOT p_dry_run THEN
    FOR v_user IN
      SELECT b.user_id FROM _account_flagged_backfill b
      WHERE b.needs_sync AND (b.flagged OR NOT p_flagged_only)
    LOOP
      PERFORM public.enqueue_analytics_person_snapshot(v_user);
    END LOOP;
  END IF;

  RETURN QUERY
    SELECT
      b.flagged,
      count(*),
      count(*) FILTER (WHERE b.needs_sync),
      CASE WHEN p_dry_run THEN 0::bigint
        ELSE count(*) FILTER (WHERE b.needs_sync AND (b.flagged OR NOT p_flagged_only))
      END
    FROM _account_flagged_backfill b
    GROUP BY b.flagged
    ORDER BY b.flagged DESC;

  DROP TABLE _account_flagged_backfill;
END;
$function$;

REVOKE ALL ON FUNCTION public.backfill_account_flagged_person_property(boolean, boolean)
  FROM PUBLIC, anon, authenticated;
