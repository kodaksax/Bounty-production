-- Payment velocity: 5 failed wallet top-ups in 24 h (was 3).
--
-- Owner decision 2026-12-05. 20261203120000_wallet_two_balances.sql created
-- record_payment_failure() with "2+ fraud declines or 3+ failed wallet top-ups
-- in 24 h -> suspended + payment_velocity review row". That migration is
-- already applied, so the threshold changes here. Only the top-up count
-- changes; the fraud-decline rule (2 in 24 h) and everything else in the
-- function body are copied unchanged.
--
-- CREATE OR REPLACE keeps the function's owner and grants (backend-only:
-- no EXECUTE for anon, authenticated or PUBLIC).
--
-- Rollback: supabase/rollbacks/{production,staging}/20261206120000_wallet_velocity_five_topups.down.sql
-- (the same function with the threshold back at 3).

BEGIN;

CREATE OR REPLACE FUNCTION public.record_payment_failure(
  p_user_id           uuid,
  p_stripe_event_id   text,
  p_payment_intent_id text,
  p_purpose           text,
  p_failure_code      text,
  p_decline_code      text,
  p_is_fraud          boolean
)
RETURNS TABLE(suspended boolean, fraud_declines integer, top_up_failures integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_fraud     integer;
  v_topups    integer;
  v_suspended boolean := false;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'record_payment_failure: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL OR p_stripe_event_id IS NULL THEN
    RAISE EXCEPTION 'record_payment_failure: user and event id are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.wallet_payment_failures
    (user_id, stripe_event_id, payment_intent_id, purpose, failure_code, decline_code, is_fraud)
  VALUES
    (p_user_id, p_stripe_event_id, p_payment_intent_id, p_purpose, p_failure_code, p_decline_code,
     COALESCE(p_is_fraud, false))
  ON CONFLICT (stripe_event_id) DO NOTHING;

  SELECT count(*) FILTER (WHERE f.is_fraud)::int,
         count(*) FILTER (WHERE f.purpose = 'wallet_deposit')::int
    INTO v_fraud, v_topups
    FROM public.wallet_payment_failures f
   WHERE f.user_id = p_user_id
     AND f.created_at > now() - interval '24 hours';

  IF v_fraud >= 2 OR v_topups >= 5 THEN
    UPDATE public.profiles
       SET account_status = 'suspended', updated_at = now()
     WHERE id = p_user_id AND account_status = 'active';
    v_suspended := FOUND;

    INSERT INTO public.trust_review_queue (kind, reason_code, poster_id, status, facts)
    VALUES ('payment_velocity',
            CASE WHEN v_fraud >= 2 THEN 'fraud_declines' ELSE 'top_up_failures' END,
            p_user_id, 'open',
            jsonb_build_object('fraud_declines_24h', v_fraud, 'top_up_failures_24h', v_topups,
                               'last_payment_intent_id', p_payment_intent_id,
                               'suspended_by_rule', v_suspended))
    ON CONFLICT (poster_id) WHERE kind = 'payment_velocity' AND status <> 'resolved' DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_suspended, v_fraud, v_topups;
END;
$function$;

COMMIT;
