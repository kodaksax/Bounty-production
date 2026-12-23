-- Rollback for 20261223180000_drop_uuid_dispute_hold_overloads.sql (production)
-- Puts back fn_open_dispute_hold(uuid) exactly as production had it on
-- 2026-12-23 (body from pg_get_functiondef, CRLF normalised) with the same
-- grants (owner postgres, EXECUTE for service_role only). Production never had
-- fn_close_dispute_hold(uuid, text). Note: this brings back PGRST203 for the
-- fn_open_dispute_hold RPC.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_open_dispute_hold(p_dispute_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id    UUID;
  v_existing_hold NUMERIC;
  v_poster_id    UUID;
  v_bounty_amount NUMERIC;
  v_hold_amount  NUMERIC;
  v_poster_balance NUMERIC;
BEGIN
  -- Lock the dispute row; bail early if hold already placed.
  SELECT bounty_id, hold_amount
    INTO v_bounty_id, v_existing_hold
    FROM public.bounty_disputes
   WHERE id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_existing_hold > 0 THEN
    -- Hold already placed (idempotent call).
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    -- Stripe-originated dispute with no local bounty link; nothing to hold.
    RETURN;
  END IF;

  -- Get bounty amount and poster.
  SELECT user_id, amount
    INTO v_poster_id, v_bounty_amount
    FROM public.bounties
   WHERE id = v_bounty_id;

  IF NOT FOUND OR v_bounty_amount IS NULL OR v_bounty_amount <= 0 THEN
    -- Honor bounty or bounty not found; no monetary hold required.
    RETURN;
  END IF;

  -- Cap the hold at the poster's current balance so that the hold never
  -- exceeds available funds (prevents balance - on_hold going deeply negative
  -- for bounties where wallet-based escrow already deducted the amount).
  SELECT balance
    INTO v_poster_balance
    FROM public.profiles
   WHERE id = v_poster_id
     FOR UPDATE;

  IF NOT FOUND THEN
    -- Poster profile missing; nothing can be safely held.
    RETURN;
  END IF;

  v_hold_amount := LEAST(v_bounty_amount, GREATEST(0, COALESCE(v_poster_balance, 0)));

  IF v_hold_amount <= 0 THEN
    -- Nothing available to hold (escrow already deducted the full amount).
    RETURN;
  END IF;

  -- Place the hold.
  UPDATE public.profiles
     SET balance_on_hold = balance_on_hold + v_hold_amount
   WHERE id = v_poster_id;

  -- Record the held amount on the dispute for precise release later.
  UPDATE public.bounty_disputes
     SET hold_amount = v_hold_amount
   WHERE id = p_dispute_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_open_dispute_hold(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_open_dispute_hold(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
