-- Migration: an admin can return unspent added money to a user's card
-- Date: 2027-01-01
-- Rollback: supabase/rollbacks/production/20270101120000_admin_wallet_card_refund.down.sql
-- Checked by scripts/verify-admin-wallet-card-refund-pglite.mjs
--
-- WHY
--   People who add money and never spend it are told to contact support, but
--   support had no way to send it back: self-serve refunds are off
--   (WALLET_SELF_REFUND_ENABLED) and the refund code only served the caller.
--
-- WHAT
--   1. admin_action_log accepts 'wallet_card_refund'. The type is added to
--      whatever list the database has, so no other type is dropped.
--   2. admin_begin_wallet_card_refund(): begin_wallet_card_refund() plus the
--      audit row, in one transaction. No record, no refund. The limits are
--      unchanged: unspent added money only, the user's own card deposits.
--      Service role only; POST /wallet/admin/refund-to-card checks the admin.
--
-- ORDER
--   Before or after the wallet function. Until this is applied the admin
--   route answers "unavailable" and moves nothing.
--
-- No existing rows change.

BEGIN;

DO $$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'public.admin_action_log'::regclass
     AND conname = 'admin_action_log_action_type_check';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'admin_action_log_action_type_check not found';
  END IF;
  IF position('''wallet_card_refund''' IN v_def) = 0 THEN
    IF position('ARRAY[' IN v_def) = 0 THEN
      RAISE EXCEPTION 'admin_action_log_action_type_check has an unexpected form: %', v_def;
    END IF;
    ALTER TABLE public.admin_action_log DROP CONSTRAINT admin_action_log_action_type_check;
    EXECUTE 'ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check '
      || replace(v_def, 'ARRAY[', 'ARRAY[''wallet_card_refund''::text, ');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.admin_begin_wallet_card_refund(
  p_admin_id    uuid,
  p_user_id     uuid,
  p_amount      numeric,
  p_reason      text,
  p_window_days integer DEFAULT 180
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_plan jsonb;
  v_sent numeric;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'admin_begin_wallet_card_refund: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF p_admin_id IS NULL THEN
    RAISE EXCEPTION 'admin_required' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'amount_required' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;

  v_plan := public.begin_wallet_card_refund(p_user_id, p_amount, p_window_days);

  SELECT COALESCE(sum((a ->> 'amount')::numeric), 0) INTO v_sent
    FROM jsonb_array_elements(v_plan -> 'allocations') a;

  -- 'success' means the refund was started. Each payment's outcome is on its
  -- own wallet_transactions row, listed in metadata.
  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, amount, reason, result, metadata)
  VALUES
    (p_admin_id, 'wallet_card_refund', p_user_id, v_sent, btrim(p_reason),
     CASE WHEN v_sent > 0 THEN 'success' ELSE 'failure' END,
     jsonb_build_object('stage', 'started', 'requested', p_amount, 'plan', v_plan));

  RETURN v_plan;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_begin_wallet_card_refund(uuid, uuid, numeric, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_begin_wallet_card_refund(uuid, uuid, numeric, text, integer) TO service_role;

COMMIT;
