-- Rollback for 20261203120000_wallet_two_balances.sql (production)
--
-- GENERATED from the function bodies and EXECUTE grants live on production on
-- 2026-12-03 (pg_get_functiondef + aclexplode, read-only), not retyped.
-- Production and staging bodies differ for admin_approve_bounty_cancellation,
-- apply_escrow, apply_refund and fn_release_wallet_escrow_for_dispute, so use
-- the file for the environment you are rolling back.
--
-- Before running:
--   1. Run 20261203120100_wallet_withdrawable_backfill.down.sql first.
--   2. Settle every pending card refund (type 'refund', status 'pending',
--      metadata.purpose 'wallet_refund_to_card'): its money is already
--      debited from the wallet.
--
-- What it does: restores the 17 rewritten functions and their grants (never
-- wider than production's: staging's anon/authenticated EXECUTE on
-- withdraw_balance, apply_release_tx and apply_refund is not restored), drops
-- the new functions, trigger, tables and indexes, then drops
-- profiles.withdrawable_balance and wallet_transactions.withdrawable_delta
-- (the split is lost; balance itself is untouched).
--
-- Left as the migration set them: the widened CHECKs on
-- trust_review_queue.kind, support_cases.kind and admin_action_log.action_type
-- (rows written under the new values would fail the old lists), and those rows.

BEGIN;

DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean);

