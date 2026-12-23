-- Rollback for 20261223180000_drop_uuid_dispute_hold_overloads.sql (staging)
-- Puts back both uuid overloads exactly as staging had them on 2026-12-23
-- (bodies from pg_get_functiondef, CRLF normalised) with the same grants
-- (owner postgres, EXECUTE for service_role only). Note: this brings back
-- PGRST203 for both RPCs, so the admin console can no longer resolve disputes.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_close_dispute_hold(p_dispute_id uuid, p_new_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id UUID; v_hold_amount NUMERIC; v_poster_id UUID; v_current_status TEXT;
BEGIN
  IF p_new_status NOT IN ('resolved_hunter_wins','resolved_poster_wins','cancelled','resolved','closed') THEN
    RAISE EXCEPTION 'Invalid resolution status for fn_close_dispute_hold: %', p_new_status USING ERRCODE = 'P0001';
  END IF;
  SELECT bounty_id, hold_amount, status INTO v_bounty_id, v_hold_amount, v_current_status
    FROM public.bounty_disputes WHERE id = p_dispute_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dispute % not found', p_dispute_id USING ERRCODE = 'P0002'; END IF;
  UPDATE public.bounty_disputes SET status = p_new_status, hold_amount = 0 WHERE id = p_dispute_id;
  IF v_hold_amount IS NULL OR v_hold_amount <= 0 THEN RETURN; END IF;
  IF v_bounty_id IS NULL THEN RETURN; END IF;
  SELECT user_id INTO v_poster_id FROM public.bounties WHERE id = v_bounty_id;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.profiles SET balance_on_hold = GREATEST(0, balance_on_hold - v_hold_amount) WHERE id = v_poster_id;
  IF p_new_status = 'resolved_hunter_wins' THEN
    UPDATE public.profiles SET balance = GREATEST(0, balance - v_hold_amount), updated_at = NOW() WHERE id = v_poster_id;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_close_dispute_hold(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_close_dispute_hold(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_open_dispute_hold(p_dispute_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id UUID; v_existing_hold NUMERIC; v_poster_id UUID;
  v_bounty_amount NUMERIC; v_hold_amount NUMERIC; v_poster_balance NUMERIC;
BEGIN
  SELECT bounty_id, hold_amount INTO v_bounty_id, v_existing_hold
    FROM public.bounty_disputes WHERE id = p_dispute_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dispute % not found', p_dispute_id USING ERRCODE = 'P0002'; END IF;
  IF v_existing_hold > 0 THEN RETURN; END IF;
  IF v_bounty_id IS NULL THEN RETURN; END IF;
  SELECT user_id, amount INTO v_poster_id, v_bounty_amount FROM public.bounties WHERE id = v_bounty_id;
  IF NOT FOUND OR v_bounty_amount IS NULL OR v_bounty_amount <= 0 THEN RETURN; END IF;
  SELECT balance INTO v_poster_balance FROM public.profiles WHERE id = v_poster_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_hold_amount := LEAST(v_bounty_amount, GREATEST(0, COALESCE(v_poster_balance, 0)));
  IF v_hold_amount <= 0 THEN RETURN; END IF;
  UPDATE public.profiles SET balance_on_hold = balance_on_hold + v_hold_amount WHERE id = v_poster_id;
  UPDATE public.bounty_disputes SET hold_amount = v_hold_amount WHERE id = p_dispute_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_open_dispute_hold(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_open_dispute_hold(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
