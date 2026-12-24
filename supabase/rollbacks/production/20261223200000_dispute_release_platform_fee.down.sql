-- Rollback for supabase/migrations/20261223200000_dispute_release_platform_fee.sql (#1181).
-- Restores production's body as of 2026-12-23 (md5 ff956ee6fe3c0e5b8f8701715fd3d1e6):
-- a helper-win dispute release pays 100% of escrow with no platform_fee.

BEGIN;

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
  IF auth.role() = 'authenticated' THEN
    IF NOT public.is_admin() THEN
      RAISE EXCEPTION 'Admin role required to release wallet escrow for a dispute'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT d.bounty_id, d.status, d.winner
    INTO v_bounty_id, v_dispute_status, v_dispute_winner
    FROM public.bounty_disputes d
   WHERE d.id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_dispute_status <> 'resolved_hunter_wins'
     OR COALESCE(v_dispute_winner, '') <> 'hunter' THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT b.user_id, b.amount, b.is_for_honor, b.accepted_by
    INTO v_poster_id, v_bounty_amount, v_is_for_honor, v_hunter_id
    FROM public.bounties b
   WHERE b.id = v_bounty_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bounty % not found for dispute %', v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF COALESCE(v_is_for_honor, FALSE)
     OR v_bounty_amount IS NULL
     OR v_bounty_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_hunter_id IS NULL THEN
    RAISE EXCEPTION 'Bounty % has no accepted_by hunter; cannot release funds for dispute %',
      v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0001';
  END IF;

  SELECT wt.id
    INTO v_existing_settlement
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type IN ('release', 'refund')
     AND wt.status = 'completed'
   LIMIT 1;

  IF v_existing_settlement IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_existing_settlement, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT wt.id, wt.amount
    INTO v_escrow_tx_id, v_escrow_tx_amount
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type      = 'escrow'
     AND wt.status    = 'completed'
   LIMIT 1;

  IF v_escrow_tx_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  v_release_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

  IF v_release_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, v_escrow_tx_id, NULL::NUMERIC;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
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

  PERFORM public.wallet_credit_release(v_release_tx_id, v_hunter_id, v_release_amount);

  RETURN QUERY SELECT TRUE, v_release_tx_id, v_release_amount;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_release_wallet_escrow_for_dispute(integer) TO authenticated, service_role;

COMMIT;