-- update_balance(uuid,numeric)
CREATE OR REPLACE FUNCTION public.update_balance(p_user_id uuid, p_amount numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_new_balance NUMERIC;
BEGIN
  -- Backend-only.  current_user is the *effective* role: the caller's PostgREST
  -- role for a direct call, and the definer (postgres) when reached from one of
  -- the SECURITY DEFINER wallet functions/triggers.  Unlike request.jwt.claims
  -- this distinguishes the two, so internal callers running inside an end
  -- user's transaction are not rejected.
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'update_balance: backend-only function'
      USING ERRCODE = '42501';
  END IF;

  -- profiles.balance is a protected column: announce this as a trusted write so
  -- prevent_client_writes_to_protected_profile_columns() lets the UPDATE
  -- through.  Transaction-local (is_local = true), so it cannot leak past this
  -- transaction, and an aborted (sub)transaction rolls it back with everything
  -- else.
  PERFORM set_config('app.bypass_profile_guard', 'on', true);

  UPDATE profiles
  SET balance = balance + p_amount,
      updated_at = NOW()
  WHERE id = p_user_id
  RETURNING balance INTO v_new_balance;

  -- Must be tested here, before any other statement: PERFORM reassigns FOUND.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
  END IF;

  -- Close the bypass window as soon as the trusted write is done.
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  -- The bounty escrow trigger relies on this 23514 to roll back an under-funded
  -- bounty INSERT.
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'Insufficient funds: new balance would be %', v_new_balance
      USING ERRCODE = '23514';
  END IF;

  RETURN v_new_balance;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_balance(uuid,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_balance(uuid,numeric) FROM anon;
REVOKE ALL ON FUNCTION public.update_balance(uuid,numeric) FROM authenticated;
REVOKE ALL ON FUNCTION public.update_balance(uuid,numeric) FROM service_role;
GRANT EXECUTE ON FUNCTION public.update_balance(uuid,numeric) TO service_role;

-- withdraw_balance(uuid,numeric)
CREATE OR REPLACE FUNCTION public.withdraw_balance(p_user_id uuid, p_amount numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_balance        NUMERIC;
  v_balance_on_hold NUMERIC;
  v_balance_frozen  BOOLEAN;
  v_available      NUMERIC;
  v_new_balance    NUMERIC;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  -- Lock profile row for the duration of this transaction.
  SELECT balance, balance_on_hold, balance_frozen
    INTO v_balance, v_balance_on_hold, v_balance_frozen
    FROM public.profiles
   WHERE id = p_user_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile % not found', p_user_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Enforce Stripe chargeback freeze (existing constraint).
  IF v_balance_frozen THEN
    RAISE EXCEPTION 'Balance is frozen for profile % due to an open Stripe dispute', p_user_id
      USING ERRCODE = 'P0001',
            HINT = 'Resolve all open Stripe disputes before withdrawing.';
  END IF;

  -- Enforce hold: available = balance - balance_on_hold.
  v_available := v_balance - COALESCE(v_balance_on_hold, 0);

  IF v_available < p_amount THEN
    RAISE EXCEPTION
      'Insufficient available balance: balance=% on_hold=% available=% requested=%',
      v_balance, v_balance_on_hold, v_available, p_amount
      USING ERRCODE = '23514',
            HINT = 'Part of your balance is reserved by an open dispute.';
  END IF;

  -- Deduct balance.
  PERFORM set_config('app.bypass_profile_guard', 'on', true);

  UPDATE public.profiles
     SET balance    = balance - p_amount,
         updated_at = NOW()
   WHERE id = p_user_id
   RETURNING balance INTO v_new_balance;

  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  RETURN v_new_balance;
END;
$function$;

REVOKE ALL ON FUNCTION public.withdraw_balance(uuid,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.withdraw_balance(uuid,numeric) FROM anon;
REVOKE ALL ON FUNCTION public.withdraw_balance(uuid,numeric) FROM authenticated;
REVOKE ALL ON FUNCTION public.withdraw_balance(uuid,numeric) FROM service_role;
GRANT EXECUTE ON FUNCTION public.withdraw_balance(uuid,numeric) TO service_role;

-- apply_deposit(uuid,numeric,text,jsonb)
CREATE OR REPLACE FUNCTION public.apply_deposit(p_user_id uuid, p_amount numeric, p_payment_intent_id text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, tx_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tx_id UUID;
  v_claims jsonb;
  v_role text;
  v_caller uuid;
BEGIN
  -- Defense in depth ------------------------------------------------------
  -- EXECUTE is revoked from authenticated/anon/PUBLIC below, so this branch
  -- should be unreachable in production. It exists so that an accidental
  -- future re-grant does not immediately reopen the money-minting hole.
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_role := v_claims ->> 'role';

  IF v_role IS NOT NULL AND v_role NOT IN ('service_role', 'supabase_admin') THEN
    BEGIN
      v_caller := (v_claims ->> 'sub')::uuid;
    EXCEPTION WHEN others THEN
      v_caller := NULL;
    END;

    -- A non-service caller with no resolvable subject can never be authorized:
    -- fail closed rather than letting a NULL sub slip past the equality check.
    IF v_caller IS NULL OR v_caller <> p_user_id THEN
      RAISE EXCEPTION 'apply_deposit: caller may not deposit to a different user'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'apply_deposit: amount must be positive (got %)', p_amount
      USING ERRCODE = '22023';
  END IF;

  IF p_payment_intent_id IS NULL OR btrim(p_payment_intent_id) = '' THEN
    RAISE EXCEPTION 'apply_deposit: payment intent id is required'
      USING ERRCODE = '22023';
  END IF;

  -- Try to insert the wallet transaction. If a transaction with the same
  -- stripe_payment_intent_id already exists (unique constraint), do nothing.
  INSERT INTO wallet_transactions(
    user_id, type, amount, description, status, stripe_payment_intent_id, metadata, created_at, updated_at
  ) VALUES (
    p_user_id, 'deposit', p_amount, 'Wallet deposit via Stripe', 'completed', p_payment_intent_id, p_metadata, NOW(), NOW()
  ) ON CONFLICT (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL) DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NOT NULL THEN
    -- A new transaction row was inserted; update the profile balance atomically
    UPDATE profiles
    SET balance = COALESCE(balance, 0) + p_amount,
        updated_at = NOW()
    WHERE id = p_user_id;

    -- Ensure the update actually affected a row. If not, abort so the
    -- inserted wallet transaction is not left orphaned (keeps operation atomic).
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found for user %', p_user_id;
    END IF;

    RETURN QUERY SELECT true, v_tx_id;
  ELSE
    -- Transaction already existed; do not change balance
    RETURN QUERY SELECT false, NULL::UUID;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_deposit(uuid,numeric,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_deposit(uuid,numeric,text,jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.apply_deposit(uuid,numeric,text,jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_deposit(uuid,numeric,text,jsonb) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_deposit(uuid,numeric,text,jsonb) TO service_role;

-- apply_escrow(uuid,uuid,numeric,text,jsonb)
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

  -- A negative amount would credit the balance instead of debiting it.
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'apply_escrow: amount must be positive (got %)', p_amount
      USING ERRCODE = '22023';
  END IF;

  -- Check for an already-committed escrow for this bounty (idempotency).
  SELECT id INTO v_existing_id
  FROM public.wallet_transactions
  WHERE bounty_id = p_bounty_id
    AND type      = 'escrow'
    AND status    = 'completed'
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    SELECT balance INTO v_curr_balance FROM public.profiles WHERE id = p_user_id;
    RETURN QUERY SELECT false, v_existing_id, v_curr_balance;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    p_user_id, p_bounty_id, 'escrow', -p_amount, p_description, 'completed', p_metadata
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    SELECT id INTO v_tx_id
    FROM public.wallet_transactions
    WHERE bounty_id = p_bounty_id
      AND type      = 'escrow'
      AND status    = 'completed'
    LIMIT 1;
    SELECT balance INTO v_curr_balance FROM public.profiles WHERE id = p_user_id;
    RETURN QUERY SELECT false, v_tx_id, v_curr_balance;
    RETURN;
  END IF;

  v_new_balance := update_balance(p_user_id, -p_amount);

  RETURN QUERY SELECT true, v_tx_id, v_new_balance;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_escrow(uuid,uuid,numeric,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_escrow(uuid,uuid,numeric,text,jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.apply_escrow(uuid,uuid,numeric,text,jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_escrow(uuid,uuid,numeric,text,jsonb) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_escrow(uuid,uuid,numeric,text,jsonb) TO service_role;

-- apply_release_tx(uuid,uuid,numeric)
CREATE OR REPLACE FUNCTION public.apply_release_tx(p_tx_id uuid, p_hunter_id uuid, p_amount numeric)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.wallet_transactions
  SET    status       = 'completed',
         updated_at   = NOW(),
         completed_at = NOW()
  WHERE  id         = p_tx_id
    AND  user_id    = p_hunter_id
    AND  status     = 'pending';

  IF FOUND THEN
    UPDATE public.profiles
    SET    balance    = COALESCE(balance, 0) + p_amount,
           updated_at = NOW()
    WHERE  id = p_hunter_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Hunter profile not found for user %', p_hunter_id
        USING ERRCODE = 'P0002';
    END IF;

    RETURN QUERY SELECT TRUE;
  ELSE
    RETURN QUERY SELECT FALSE;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_release_tx(uuid,uuid,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_release_tx(uuid,uuid,numeric) FROM anon;
REVOKE ALL ON FUNCTION public.apply_release_tx(uuid,uuid,numeric) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_release_tx(uuid,uuid,numeric) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_release_tx(uuid,uuid,numeric) TO service_role;

-- apply_refund_tx(uuid,uuid,numeric)
CREATE OR REPLACE FUNCTION public.apply_refund_tx(p_tx_id uuid, p_user_id uuid, p_amount numeric)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.wallet_transactions
  SET    status       = 'completed',
         updated_at   = NOW(),
         completed_at = NOW()
  WHERE  id         = p_tx_id
    AND  user_id    = p_user_id
    AND  status     = 'pending';

  IF FOUND THEN
    UPDATE public.profiles
    SET    balance    = COALESCE(balance, 0) + p_amount,
           updated_at = NOW()
    WHERE  id = p_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found for user %', p_user_id
        USING ERRCODE = 'P0002';
    END IF;

    RETURN QUERY SELECT TRUE;
  ELSE
    RETURN QUERY SELECT FALSE;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_refund_tx(uuid,uuid,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_refund_tx(uuid,uuid,numeric) FROM anon;
REVOKE ALL ON FUNCTION public.apply_refund_tx(uuid,uuid,numeric) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_refund_tx(uuid,uuid,numeric) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_refund_tx(uuid,uuid,numeric) TO service_role;

-- apply_refund(uuid,numeric,text,text,text,jsonb)
CREATE OR REPLACE FUNCTION public.apply_refund(p_user_id uuid, p_amount numeric, p_stripe_refund_id text, p_stripe_charge_id text, p_description text DEFAULT 'Payment refunded'::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, tx_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx_id       UUID;
  v_new_balance NUMERIC;
BEGIN
  -- Attempt to insert the refund transaction. If a row with the same
  -- stripe_refund_id already exists (partial unique index), ON CONFLICT
  -- suppresses the insert and v_tx_id stays NULL.
  INSERT INTO public.wallet_transactions (
    user_id,
    type,
    amount,
    description,
    status,
    stripe_charge_id,
    stripe_refund_id,
    metadata,
    created_at,
    updated_at
  ) VALUES (
    p_user_id,
    'refund',
    p_amount,
    p_description,
    'completed',
    p_stripe_charge_id,
    p_stripe_refund_id,
    p_metadata,
    NOW(),
    NOW()
  )
  ON CONFLICT (stripe_refund_id) WHERE stripe_refund_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NOT NULL THEN
    -- Fresh insert; apply balance change in same transaction.
    UPDATE public.profiles
    SET balance = COALESCE(balance, 0) + p_amount,
        updated_at = NOW()
    WHERE id = p_user_id
    RETURNING balance INTO v_new_balance;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found for user %', p_user_id;
    END IF;

    -- Guard against negative resulting balance.
    IF v_new_balance < 0 THEN
      RAISE EXCEPTION 'Insufficient funds: new balance would be %', v_new_balance
        USING ERRCODE = '23514';
    END IF;

    RETURN QUERY SELECT TRUE, v_tx_id;
  ELSE
    -- Existing refund_id found. If it was previously failed, upgrade it
    -- to completed and apply balance change now.
    UPDATE public.wallet_transactions
    SET amount = p_amount,
        description = p_description,
        status = 'completed',
        stripe_charge_id = p_stripe_charge_id,
        metadata = p_metadata,
        updated_at = NOW()
    WHERE stripe_refund_id = p_stripe_refund_id
      AND status = 'failed'
    RETURNING id INTO v_tx_id;

    IF v_tx_id IS NOT NULL THEN
      UPDATE public.profiles
      SET balance = COALESCE(balance, 0) + p_amount,
          updated_at = NOW()
      WHERE id = p_user_id
      RETURNING balance INTO v_new_balance;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Profile not found for user %', p_user_id;
      END IF;

      IF v_new_balance < 0 THEN
        RAISE EXCEPTION 'Insufficient funds: new balance would be %', v_new_balance
          USING ERRCODE = '23514';
      END IF;

      RETURN QUERY SELECT TRUE, v_tx_id;
    END IF;

    -- True duplicate (already completed elsewhere).
    RETURN QUERY SELECT FALSE, NULL::UUID;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_refund(uuid,numeric,text,text,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_refund(uuid,numeric,text,text,text,jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.apply_refund(uuid,numeric,text,text,text,jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_refund(uuid,numeric,text,text,text,jsonb) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_refund(uuid,numeric,text,text,text,jsonb) TO service_role;

-- apply_dispute_loss_transaction(uuid,numeric,text,text,text)
CREATE OR REPLACE FUNCTION public.apply_dispute_loss_transaction(p_user_id uuid, p_amount numeric, p_description text, p_stripe_dispute_id text, p_stripe_payment_intent_id text)
 RETURNS TABLE(id uuid, user_id uuid, type text, amount numeric, description text, status text, metadata jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_existing_id uuid;
  v_inserted_id uuid;
BEGIN
  IF p_stripe_dispute_id IS NOT NULL THEN
    SELECT id INTO v_existing_id
    FROM public.wallet_transactions
    WHERE type = 'dispute_loss'
      AND (metadata->>'stripe_dispute_id') = p_stripe_dispute_id
      AND status = 'completed'
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      RETURN QUERY
      SELECT id, user_id, type::text, amount, description, status::text, metadata
      FROM public.wallet_transactions
      WHERE id = v_existing_id;
      RETURN;
    END IF;
  END IF;

  -- Update balance (will raise on insufficient funds or other errors).
  PERFORM update_balance(p_user_id, p_amount);

  -- Insert the completed wallet transaction.
  INSERT INTO public.wallet_transactions (user_id, type, amount, description, status, metadata)
  VALUES (
    p_user_id,
    'dispute_loss',
    p_amount,
    p_description,
    'completed',
    jsonb_build_object('stripe_dispute_id', p_stripe_dispute_id, 'stripe_payment_intent_id', p_stripe_payment_intent_id)
  ) RETURNING id INTO v_inserted_id;

  RETURN QUERY
  SELECT id, user_id, type::text, amount, description, status::text, metadata
  FROM public.wallet_transactions
  WHERE id = v_inserted_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_dispute_loss_transaction(uuid,numeric,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_dispute_loss_transaction(uuid,numeric,text,text,text) FROM anon;
REVOKE ALL ON FUNCTION public.apply_dispute_loss_transaction(uuid,numeric,text,text,text) FROM authenticated;
REVOKE ALL ON FUNCTION public.apply_dispute_loss_transaction(uuid,numeric,text,text,text) FROM service_role;
GRANT EXECUTE ON FUNCTION public.apply_dispute_loss_transaction(uuid,numeric,text,text,text) TO service_role;

-- admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid)
CREATE OR REPLACE FUNCTION public.admin_apply_balance_adjustment(p_admin_id uuid, p_user_id uuid, p_amount numeric, p_reason text, p_idempotency_key text, p_related_transaction_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(transaction_id uuid, new_balance numeric, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_reason   text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_key      text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_existing public.wallet_transactions%rowtype;
  v_tx_id    uuid;
  v_balance  numeric;
BEGIN
  IF p_admin_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'admin and target user are required' USING ERRCODE = '22023';
  END IF;
  IF p_admin_id = p_user_id THEN
    RAISE EXCEPTION 'admins cannot adjust their own balance' USING ERRCODE = '42501';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason is required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) < 8 OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'idempotency key must be 8-200 characters' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 OR abs(p_amount) > 10000 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'amount must be non-zero, whole cents, and at most $10,000' USING ERRCODE = '22023';
  END IF;

  -- Serialise concurrent submissions of the same key.
  PERFORM pg_advisory_xact_lock(hashtextextended('admin_adjustment:' || p_user_id::text || ':' || v_key, 0));

  SELECT * INTO v_existing
    FROM public.wallet_transactions w
   WHERE w.user_id = p_user_id
     AND w.idempotency_key = v_key
     AND w.type = 'admin_adjustment'::public.wallet_tx_type_enum;

  IF FOUND THEN
    IF v_existing.amount <> p_amount THEN
      RAISE EXCEPTION 'idempotency key already used for a different amount' USING ERRCODE = '23505';
    END IF;
    SELECT p.balance INTO v_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT v_existing.id, v_balance, true;
    RETURN;
  END IF;

  -- update_balance() raises (and rolls everything back) for an unknown user
  -- or a balance that would go negative.
  v_balance := public.update_balance(p_user_id, p_amount);

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, status, description, idempotency_key, metadata)
  VALUES (
    p_user_id,
    'admin_adjustment',
    p_amount,
    'completed',
    'Manual admin adjustment: ' || left(v_reason, 200),
    v_key,
    jsonb_build_object(
      'admin_user_id',          p_admin_id,
      'reason',                 v_reason,
      'related_transaction_id', p_related_transaction_id
    )
  )
  RETURNING id INTO v_tx_id;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_transaction_id, amount, reason, result, metadata)
  VALUES (
    p_admin_id, 'manual_balance_adjustment', p_user_id, p_related_transaction_id, p_amount, v_reason, 'success',
    jsonb_build_object('ledger_transaction_id', v_tx_id, 'new_balance', v_balance, 'idempotency_key', v_key)
  );

  RETURN QUERY SELECT v_tx_id, v_balance, false;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid) FROM service_role;
GRANT EXECUTE ON FUNCTION public.admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid) TO service_role;

-- admin_approve_bounty_cancellation(uuid,text)
CREATE OR REPLACE FUNCTION public.admin_approve_bounty_cancellation(p_bounty_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS TABLE(bounty_status text, refund_applied boolean, refund_transaction_id uuid, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_bounty              public.bounties%rowtype;
  v_from                TEXT;
  v_recipient_id        UUID;
  v_escrow_tx_id        UUID;
  v_escrow_tx_amount    NUMERIC;
  v_existing_settlement UUID;
  v_refund_tx_id        UUID;
  v_refund_amount       NUMERIC;
  v_applied             BOOLEAN := FALSE;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO v_bounty FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bounty % not found', p_bounty_id USING ERRCODE = 'P0002';
  END IF;

  v_from := v_bounty.status::text;

  IF v_from NOT IN ('cancellation_requested', 'cancelled') THEN
    RAISE EXCEPTION 'cannot approve cancellation from status %', v_from
      USING ERRCODE = '22023';
  END IF;

  IF NOT COALESCE(v_bounty.is_for_honor, FALSE)
     AND COALESCE(v_bounty.amount, 0) > 0
     AND COALESCE(v_bounty.payment_architecture_version, 1) = 1
  THEN
    SELECT wt.id INTO v_existing_settlement
      FROM public.wallet_transactions wt
     WHERE wt.bounty_id = p_bounty_id
       AND wt.type   IN ('refund', 'release')
       AND wt.status IN ('completed', 'pending')
     LIMIT 1;

    IF v_existing_settlement IS NULL THEN
      SELECT wt.id, wt.amount, wt.user_id
        INTO v_escrow_tx_id, v_escrow_tx_amount, v_recipient_id
        FROM public.wallet_transactions wt
       WHERE wt.bounty_id = p_bounty_id
         AND wt.type      = 'escrow'
         AND wt.status    = 'completed'
       LIMIT 1;

      v_recipient_id := COALESCE(
        v_recipient_id, v_bounty.poster_id, v_bounty.user_id
      );
      v_refund_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

      IF v_escrow_tx_id IS NOT NULL
         AND v_refund_amount > 0
         AND v_recipient_id IS NOT NULL
      THEN
        INSERT INTO public.wallet_transactions (
          user_id, bounty_id, type, amount, description, status, metadata
        ) VALUES (
          v_recipient_id,
          p_bounty_id,
          'refund',
          v_refund_amount,
          'Refund for bounty ' || p_bounty_id::text || ': cancellation approved',
          'completed',
          jsonb_build_object(
            'bounty_id',             p_bounty_id,
            'escrow_transaction_id', v_escrow_tx_id,
            'reason',                COALESCE(p_reason, 'cancellation_approved'),
            'refund_percentage',     100,
            'original_escrow_amount', v_refund_amount,
            'approved_by',           auth.uid(),
            'refunded_at',           now()
          )
        )
        RETURNING id INTO v_refund_tx_id;

        PERFORM public.update_balance(v_recipient_id, v_refund_amount);
        v_applied := TRUE;
      ELSE
        v_refund_amount := NULL;
      END IF;
    ELSE
      v_refund_tx_id  := v_existing_settlement;
      v_refund_amount := NULL;
    END IF;
  END IF;

  UPDATE public.bounty_cancellations AS bc
     SET status           = 'accepted',
         responder_id     = COALESCE(bc.responder_id, auth.uid()),
         response_message = COALESCE(
           bc.response_message,
           COALESCE(p_reason, 'Cancellation approved by support.')
         ),
         refund_amount    = COALESCE(bc.refund_amount, v_refund_amount),
         resolved_at      = COALESCE(bc.resolved_at, now())
   WHERE bc.bounty_id = p_bounty_id
     AND bc.status    = 'pending';

  IF v_from <> 'cancelled' THEN
    UPDATE public.bounties
       SET status = 'cancelled', updated_at = now()
     WHERE id = p_bounty_id;
  END IF;

  IF to_regprocedure(
       'public.record_bounty_event(text,text,text,uuid,uuid,timestamptz,numeric,text,jsonb)'
     ) IS NOT NULL THEN
    PERFORM public.record_bounty_event(
      'admin.cancellation_approved:' || p_bounty_id::text || ':'
        || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US'),
      'admin.cancellation_approved', 'system', p_bounty_id, auth.uid(), now(),
      v_refund_amount, NULL,
      jsonb_build_object(
        'from',           v_from,
        'to',             'cancelled',
        'reason',         p_reason,
        'refund_applied', v_applied,
        'refund_tx',      v_refund_tx_id
      ));
  END IF;

  RETURN QUERY SELECT 'cancelled'::TEXT, v_applied, v_refund_tx_id, v_refund_amount;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) FROM anon;
REVOKE ALL ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) FROM service_role;
GRANT EXECUTE ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_approve_bounty_cancellation(uuid,text) TO service_role;

-- begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb)
CREATE OR REPLACE FUNCTION public.begin_legacy_withdrawal(p_user_id uuid, p_amount numeric, p_description text, p_payout_method text, p_idempotency_key text DEFAULT NULL::text, p_stripe_connect_account_id text DEFAULT NULL::text, p_instant_fee_amount numeric DEFAULT NULL::numeric, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(tx_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx_id UUID;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  IF p_payout_method NOT IN ('standard', 'instant') THEN
    RAISE EXCEPTION 'Unsupported payout method: %', p_payout_method
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id,
    type,
    amount,
    description,
    status,
    payout_method,
    stripe_connect_account_id,
    idempotency_key,
    instant_fee_amount,
    metadata
  )
  VALUES (
    p_user_id,
    'withdrawal',
    -p_amount,
    p_description,
    'pending',
    p_payout_method,
    p_stripe_connect_account_id,
    p_idempotency_key,
    p_instant_fee_amount,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_tx_id;

  new_balance := public.withdraw_balance(p_user_id, p_amount);
  tx_id := v_tx_id;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb) FROM service_role;
GRANT EXECUTE ON FUNCTION public.begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb) TO service_role;

-- fail_legacy_withdrawal(uuid,uuid,text,text,jsonb)
CREATE OR REPLACE FUNCTION public.fail_legacy_withdrawal(p_transaction_id uuid, p_user_id uuid, p_stripe_transfer_id text DEFAULT NULL::text, p_stripe_payout_id text DEFAULT NULL::text, p_metadata_patch jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(refunded boolean, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_amount NUMERIC;
  v_metadata JSONB;
BEGIN
  SELECT amount, metadata
    INTO v_amount, v_metadata
    FROM public.wallet_transactions
   WHERE id = p_transaction_id
     AND user_id = p_user_id
     AND type = 'withdrawal'
     AND status = 'pending'
   FOR UPDATE;

  IF NOT FOUND THEN
    refunded := FALSE;
    refund_amount := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  refund_amount := ABS(v_amount);
  PERFORM public.update_balance(p_user_id, refund_amount);

  UPDATE public.wallet_transactions
     SET status = 'failed',
         stripe_transfer_id = COALESCE(p_stripe_transfer_id, stripe_transfer_id),
         stripe_payout_id = COALESCE(p_stripe_payout_id, stripe_payout_id),
         updated_at = NOW(),
         metadata = COALESCE(v_metadata, '{}'::jsonb) || COALESCE(p_metadata_patch, '{}'::jsonb)
   WHERE id = p_transaction_id;

  refunded := TRUE;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb) FROM service_role;
GRANT EXECUTE ON FUNCTION public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb) TO service_role;

-- retry_failed_withdrawal(uuid,uuid,numeric)
CREATE OR REPLACE FUNCTION public.retry_failed_withdrawal(p_transaction_id uuid, p_user_id uuid, p_amount numeric)
 RETURNS TABLE(tx_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.wallet_transactions
     SET status = 'pending',
         stripe_transfer_id = NULL,
         stripe_payout_id = NULL,
         updated_at = NOW(),
         metadata = (
           COALESCE(metadata, '{}'::jsonb)
           - 'payout_status'
           - 'payout_failure_code'
           - 'payout_failure_message'
           - 'payout_id'
           - 'payout_creation_failed'
           || jsonb_build_object('retry_reserved_at', NOW())
         )
   WHERE id = p_transaction_id
     AND user_id = p_user_id
     AND type = 'withdrawal'
     AND status = 'failed';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Failed withdrawal % not found for user %', p_transaction_id, p_user_id
      USING ERRCODE = 'P0002';
  END IF;

  new_balance := public.withdraw_balance(p_user_id, p_amount);
  tx_id := p_transaction_id;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.retry_failed_withdrawal(uuid,uuid,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.retry_failed_withdrawal(uuid,uuid,numeric) FROM anon;
REVOKE ALL ON FUNCTION public.retry_failed_withdrawal(uuid,uuid,numeric) FROM authenticated;
REVOKE ALL ON FUNCTION public.retry_failed_withdrawal(uuid,uuid,numeric) FROM service_role;
GRANT EXECUTE ON FUNCTION public.retry_failed_withdrawal(uuid,uuid,numeric) TO service_role;

-- fn_refund_wallet_escrow_for_dispute(integer)
CREATE OR REPLACE FUNCTION public.fn_refund_wallet_escrow_for_dispute(p_dispute_id integer)
 RETURNS TABLE(applied boolean, transaction_id uuid, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id          UUID;
  v_dispute_status     TEXT;
  v_dispute_winner     TEXT;
  v_poster_id          UUID;
  v_bounty_amount      NUMERIC;
  v_is_for_honor       BOOLEAN;
  v_escrow_tx_id       UUID;
  v_escrow_tx_amount   NUMERIC;
  v_refund_amount      NUMERIC;
  v_existing_settlement UUID;
  v_refund_tx_id       UUID;
BEGIN
  -- ── Authorization guard ────────────────────────────────────────────────
  -- Allow service_role (no JWT) or authenticated admins only.
  IF auth.role() = 'authenticated' THEN
    IF COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin' THEN
      RAISE EXCEPTION 'Admin role required to refund wallet escrow for a dispute'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  -- ── End authorization guard ────────────────────────────────────────────

  -- Lock the dispute row.
  SELECT bounty_id, status, winner
    INTO v_bounty_id, v_dispute_status, v_dispute_winner
    FROM public.bounty_disputes
   WHERE id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Authorization-of-effect guard: only refund when the dispute has actually
  -- been resolved in the poster's favour.
  IF v_dispute_status <> 'resolved_poster_wins'
     OR COALESCE(v_dispute_winner, '') <> 'poster' THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Load the bounty and confirm the wallet-escrow path applies.
  SELECT user_id, amount, is_for_honor
    INTO v_poster_id, v_bounty_amount, v_is_for_honor
    FROM public.bounties
   WHERE id = v_bounty_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bounty % not found for dispute %', v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Honor or zero-amount bounties have no funds to refund.
  IF COALESCE(v_is_for_honor, FALSE)
     OR v_bounty_amount IS NULL
     OR v_bounty_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Idempotency: do not double-refund / refund-after-release.
  SELECT id
    INTO v_existing_settlement
    FROM public.wallet_transactions
   WHERE bounty_id = v_bounty_id
     AND type IN ('refund', 'release')
     AND status = 'completed'
   LIMIT 1;

  IF v_existing_settlement IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_existing_settlement, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Find the original escrow transaction.
  SELECT id, amount
    INTO v_escrow_tx_id, v_escrow_tx_amount
    FROM public.wallet_transactions
   WHERE bounty_id = v_bounty_id
     AND type      = 'escrow'
     AND status    = 'completed'
   LIMIT 1;

  IF v_escrow_tx_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  v_refund_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

  IF v_refund_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, v_escrow_tx_id, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Insert the refund ledger row.
  INSERT INTO public.wallet_transactions (
    user_id,
    bounty_id,
    type,
    amount,
    description,
    status,
    metadata
  ) VALUES (
    v_poster_id,
    v_bounty_id,
    'refund',
    v_refund_amount,
    format('Dispute %s resolved in poster''s favour; escrow refunded.', p_dispute_id),
    'completed',
    jsonb_build_object(
      'bounty_id',            v_bounty_id,
      'dispute_id',           p_dispute_id,
      'escrow_transaction_id', v_escrow_tx_id,
      'reason',               'dispute_resolved_poster_wins',
      'refunded_at',          NOW()
    )
  )
  RETURNING id INTO v_refund_tx_id;

  -- Credit the poster's balance.
  PERFORM public.update_balance(v_poster_id, v_refund_amount);

  RETURN QUERY SELECT TRUE, v_refund_tx_id, v_refund_amount;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) FROM anon;
REVOKE ALL ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) FROM authenticated;
REVOKE ALL ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) FROM service_role;
GRANT EXECUTE ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_refund_wallet_escrow_for_dispute(integer) TO service_role;

-- fn_release_wallet_escrow_for_dispute(integer)
CREATE OR REPLACE FUNCTION public.fn_release_wallet_escrow_for_dispute(p_dispute_id integer)
 RETURNS TABLE(applied boolean, transaction_id uuid, release_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id           UUID;
  v_dispute_status      TEXT;
  v_dispute_winner      TEXT;
  v_poster_id           UUID;
  v_hunter_id           UUID;
  v_bounty_amount       NUMERIC;
  v_is_for_honor        BOOLEAN;
  v_escrow_tx_id        UUID;
  v_escrow_tx_amount    NUMERIC;
  v_release_amount      NUMERIC;
  v_existing_settlement UUID;
  v_release_tx_id       UUID;
BEGIN
  -- ── Authorization guard ────────────────────────────────────────────────
  -- Allow service_role (no JWT) or authenticated admins only.
  IF auth.role() = 'authenticated' THEN
    IF COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin' THEN
      RAISE EXCEPTION 'Admin role required to release wallet escrow for a dispute'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  -- ── End authorization guard ────────────────────────────────────────────

  -- Lock the dispute row.
  SELECT bounty_id, status, winner
    INTO v_bounty_id, v_dispute_status, v_dispute_winner
    FROM public.bounty_disputes
   WHERE id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Authorization-of-effect guard: only release when the dispute has actually
  -- been resolved in the hunter's favour. An accidental or stale call for
  -- an open / poster-won / closed dispute must not credit the hunter.
  IF v_dispute_status <> 'resolved_hunter_wins'
     OR COALESCE(v_dispute_winner, '') <> 'hunter' THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    -- Stripe-originated dispute with no local bounty link; nothing to release here.
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Load the bounty.
  -- Note: payment_intent_id is not a column on bounties; the TypeScript caller
  -- already guarantees this RPC is only invoked for wallet-escrowed bounties.
  SELECT user_id, amount, is_for_honor, accepted_by
    INTO v_poster_id, v_bounty_amount, v_is_for_honor, v_hunter_id
    FROM public.bounties
   WHERE id = v_bounty_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bounty % not found for dispute %', v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Honor or zero-amount bounties have no funds to release.
  IF COALESCE(v_is_for_honor, FALSE)
     OR v_bounty_amount IS NULL
     OR v_bounty_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  -- The hunter must be known (accepted_by) to receive the funds.
  IF v_hunter_id IS NULL THEN
    RAISE EXCEPTION 'Bounty % has no accepted_by hunter; cannot release funds for dispute %',
      v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Idempotency: do not double-release / release-after-refund.  If any completed
  -- `release` or `refund` for this bounty already exists, treat this call as a
  -- no-op.  Mirrors the guard in fn_refund_wallet_escrow_for_dispute.
  SELECT id
    INTO v_existing_settlement
    FROM public.wallet_transactions
   WHERE bounty_id = v_bounty_id
     AND type IN ('release', 'refund')
     AND status = 'completed'
   LIMIT 1;

  IF v_existing_settlement IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_existing_settlement, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Find the original escrow transaction so the release references it AND
  -- uses the exact escrowed amount.  We rely on the ledger row's recorded
  -- amount (stored as a negative outflow) so the release credit is abs(amount).
  SELECT id, amount
    INTO v_escrow_tx_id, v_escrow_tx_amount
    FROM public.wallet_transactions
   WHERE bounty_id = v_bounty_id
     AND type      = 'escrow'
     AND status    = 'completed'
   LIMIT 1;

  IF v_escrow_tx_id IS NULL THEN
    -- No escrow row to release against. Nothing safely releasable.
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  v_release_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

  IF v_release_amount <= 0 THEN
    -- Escrow tx exists but recorded a zero amount; nothing to release.
    RETURN QUERY SELECT FALSE, v_escrow_tx_id, NULL::NUMERIC;
    RETURN;
  END IF;

  -- Insert the release ledger row.  Positive amount = credit to hunter.
  INSERT INTO public.wallet_transactions (
    user_id,
    bounty_id,
    type,
    amount,
    description,
    status,
    metadata
  ) VALUES (
    v_hunter_id,
    v_bounty_id,
    'release',
    v_release_amount,
    format('Dispute %s resolved in hunter''s favour; escrow released to hunter.', p_dispute_id),
    'completed',
    jsonb_build_object(
      'bounty_id',             v_bounty_id,
      'dispute_id',            p_dispute_id,
      'escrow_transaction_id', v_escrow_tx_id,
      'poster_id',             v_poster_id,
      'reason',                'dispute_resolved_hunter_wins',
      'released_at',           NOW()
    )
  )
  RETURNING id INTO v_release_tx_id;

  -- Credit the hunter's balance in the same transaction.  If this raises,
  -- the wallet_transactions INSERT above is rolled back too, leaving the
  -- ledger consistent.
  PERFORM public.update_balance(v_hunter_id, v_release_amount);

  RETURN QUERY SELECT TRUE, v_release_tx_id, v_release_amount;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM anon;
REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM authenticated;
REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM service_role;
GRANT EXECUTE ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) TO service_role;

-- fn_reserve_bounty_escrow()
CREATE OR REPLACE FUNCTION public.fn_reserve_bounty_escrow()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_poster_id   uuid;
  v_amount      numeric;
  v_description text;
  v_tx_id       uuid;
  v_locked_id   uuid;
BEGIN
  IF COALESCE(NEW.payment_architecture_version, 1) = 2 THEN
    RETURN NEW;
  END IF;

  IF NEW.funding_mode = 'at_accept' THEN
    RETURN NEW;
  END IF;

  v_poster_id := COALESCE(NEW.poster_id, NEW.user_id);
  v_amount    := NEW.amount;

  IF NEW.is_for_honor IS TRUE OR v_amount IS NULL OR v_amount <= 0 THEN
    RETURN NEW;
  END IF;

  IF v_poster_id IS NULL THEN
    RAISE EXCEPTION 'Cannot reserve escrow: bounty has no poster_id/user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT id INTO v_locked_id
  FROM public.profiles
  WHERE id = v_poster_id
  FOR UPDATE;

  IF v_locked_id IS NULL THEN
    RAISE EXCEPTION 'Cannot reserve escrow: poster profile % not found', v_poster_id
      USING ERRCODE = 'P0002';
  END IF;

  v_description := 'Escrow for bounty: ' || COALESCE(NEW.title, NEW.id::text);

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    v_poster_id,
    NEW.id,
    'escrow',
    -v_amount,
    v_description,
    'completed',
    jsonb_build_object(
      'bounty_id',    NEW.id,
      'escrowed_at',  NOW(),
      'created_via',  'bounty_insert_trigger'
    )
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM update_balance(v_poster_id, -v_amount);

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_reserve_bounty_escrow() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_reserve_bounty_escrow() FROM anon;
REVOKE ALL ON FUNCTION public.fn_reserve_bounty_escrow() FROM authenticated;
REVOKE ALL ON FUNCTION public.fn_reserve_bounty_escrow() FROM service_role;
GRANT EXECUTE ON FUNCTION public.fn_reserve_bounty_escrow() TO service_role;

-- prevent_client_writes_to_protected_profile_columns()
CREATE OR REPLACE FUNCTION public.prevent_client_writes_to_protected_profile_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.role() = 'service_role'
     OR current_setting('app.bypass_profile_guard', true) = 'on'
  THEN
    RETURN NEW;
  END IF;

  IF NEW.balance IS DISTINCT FROM OLD.balance
     OR NEW.balance_on_hold IS DISTINCT FROM OLD.balance_on_hold
     OR NEW.balance_frozen IS DISTINCT FROM OLD.balance_frozen
     OR NEW.withdrawal_count IS DISTINCT FROM OLD.withdrawal_count
     OR NEW.last_withdrawal_at IS DISTINCT FROM OLD.last_withdrawal_at
     OR NEW.cancellation_count IS DISTINCT FROM OLD.cancellation_count
     OR NEW.payout_failed_at IS DISTINCT FROM OLD.payout_failed_at
     OR NEW.payout_failure_code IS DISTINCT FROM OLD.payout_failure_code
     OR NEW.stripe_connect_account_id IS DISTINCT FROM OLD.stripe_connect_account_id
     OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
     OR NEW.stripe_connect_onboarded_at IS DISTINCT FROM OLD.stripe_connect_onboarded_at
     OR NEW.stripe_connect_charges_enabled IS DISTINCT FROM OLD.stripe_connect_charges_enabled
     OR NEW.stripe_connect_payouts_enabled IS DISTINCT FROM OLD.stripe_connect_payouts_enabled
     OR NEW.stripe_connect_requirements IS DISTINCT FROM OLD.stripe_connect_requirements
     OR NEW.stripe_connect_onboarding_complete IS DISTINCT FROM OLD.stripe_connect_onboarding_complete
     OR NEW.charges_enabled IS DISTINCT FROM OLD.charges_enabled
     OR NEW.payouts_enabled IS DISTINCT FROM OLD.payouts_enabled
     OR NEW.details_submitted IS DISTINCT FROM OLD.details_submitted
     OR NEW.disabled_reason IS DISTINCT FROM OLD.disabled_reason
     OR NEW.risk_level IS DISTINCT FROM OLD.risk_level
     OR NEW.risk_score IS DISTINCT FROM OLD.risk_score
     OR NEW.account_restricted IS DISTINCT FROM OLD.account_restricted
     OR NEW.restriction_reason IS DISTINCT FROM OLD.restriction_reason
     OR NEW.restricted_at IS DISTINCT FROM OLD.restricted_at
     OR NEW.verification_status IS DISTINCT FROM OLD.verification_status
     OR NEW.kyc_verified_at IS DISTINCT FROM OLD.kyc_verified_at
     OR NEW.id_verification_status IS DISTINCT FROM OLD.id_verification_status
     OR NEW.id_submitted_at IS DISTINCT FROM OLD.id_submitted_at
     OR NEW.id_reviewed_at IS DISTINCT FROM OLD.id_reviewed_at
     OR NEW.id_reviewer_id IS DISTINCT FROM OLD.id_reviewer_id
     OR NEW.age_verified IS DISTINCT FROM OLD.age_verified
     OR NEW.age_verified_at IS DISTINCT FROM OLD.age_verified_at
     OR NEW.phone_verified IS DISTINCT FROM OLD.phone_verified
     OR NEW.phone_verified_at IS DISTINCT FROM OLD.phone_verified_at
     OR NEW.selfie_submitted_at IS DISTINCT FROM OLD.selfie_submitted_at
     OR NEW.verified IS DISTINCT FROM OLD.verified
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.stripe_identity_session_id IS DISTINCT FROM OLD.stripe_identity_session_id
     OR NEW.stripe_identity_status IS DISTINCT FROM OLD.stripe_identity_status
     OR NEW.id_verification_rejection_reason IS DISTINCT FROM OLD.id_verification_rejection_reason
     OR NEW.verified_since IS DISTINCT FROM OLD.verified_since
     OR NEW.stripe_identity_last_event_at IS DISTINCT FROM OLD.stripe_identity_last_event_at
  THEN
    RAISE EXCEPTION 'Direct client writes to financial, risk, verification, or Stripe Connect profile fields are not permitted. These are managed exclusively by server-side functions.'
      USING ERRCODE = '42501'; -- insufficient_privilege
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM anon;
REVOKE ALL ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM authenticated;
REVOKE ALL ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM service_role;
GRANT EXECUTE ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() TO service_role;

DROP FUNCTION IF EXISTS public.admin_clear_earnings_hold(uuid, text);
DROP FUNCTION IF EXISTS public.wallet_uncleared_earnings_hold(uuid);
DROP FUNCTION IF EXISTS public.complete_wallet_card_refund(uuid, text, text);
DROP FUNCTION IF EXISTS public.begin_wallet_card_refund(uuid, numeric, integer);
DROP FUNCTION IF EXISTS public.record_payment_failure(uuid, text, text, text, text, text, boolean);
DROP FUNCTION IF EXISTS public.update_earned_balance(uuid, numeric, uuid);
DROP FUNCTION IF EXISTS public.wallet_credit_escrow_refund(uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.wallet_credit_release(uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.wallet_release_hold_reasons(uuid, uuid);
DROP FUNCTION IF EXISTS public.account_signup_ip(uuid);
DROP FUNCTION IF EXISTS public.account_created_at(uuid);
DROP FUNCTION IF EXISTS public.wallet_debit_spend(uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.wallet_move(uuid, numeric, numeric);

DROP TRIGGER IF EXISTS trg_profiles_withdrawable_follow_balance ON public.profiles;
DROP FUNCTION IF EXISTS public.fn_profiles_withdrawable_follow_balance();

DROP INDEX IF EXISTS public.trust_review_queue_one_per_earnings_hold;
DROP INDEX IF EXISTS public.trust_review_queue_one_open_velocity_per_user;
DROP INDEX IF EXISTS public.idx_wallet_tx_deposit_card_fingerprint;
DROP INDEX IF EXISTS public.idx_wallet_tx_card_refund_deposit;

DROP TABLE IF EXISTS public.wallet_payment_failures;
DROP TABLE IF EXISTS public.account_signup_ips;

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_withdrawable_balance_bounds;
ALTER TABLE public.profiles DROP COLUMN IF EXISTS withdrawable_balance;
ALTER TABLE public.wallet_transactions DROP COLUMN IF EXISTS withdrawable_delta;

COMMIT;
