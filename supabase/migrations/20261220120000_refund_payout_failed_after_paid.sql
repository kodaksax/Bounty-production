-- Migration: refund a withdrawal whose payout failed after it was paid
-- Date: 2026-12-20
-- Rollback: supabase/rollbacks/production/20261220120000_refund_payout_failed_after_paid.down.sql
--
-- A bank can return a payout days after Stripe reported it paid; Stripe then
-- changes it from paid to failed, within 5 business days. By then payout.paid
-- has completed our row, and fail_legacy_withdrawal only touched pending rows,
-- so the hunter had neither the money nor their balance.
--
-- A completed row may now be failed too, but only by naming the payout it was
-- completed on. Everything else is unchanged, and a failed row still cannot be
-- refunded again.
--
-- Apply BEFORE deploying the webhooks function that relies on it.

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
  v_status   public.wallet_tx_status_enum;
BEGIN
  SELECT wt.amount, wt.metadata, wt.status
    INTO v_amount, v_metadata, v_status
    FROM public.wallet_transactions wt
   WHERE wt.id = p_transaction_id
     AND wt.user_id = p_user_id
     AND wt.type = 'withdrawal'
     AND (
       wt.status = 'pending'
       -- Stripe can report a payout paid and then failed. Only the failure of
       -- this row's own payout may undo a completed withdrawal.
       OR (wt.status = 'completed' AND wt.stripe_payout_id = p_stripe_payout_id)
     )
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
         -- 'paid' stopped being true. The webhook writes the final outcome once
         -- the transfer has been taken back.
         stripe_payout_status = CASE WHEN v_status = 'completed' THEN NULL ELSE stripe_payout_status END,
         completed_at = CASE WHEN v_status = 'completed' THEN NULL ELSE completed_at END,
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
