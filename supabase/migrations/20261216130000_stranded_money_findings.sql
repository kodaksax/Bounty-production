-- Money left on a finished job gets noticed (#1164, #1163).
--
-- A job can end with its money still held: a poster's account deleted while a
-- helper was working, a job archived or cancelled without its refund, a card
-- payment whose release or refund Stripe finished and nobody recorded. Each of
-- those sat unseen for two to three months. Reconciliation compared
-- withdrawals and transfers, never jobs.
--
-- This adds the question. The reconciliation function asks it every 15 minutes
-- and files a finding per job (admin Money section, daily digest):
--
--   money_held_on_closed_job            the job is completed, cancelled,
--                                       archived or deleted, and money is held
--   refund_not_recorded                 a card refund has read "pending" for
--                                       three days
--   card_release_unconfirmed            a release Stripe should have confirmed
--                                       and hasn't, or shows as reversed or
--                                       missing
--   card_release_confirmed_from_stripe  a release confirmed by reading the
--                                       transfer, because its event never came
--
-- Read only, apart from closing its own findings: nothing here moves money or
-- decides who should get it.
--
--   fn_money_held_on_closed_jobs()   the question, using the rule that already
--                                    refuses to delete a job while money is held
--   fn_reconciliation_finding_key()  one open finding per job or transfer
--   fn_resolve_settled_findings()    closes them once nothing is held
--
-- The last two are the live bodies plus the parts marked 20261216130000.
--
-- Rollback: supabase/rollbacks/{production,staging}/20261216130000_stranded_money_findings.down.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_money_held_on_closed_jobs(p_settled_for interval DEFAULT interval '1 hour')
RETURNS TABLE (
  bounty_id   uuid,
  title       text,
  status      text,
  amount      numeric,
  reason      text,
  poster_id   uuid,
  helper_id   uuid,
  is_internal boolean,
  closed_at   timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT b.id, b.title, b.status::text, b.amount, held.reason,
         COALESCE(b.poster_id, b.user_id, b.former_poster_id), b.accepted_by,
         COALESCE(b.is_test, false) OR COALESCE(p.is_internal, false),
         b.updated_at
    FROM public.bounties b
    LEFT JOIN public.profiles p ON p.id = COALESCE(b.poster_id, b.user_id)
    CROSS JOIN LATERAL (SELECT public.fn_bounty_unsettled_escrow_reason(b.id) AS reason) held
   WHERE b.status::text IN ('completed', 'cancelled', 'archived', 'deleted')
     -- Closing a job and settling it are separate writes; give them time.
     AND b.updated_at < now() - p_settled_for
     AND held.reason IS NOT NULL
     -- These two are followed up by their own checks.
     AND held.reason NOT IN ('stripe_payment_refund_pending', 'stripe_payment_release_pending')
     -- Only jobs that ever had money on them, so this stays one index probe each.
     AND (EXISTS (SELECT 1 FROM public.wallet_transactions w WHERE w.bounty_id = b.id AND w.type::text = 'escrow')
          OR EXISTS (SELECT 1 FROM public.bounty_payments bp WHERE bp.bounty_id = b.id)
          OR EXISTS (SELECT 1 FROM public.bounty_v3_funding f WHERE f.bounty_id = b.id))
   ORDER BY b.updated_at DESC
   LIMIT 200;
$$;

COMMENT ON FUNCTION public.fn_money_held_on_closed_jobs(interval) IS
  'Finished jobs that still hold money, newest first. Read by the reconciliation edge function; moves nothing.';

REVOKE ALL ON FUNCTION public.fn_money_held_on_closed_jobs(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_money_held_on_closed_jobs(interval) TO service_role;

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
      -- 20261216130000: one per job, until the money is settled.
      WHEN 'money_held_on_closed_job'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      WHEN 'refund_not_recorded'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      WHEN 'card_release_unconfirmed'
        THEN COALESCE(p_details->>'transferId', p_details->>'bountyId')
      WHEN 'card_release_confirmed_from_stripe'
        THEN COALESCE(p_details->>'transferId', p_details->>'bountyId')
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
  v_n    integer;
  v_jobs integer;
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

  -- 20261216130000: a job's money finding closes once nothing is held on it.
  WITH settled AS (
    SELECT f.id, b.id AS bounty_id
      FROM public.reconciliation_findings f
      JOIN public.bounties b
        ON b.id::text = COALESCE(f.details ->> 'bountyId', f.details ->> 'bounty_id')
     WHERE f.resolved_at IS NULL
       AND f.category = 'money'
       AND f.finding_type IN ('money_held_on_closed_job', 'refund_not_recorded', 'card_release_unconfirmed')
       AND public.fn_bounty_unsettled_escrow_reason(b.id) IS NULL
  )
  UPDATE public.reconciliation_findings f
     SET resolved_at      = now(),
         auto_resolved_at = now(),
         resolved_by      = NULL,
         resolution       = format('Closed automatically: nothing is held on job %s any more.', s.bounty_id)
    FROM settled s
   WHERE f.id = s.id
     AND f.resolved_at IS NULL;
  GET DIAGNOSTICS v_jobs = ROW_COUNT;

  RETURN v_n + v_jobs;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_resolve_settled_findings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_resolve_settled_findings() TO service_role;

COMMIT;
