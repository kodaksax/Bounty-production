-- Rollback for 20261220120000_refund_payout_failed_after_paid.sql
-- Restores the 20261203120000 body: only a pending withdrawal can be failed.
-- Roll the webhooks function back first, or late failures will keep erroring.

BEGIN;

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
  SELECT wt.amount, wt.metadata
    INTO v_amount, v_metadata
    FROM public.wallet_transactions wt
   WHERE wt.id = p_transaction_id
     AND wt.user_id = p_user_id
     AND wt.type = 'withdrawal'
     AND wt.status = 'pending'
   FOR UPDATE;

  IF NOT FOUND THEN
    refunded := FALSE;
    refund_amount := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  refund_amount := ABS(v_amount);
  -- Earned money comes back as earned money.
  PERFORM public.wallet_move(p_user_id, refund_amount, refund_amount);

  UPDATE public.wallet_transactions
     SET status = 'failed',
         stripe_transfer_id = COALESCE(p_stripe_transfer_id, stripe_transfer_id),
         stripe_payout_id = COALESCE(p_stripe_payout_id, stripe_payout_id),
         updated_at = NOW(),
         metadata = COALESCE(v_metadata, '{}'::jsonb) || COALESCE(p_metadata_patch, '{}'::jsonb),
         withdrawable_delta = COALESCE(withdrawable_delta, 0) + refund_amount
   WHERE id = p_transaction_id;

  refunded := TRUE;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.fail_legacy_withdrawal(uuid, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_legacy_withdrawal(uuid, uuid, text, text, jsonb) TO service_role;

COMMIT;
