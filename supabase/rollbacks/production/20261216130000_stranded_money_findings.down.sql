-- Rollback for 20261216130000_stranded_money_findings.sql (production).
--
-- Redeploy the previous reconciliation function first: the current one calls
-- fn_money_held_on_closed_jobs (it logs and carries on if that is missing).
-- Findings already filed stay; close them by hand.

BEGIN;

DROP FUNCTION IF EXISTS public.fn_money_held_on_closed_jobs(interval);

CREATE OR REPLACE FUNCTION public.fn_reconciliation_finding_key(p_finding_type text, p_details jsonb, p_user_id uuid DEFAULT NULL::uuid)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  -- Detail key casing is NOT uniform across producers: the `reconciliation`
  -- Edge Function writes camelCase (transactionId, payoutId, accountId) while
  -- the DB-side run_withdrawal_reconciliation() writes snake_case
  -- (transaction_id, stripe_account_id). Both are accepted here rather than
  -- normalised at the source, because rewriting historical details would edit
  -- the audit record.
  SELECT CASE
    WHEN subject IS NULL OR btrim(subject) = '' THEN NULL
    ELSE p_finding_type || ':' || btrim(subject)
  END
  FROM (
    SELECT CASE p_finding_type
      WHEN 'orphan_stripe_payout'        THEN p_details->>'payoutId'
      WHEN 'orphan_ledger_withdrawal'    THEN p_details->>'payoutId'
      WHEN 'payout_id_never_recorded'    THEN p_details->>'payoutId'
      WHEN 'completed_withdrawal_without_payout'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stale_pending_withdrawal'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'withdrawal_missing_transfer_id'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stuck_pending_withdrawal'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'connect_account_mismatch'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stripe_account_unreadable'
        THEN COALESCE(p_details->>'accountId', p_details->>'stripe_account_id')
      WHEN 'connect_account_balance_drift'
        THEN COALESCE(p_details->>'stripe_account_id', p_details->>'accountId', p_user_id::text)
      -- balance_drift is per user and its details carry only the amounts.
      WHEN 'balance_drift'
        THEN COALESCE(p_details->>'transaction_id', p_details->>'user_id', p_user_id::text)
      WHEN 'amount_mismatch'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'status_mismatch'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      -- 20261208043834 (FIN-09): one open row per slow payout, not one per run.
      WHEN 'payout_pending_too_long'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      -- 20261208045259 (FIN-08): one finding per release.
      WHEN 'release_fee_rate_mismatch'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'bounty_liquidity_no_candidates'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      WHEN 'bounty_location_not_geocoded'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      -- Rollups describe a set, not a row: one open rollup per type is correct.
      WHEN 'completed_withdrawal_without_payout_total' THEN p_finding_type
      WHEN 'completed_withdrawal_without_payout_grandfathered' THEN p_finding_type
      WHEN 'invariant_sweep_failed'      THEN p_finding_type
      WHEN 'platform_balance_drift'      THEN p_finding_type
      ELSE NULL
    END AS subject
  ) s;
$function$;

CREATE OR REPLACE FUNCTION public.fn_resolve_settled_findings()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_n integer;
BEGIN
  WITH settled AS (
    SELECT f.id, wt.id AS tx_id, wt.stripe_payout_id
      FROM public.reconciliation_findings f
      JOIN public.wallet_transactions wt
        ON wt.id::text = COALESCE(f.details ->> 'transactionId', f.details ->> 'transaction_id')
     WHERE f.resolved_at IS NULL
       AND f.category = 'money'
       AND f.finding_type IN ('stuck_pending_withdrawal', 'stale_pending_withdrawal',
                              'withdrawal_missing_transfer_id', 'completed_withdrawal_without_payout',
                              'payout_pending_too_long', 'payout_id_never_recorded')
       AND wt.type::text = 'withdrawal'
       AND wt.status::text = 'completed'
       AND wt.stripe_payout_status = 'paid'
       AND wt.stripe_payout_id IS NOT NULL
       -- A finding about a specific payout closes only on THAT payout.
       AND (NOT (f.details ? 'payoutId') OR f.details ->> 'payoutId' = wt.stripe_payout_id)
  )
  UPDATE public.reconciliation_findings f
     SET resolved_at      = now(),
         auto_resolved_at = now(),
         resolved_by      = NULL,
         resolution       = format('Closed automatically: withdrawal %s settled in Stripe (payout %s paid).',
                                   s.tx_id, s.stripe_payout_id)
    FROM settled s
   WHERE f.id = s.id
     AND f.resolved_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_resolve_settled_findings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_resolve_settled_findings() TO service_role;

COMMIT;
