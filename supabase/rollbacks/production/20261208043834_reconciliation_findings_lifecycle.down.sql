-- Rollback for 20261208043834_reconciliation_findings_lifecycle.sql.
-- Restores fn_reconciliation_finding_key and fn_digest_unresolved_findings as
-- they were live on staging and production on 2026-12-08 (identical md5), and
-- fn_admin_reconciliation_metrics as of 20261208042910. Findings closed while
-- this was live stay closed; their resolution text says why. Roll the app
-- back first: the Reconciliation screen calls the RPCs dropped here.
BEGIN;

DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'reconciliation-findings-auto-resolve';
END
$do$;
DELETE FROM public.job_health_expectations WHERE job_name = 'reconciliation-findings-auto-resolve';

CREATE OR REPLACE FUNCTION public.fn_digest_unresolved_findings()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_rows       jsonb;
  v_total      bigint;
  v_recipients uuid[];
BEGIN
  SELECT jsonb_agg(t ORDER BY t.n DESC), COALESCE(sum(t.n), 0)
  INTO v_rows, v_total
  FROM (
    SELECT
      finding_type,
      severity,
      count(*)     AS n,
      min(run_at)  AS oldest
    FROM public.reconciliation_findings
    WHERE acknowledged_at IS NULL
      AND severity IN ('warning', 'info')
      AND run_at < now() - INTERVAL '48 hours'
    GROUP BY finding_type, severity
  ) t;

  IF COALESCE(v_total, 0) = 0 THEN
    RETURN;
  END IF;

  v_recipients := public.fn_admin_recipient_ids();
  IF array_length(v_recipients, 1) IS NULL THEN
    RAISE WARNING 'fn_digest_unresolved_findings: no admin recipient; digest not sent';
    RETURN;
  END IF;

  INSERT INTO public.notifications_outbox (recipients, title, body, data)
  VALUES (
    to_jsonb(v_recipients),
    'Reconciliation digest',
    v_total || ' unresolved findings older than 48h',
    jsonb_build_object(
      'type',      'reconciliation_digest',
      'digest',    true,
      'total',     v_total,
      'breakdown', v_rows
    )
  );

EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_digest_unresolved_findings failed: %', SQLERRM;
END;
$function$
;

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
  -- the audit record. Verified against every open finding_type in production
  -- on 2026-09-01: with these fallbacks, 0 open findings fail to derive a key.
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
      -- Liquidity anomaly (BNTY-02): one open row per bounty that can never be
      -- matched because it is in_person with no location.
      WHEN 'bounty_liquidity_no_candidates'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      -- The poster gave an address but we never turned it into a point.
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
$function$
;

CREATE OR REPLACE FUNCTION public.fn_admin_reconciliation_metrics()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    'reconciliation_findings', jsonb_build_object('value', count(*)),
    'reconciliation_critical', jsonb_build_object('value', count(*) FILTER (WHERE severity = 'critical')))
    FROM public.reconciliation_findings
   WHERE resolved_at IS NULL;
$function$;
REVOKE ALL ON FUNCTION public.fn_admin_reconciliation_metrics() FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.admin_list_reconciliation_findings(text, text, integer);
DROP FUNCTION IF EXISTS public.admin_reconciliation_status();
DROP FUNCTION IF EXISTS public.admin_resolve_reconciliation_finding(uuid, text);
DROP FUNCTION IF EXISTS public.admin_ack_reconciliation_finding(uuid, text);
DROP FUNCTION IF EXISTS public.fn_resolve_settled_findings();

DROP TRIGGER IF EXISTS trg_reconciliation_findings_classify ON public.reconciliation_findings;
DROP FUNCTION IF EXISTS public.fn_reconciliation_finding_classify();
DROP INDEX IF EXISTS public.idx_reconciliation_findings_open_category;
ALTER TABLE public.reconciliation_findings DROP CONSTRAINT IF EXISTS reconciliation_findings_category_check;
ALTER TABLE public.reconciliation_findings
  DROP COLUMN IF EXISTS category,
  DROP COLUMN IF EXISTS auto_resolved_at,
  DROP COLUMN IF EXISTS acknowledge_note;
DROP FUNCTION IF EXISTS public.fn_reconciliation_finding_category(text);

-- The edge function falls back to writing reports without these columns.
ALTER TABLE public.reconciliation_reports
  DROP COLUMN IF EXISTS compared_items,
  DROP COLUMN IF EXISTS accounts_checked;

COMMIT;
