-- Release fee check (Admin Operations Audit 2026-12-01, FIN-08).
--
-- What was wrong: from 11 to 13 Nov 2026 five production releases took a 5%
-- platform fee instead of 8% (wallet_transactions type 'release',
-- metadata.platform_fee / (amount + platform_fee) = 0.05; one of them the
-- $530 bounty dee58e86). Nothing compared the fee a release took with the
-- rate the app shows, so it went unnoticed.
--
-- What this adds:
--   fn_check_release_fee_rates(): every release since 2026-07-13 00:00 UTC
--   whose metadata.platform_fee is missing or is not 8% of the bounty amount
--   (amount paid to the helper + fee, the poster's price) gets one
--   reconciliation finding, release_fee_rate_mismatch (category money):
--     * fee above 8%: critical (the helper was underpaid);
--     * fee below 8% or missing: warning (the platform under-collected).
--   Tolerance is one cent (the fee is rounded to cents). A release that has
--   ever had this finding is not flagged again, even after it is resolved, so
--   resolving it sticks. Runs every 15 minutes (cron release-fee-rate-check,
--   with a job-health expectation).
--
-- Why 2026-07-13: production took 5% until 2026-07-12 16:02 UTC and 8% from
-- the release at 19:52 UTC that day (lib/constants/fees.ts records the switch
-- on 07-12). Releases before the switch were correct at the time.
--
-- 8% is PLATFORM_FEE_PERCENT in supabase/functions/_shared/platform-fee.ts. If
-- the rate changes, add the new rate with its start date here.
--
-- Read-only on money: it writes findings, never touches a wallet row.
--
-- Down: supabase/rollbacks/{staging,production}/20261208045259_release_fee_rate_check.down.sql

BEGIN;

-- One open finding per release: same function as 20261208043834 plus one type.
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

CREATE OR REPLACE FUNCTION public.fn_check_release_fee_rates()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  -- PLATFORM_FEE_PERCENT (supabase/functions/_shared/platform-fee.ts).
  c_rate  CONSTANT numeric     := 0.08;
  c_since CONSTANT timestamptz := '2026-07-13 00:00:00+00';
  r   record;
  v_n integer := 0;
BEGIN
  FOR r IN
    SELECT w.id, w.user_id, w.bounty_id, w.created_at, w.status::text AS status,
           abs(w.amount) AS paid_to_helper,
           CASE WHEN (w.metadata ->> 'platform_fee') ~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$'
                THEN (w.metadata ->> 'platform_fee')::numeric END AS fee
      FROM public.wallet_transactions w
     WHERE w.type::text = 'release'
       AND w.status::text <> 'failed'
       AND w.created_at >= c_since
       AND w.amount <> 0                       -- honor bounties move no money
       AND NOT EXISTS (                         -- flagged once, ever
             SELECT 1 FROM public.reconciliation_findings f
              WHERE f.finding_key = 'release_fee_rate_mismatch:' || w.id::text)
  LOOP
    DECLARE
      v_gross    numeric := r.paid_to_helper + COALESCE(r.fee, 0);
      v_expected numeric := round((r.paid_to_helper + COALESCE(r.fee, 0)) * c_rate, 2);
    BEGIN
      CONTINUE WHEN r.fee IS NOT NULL AND abs(r.fee - v_expected) <= 0.01;

      PERFORM public.record_reconciliation_finding(
        'release_fee_rate_mismatch',
        CASE WHEN r.fee IS NOT NULL AND r.fee > v_expected THEN 'critical' ELSE 'warning' END,
        r.user_id,
        jsonb_strip_nulls(jsonb_build_object(
          'transactionId',   r.id,
          'bountyId',        r.bounty_id,
          'releasedAt',      r.created_at,
          'releaseStatus',   r.status,
          'paidToHelper',    r.paid_to_helper,
          'platformFee',     r.fee,
          'bountyAmount',    v_gross,
          'expectedFee',     v_expected,
          'expectedPercent', c_rate * 100,
          'feePercent',      CASE WHEN r.fee IS NOT NULL AND v_gross > 0 THEN round(r.fee / v_gross * 100, 2) END,
          'note', CASE
            WHEN r.fee IS NULL THEN 'This release has no metadata.platform_fee, so the fee it took is unknown.'
            WHEN r.fee > v_expected THEN 'The fee is above 8%: the helper was paid less than they should have been.'
            ELSE 'The fee is below 8%: the platform collected less than the rate the app shows.'
          END)),
        false);
      v_n := v_n + 1;
    END;
  END LOOP;
  RETURN v_n;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_check_release_fee_rates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_check_release_fee_rates() TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, description)
VALUES ('release-fee-rate-check', interval '1 hour',
        'flags releases whose platform fee is not 8% (fn_check_release_fee_rates, every 15 min)')
ON CONFLICT (job_name) DO NOTHING;

DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'release-fee-rate-check';
  PERFORM cron.schedule('release-fee-rate-check', '11,26,41,56 * * * *',
    $$SELECT public.fn_check_release_fee_rates(); SELECT public.record_job_heartbeat('release-fee-rate-check');$$);
END
$do$;

COMMIT;
