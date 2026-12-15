-- One source of money per bounty: a card-funded bounty never also debits the
-- poster's wallet (found on staging, 2026-12-14).
--
-- POST /bounty-payments/create charged the card and then tried to set
-- bounties.payment_architecture_version to 2. Since 20260915055722 that column
-- is immutable, so the update always failed, was logged, and the bounty stayed
-- at version 1. Hiring then saw a wallet bounty and debited the poster's wallet
-- for the full reward: charged twice. An at_post bounty was worse: its wallet
-- was debited at insert, before /create charged the card.
-- No shipped build calls /create (EXPO_PUBLIC_PAYMENT_ARCHITECTURE_VERSION=1).
--
--   fn_claim_stripe_funding(bounty, caller, version)   NEW, service_role only
--     Locks the bounty and moves it 1 -> 2/3 before any PaymentIntent exists.
--     Refuses if the wallet already paid. Returns NULL when claimed, otherwise
--     the reason. Repeating the same claim is a no-op.
--   fn_bounty_has_card_payment(bounty)                 NEW, service_role only
--   apply_escrow                          refuses a card-funded bounty. Every
--     wallet debit goes through it (hire, /wallet/escrow, /wallet/release)
--     except the insert trigger, which already skips non-v1 bounties.
--   fn_reserve_escrow_for_acceptance      v2/v3: no debit; hire only while the
--     card payment is held.
--   fn_bounties_enforce_funding_before_work   allows only the claim's transition.
--
-- The last three are the live bodies of 2026-12-14 (production and staging
-- identical) plus those changes. No row is changed by applying this.
--
-- Order: apply before deploying bounty-payments. The new /create refuses to
-- charge while fn_claim_stripe_funding is missing.
--
-- Verified: scripts/verify-card-funded-no-wallet-debit-pglite.mjs.
-- Rollback: supabase/rollbacks/{production,staging}/20261215120000_card_funded_never_debits_wallet.down.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_bounty_has_card_payment(p_bounty_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  -- Anything but a payment known to be undone. 'pending_payment' counts: the
  -- poster can still complete it. 'failed' counts: it is also written when the
  -- transfer to the hunter failed after the card was charged.
  SELECT EXISTS (
    SELECT 1 FROM public.bounty_payments bp
     WHERE bp.bounty_id = p_bounty_id
       AND bp.status NOT IN ('canceled', 'refunded')
  ) OR EXISTS (
    SELECT 1 FROM public.bounty_v3_funding bf
     WHERE bf.bounty_id = p_bounty_id
       AND bf.state NOT IN ('canceled', 'expired')
  );
$function$;

CREATE OR REPLACE FUNCTION public.fn_claim_stripe_funding(
  p_bounty_id uuid,
  p_caller    uuid,
  p_version   integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  b         public.bounties%ROWTYPE;
  v_current integer;
BEGIN
  IF p_version IS NULL OR p_version NOT IN (2, 3) THEN
    RAISE EXCEPTION 'fn_claim_stripe_funding: version must be 2 or 3'
      USING ERRCODE = '22023';
  END IF;

  -- The row lock the accept RPCs and apply_escrow take.
  SELECT * INTO b FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'bounty_not_found'; END IF;
  IF COALESCE(b.poster_id, b.user_id) IS DISTINCT FROM p_caller THEN RETURN 'not_poster'; END IF;

  -- Whatever the version says, wallet money held means no card charge.
  IF EXISTS (
    SELECT 1 FROM public.wallet_transactions wt
     WHERE wt.bounty_id = p_bounty_id
       AND wt.type      = 'escrow'
       AND wt.status    IN ('pending', 'completed')
  ) THEN
    RETURN 'funded_by_wallet';
  END IF;

  v_current := COALESCE(b.payment_architecture_version, 1);
  IF v_current = p_version THEN RETURN NULL; END IF;
  IF v_current <> 1 THEN RETURN 'version_conflict'; END IF;

  IF b.is_for_honor IS TRUE THEN RETURN 'is_for_honor'; END IF;
  IF b.status::text IS DISTINCT FROM 'open' OR b.accepted_by IS NOT NULL THEN
    RETURN 'bounty_not_open';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bounty_owner_refund_claims c WHERE c.bounty_id = p_bounty_id) THEN
    RETURN 'owner_refund_in_progress';
  END IF;

  PERFORM set_config('app.stripe_funding_claim', p_bounty_id::text, true);
  UPDATE public.bounties SET payment_architecture_version = p_version WHERE id = p_bounty_id;
  PERFORM set_config('app.stripe_funding_claim', '', true);
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_escrow(p_user_id uuid, p_bounty_id uuid, p_amount numeric, p_description text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, transaction_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_existing_id uuid;
  v_tx_id       uuid;
  v_new_balance numeric;
  v_curr_balance numeric;
  v_claims jsonb;
  v_role text;
  v_caller uuid;
  v_version integer;
BEGIN
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_role := v_claims ->> 'role';

  IF v_role IS NOT NULL AND v_role NOT IN ('service_role', 'supabase_admin') THEN
    BEGIN
      v_caller := (v_claims ->> 'sub')::uuid;
    EXCEPTION WHEN others THEN
      v_caller := NULL;
    END;
    IF v_caller IS NULL OR v_caller <> p_user_id THEN
      RAISE EXCEPTION 'apply_escrow: caller may not escrow funds for another user'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'apply_escrow: amount must be positive (got %)', p_amount
      USING ERRCODE = '22023';
  END IF;

  SELECT wt.id INTO v_existing_id
  FROM public.wallet_transactions wt
  WHERE wt.bounty_id = p_bounty_id
    AND wt.type      = 'escrow'
    AND wt.status    = 'completed'
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    SELECT p.balance INTO v_curr_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT false, v_existing_id, v_curr_balance;
    RETURN;
  END IF;

  -- One source of money per bounty. A bounty paid by card (v2/v3) never also
  -- takes the poster's wallet. FOR SHARE serialises with
  -- fn_claim_stripe_funding, which takes FOR UPDATE on the same row.
  SELECT COALESCE(b.payment_architecture_version, 1) INTO v_version
    FROM public.bounties b
   WHERE b.id = p_bounty_id
     FOR SHARE;
  IF v_version <> 1 OR public.fn_bounty_has_card_payment(p_bounty_id) THEN
    RAISE EXCEPTION 'bounty_funded_by_card'
      USING ERRCODE = 'P0001',
            HINT    = 'This bounty is paid by card. Its reward must not be taken from the wallet as well.';
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    p_user_id, p_bounty_id, 'escrow', -p_amount, p_description, 'completed', p_metadata
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    SELECT wt.id INTO v_tx_id
    FROM public.wallet_transactions wt
    WHERE wt.bounty_id = p_bounty_id
      AND wt.type      = 'escrow'
      AND wt.status    = 'completed'
    LIMIT 1;
    SELECT p.balance INTO v_curr_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT false, v_tx_id, v_curr_balance;
    RETURN;
  END IF;

  -- Added money first; records funded_from on the escrow row.
  v_new_balance := public.wallet_debit_spend(v_tx_id, p_user_id, p_amount);

  RETURN QUERY SELECT true, v_tx_id, v_new_balance;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_reserve_escrow_for_acceptance(p_bounty bounties)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_poster_id uuid;
BEGIN
  -- #883: an owner refund claimed this bounty under the same row lock the
  -- caller already holds. Checked before the funding-mode early return so it
  -- covers every bounty, not just pay-at-accept ones.
  IF EXISTS (
    SELECT 1 FROM public.bounty_owner_refund_claims c
     WHERE c.bounty_id = p_bounty.id
  ) THEN
    RAISE EXCEPTION 'bounty_not_open: owner_refund_in_progress'
      USING ERRCODE = 'P0001',
            HINT    = 'The poster is cancelling this bounty and its escrow is being refunded.';
  END IF;

  IF p_bounty.funding_mode <> 'at_accept' THEN
    RETURN;                                   -- legacy: already escrowed at post
  END IF;

  IF p_bounty.is_for_honor IS TRUE OR COALESCE(p_bounty.amount, 0) <= 0 THEN
    RETURN;                                   -- nothing to escrow
  END IF;

  -- Card-funded (v2/v3): the reward is already held on the card payment, so
  -- there is nothing to take from the wallet. No held payment, no hire.
  IF COALESCE(p_bounty.payment_architecture_version, 1) <> 1 THEN
    IF public.fn_bounty_funding_held(p_bounty.id) THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE = '23514',
            HINT    = 'The card payment for this bounty has not gone through.';
  END IF;

  v_poster_id := COALESCE(p_bounty.poster_id, p_bounty.user_id);
  IF v_poster_id IS NULL THEN
    RAISE EXCEPTION 'bounty_has_no_poster' USING ERRCODE = '23502';
  END IF;

  -- Serialise concurrent debits of this poster's balance, mirroring
  -- fn_reserve_bounty_escrow's own FOR UPDATE.
  PERFORM 1 FROM public.profiles WHERE id = v_poster_id FOR UPDATE;

  BEGIN
    PERFORM public.apply_escrow(
      v_poster_id,
      p_bounty.id,
      p_bounty.amount,
      'Escrow for bounty: ' || COALESCE(p_bounty.title, p_bounty.id::text),
      jsonb_build_object(
        'bounty_id',   p_bounty.id,
        'escrowed_at', now(),
        'created_via', 'accept_bounty_request',
        'funding_mode', 'at_accept'
      )
    );
  EXCEPTION
    -- update_balance() raises 23514 'Insufficient funds: ...'. Re-raise under a
    -- stable, greppable name so the client can route straight to the top-up
    -- gate instead of showing a generic failure. Re-raising (rather than
    -- swallowing) is what rolls the whole acceptance back.
    WHEN check_violation THEN
      RAISE EXCEPTION 'insufficient_funds_for_escrow'
        USING ERRCODE = '23514',
              HINT    = 'The poster''s wallet balance does not cover this bounty.';
  END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_bounties_enforce_funding_before_work()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_has_funding  boolean;
BEGIN
  -- funding_mode is immutable. Otherwise the guard below could be sidestepped
  -- by first flipping the row back to 'at_post'.
  IF NEW.funding_mode IS DISTINCT FROM OLD.funding_mode THEN
    RAISE EXCEPTION 'bounty_funding_mode_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  -- Immutable, except for the one transition fn_claim_stripe_funding makes
  -- (1 -> 2 or 3, before any money is taken). The setting is transaction-local,
  -- names this bounty, and only that service-role function sets it.
  IF NEW.payment_architecture_version IS DISTINCT FROM OLD.payment_architecture_version
     AND NOT (
       COALESCE(current_setting('app.stripe_funding_claim', true), '') = NEW.id::text
       AND COALESCE(OLD.payment_architecture_version, 1) = 1
       AND NEW.payment_architecture_version IN (2, 3)
     )
  THEN
    RAISE EXCEPTION 'bounty_payment_architecture_version_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  v_has_funding := public.fn_bounty_funding_taken(NEW.id, NEW.payment_architecture_version);

  -- Price/terms freeze. Once escrow exists, release/refund settle against
  -- whatever was actually escrowed — true for a legacy at_post bounty exactly
  -- as much as a deferred at_accept one. Checked unconditionally, before the
  -- at_accept-only logic below, so it can never be skipped by funding_mode.
  IF v_has_funding THEN
    IF NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'bounty_amount_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.is_for_honor IS DISTINCT FROM OLD.is_for_honor THEN
      RAISE EXCEPTION 'bounty_honor_flag_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    -- Trust-tier / ID-verification requirement freeze. A hunter applied or
    -- was accepted on the strength of this promise; it cannot be quietly
    -- withdrawn once money is on the line.
    IF NEW.requires_id_verified IS DISTINCT FROM OLD.requires_id_verified THEN
      RAISE EXCEPTION 'bounty_id_requirement_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.trust_tier IS DISTINCT FROM OLD.trust_tier THEN
      RAISE EXCEPTION 'bounty_trust_tier_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.funding_mode <> 'at_accept' THEN
    RETURN NEW;
  END IF;

  -- Pre-escrow, at_accept only: whether the reward may change while people
  -- have offered is decided in ONE place, a01_bounties_guard_reward_change
  -- (fn_bounty_reward_block_reason, migration 20261207120000, #1078): it may
  -- go up (that only helps them), never down under a pending offer, and an
  -- offer already turned down does not freeze it. Until then this block froze
  -- it on any offer at all, so a poster could not even raise a reward a
  -- helper asked for. The rule moved; it was not dropped.

  -- THE invariant: no work state without funding. Unchanged, at_accept only.
  IF NEW.status::text IN ('in_progress', 'completed', 'cancellation_requested')
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE  = '23514',
            HINT     = 'Escrow must be reserved before this bounty can enter work. '
                       'Accept the hunter via fn_accept_bounty_request, which reserves '
                       'escrow in the same transaction.';
  END IF;

  IF NEW.accepted_by IS NOT NULL
     AND NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE = '23514',
            HINT    = 'A hunter cannot be assigned to an unfunded bounty.';
  END IF;

  RETURN NEW;
END;
$function$;

-- New functions are granted to anon and authenticated directly in this project,
-- so REVOKE FROM PUBLIC alone is not enough.
REVOKE ALL ON FUNCTION public.fn_bounty_has_card_payment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_bounty_has_card_payment(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.fn_claim_stripe_funding(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_claim_stripe_funding(uuid, uuid, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
