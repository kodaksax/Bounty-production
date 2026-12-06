-- Reverts 20261203180000_account_flagged_person_property.sql.
--
-- 1. Restores enqueue_analytics_person_snapshot() as it was live on
--    2026-12-03 (md5 2eb13857c7ce21c0175db7551981c1ae; the
--    20261124200000 definition), so new snapshots stop carrying
--    account_flagged.
-- 2. Restores trg_queue_profile_analytics_snapshot without account_status.
-- 3. Drops the backfill function.
--
-- PostHog keeps person properties it was sent: `$set` from later snapshots
-- does not remove account_flagged. To clear it in PostHog as well, send
-- `$unset: ['account_flagged']` for the persons that have it.
-- Outbox rows already enqueued still carry the key until they are re-snapshot.

BEGIN;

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
    'is_internal', COALESCE(
      COALESCE(v_profile.is_internal, false)
      OR public.is_internal_analytics_email(v_profile.email),
      false
    )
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

DROP TRIGGER IF EXISTS trg_queue_profile_analytics_snapshot ON public.profiles;
CREATE TRIGGER trg_queue_profile_analytics_snapshot
  AFTER INSERT OR UPDATE OF email, primary_role, onboarding_completed, onboarding_completed_at,
    stripe_identity_status, id_verification_status, stripe_connect_charges_enabled,
    stripe_connect_payouts_enabled, location, is_internal
  ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.queue_profile_analytics_snapshot();

DROP FUNCTION IF EXISTS public.backfill_account_flagged_person_property(boolean, boolean);

COMMIT;
