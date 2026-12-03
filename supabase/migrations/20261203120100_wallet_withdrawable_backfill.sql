-- =====================================================================
-- Backfill profiles.withdrawable_balance, and the reconciliation check.
-- Requires 20261203120000_wallet_two_balances.sql.
--
-- This migration only CREATES the functions. Nothing is written until
-- someone runs:
--
--   SELECT * FROM public.wallet_withdrawable_backfill(false);  -- dry run, writes nothing
--   SELECT * FROM public.wallet_withdrawable_backfill(true);   -- apply (once)
--   SELECT * FROM public.wallet_withdrawable_backfill_revert(); -- undo the apply
--
-- FORMULA (per user, rows written before 20261203120000 only, i.e.
-- withdrawable_delta IS NULL):
--   earned = completed releases
--          + completed admin adjustments
--          - completed and manually_paid withdrawals
--          - pending withdrawals (their balance is already debited; if they
--            fail, fail_legacy_withdrawal returns them as withdrawable)
--   new withdrawable = greatest(0, least(balance, current withdrawable + earned))
--   suspended and banned accounts: 0.
-- "current withdrawable" is 0 when this runs straight after the schema
-- migration; it carries any earned money recorded in between.
--
-- Each applied row is logged in wallet_withdrawable_backfill with the value
-- before and after. The difference is the user's opening withdrawable
-- amount, which the reconciliation adds to the per-row withdrawable_delta
-- written since.
--
-- Rollback: supabase/rollbacks/production/20261203120100_wallet_withdrawable_backfill.down.sql
-- =====================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.wallet_withdrawable_backfill (
  user_id                uuid PRIMARY KEY,
  account_status         text,
  balance                numeric(10,2) NOT NULL,
  releases               numeric(12,2) NOT NULL,
  admin_adjustments      numeric(12,2) NOT NULL,
  withdrawals_completed  numeric(12,2) NOT NULL,
  withdrawals_pending    numeric(12,2) NOT NULL,
  previous_withdrawable  numeric(10,2) NOT NULL,
  applied_withdrawable   numeric(10,2) NOT NULL,
  applied_at             timestamptz NOT NULL DEFAULT now(),
  reverted_at            timestamptz
);
ALTER TABLE public.wallet_withdrawable_backfill ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_withdrawable_backfill FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.wallet_withdrawable_backfill(p_apply boolean DEFAULT false)
RETURNS TABLE(
  user_id               uuid,
  account_status        text,
  balance               numeric,
  releases              numeric,
  admin_adjustments     numeric,
  withdrawals_completed numeric,
  withdrawals_pending   numeric,
  previous_withdrawable numeric,
  new_withdrawable      numeric,
  changed               boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_withdrawable_backfill: backend-only function' USING ERRCODE = '42501';
  END IF;

  IF p_apply AND EXISTS (SELECT 1 FROM public.wallet_withdrawable_backfill b WHERE b.reverted_at IS NULL) THEN
    RAISE EXCEPTION 'wallet_withdrawable_backfill: already applied; revert it first' USING ERRCODE = '55000';
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS _wwb (
    user_id uuid, account_status text, balance numeric, releases numeric, admin_adjustments numeric,
    withdrawals_completed numeric, withdrawals_pending numeric, previous_withdrawable numeric,
    new_withdrawable numeric
  ) ON COMMIT DROP;
  TRUNCATE _wwb;

  INSERT INTO _wwb
  SELECT p.id, p.account_status, p.balance,
         COALESCE(a.releases, 0), COALESCE(a.adj, 0), COALESCE(a.wd_done, 0), COALESCE(a.wd_pending, 0),
         p.withdrawable_balance,
         CASE WHEN p.account_status IN ('suspended', 'banned') THEN 0
              ELSE GREATEST(0, LEAST(p.balance,
                     p.withdrawable_balance + COALESCE(a.releases, 0) + COALESCE(a.adj, 0)
                     - COALESCE(a.wd_done, 0) - COALESCE(a.wd_pending, 0)))
         END
    FROM public.profiles p
    LEFT JOIN (
      SELECT w.user_id,
             sum(w.amount)      FILTER (WHERE w.type = 'release' AND w.status = 'completed')                     AS releases,
             sum(w.amount)      FILTER (WHERE w.type = 'admin_adjustment' AND w.status = 'completed')            AS adj,
             sum(abs(w.amount)) FILTER (WHERE w.type = 'withdrawal' AND w.status IN ('completed', 'manually_paid')) AS wd_done,
             sum(abs(w.amount)) FILTER (WHERE w.type = 'withdrawal' AND w.status = 'pending')                    AS wd_pending
        FROM public.wallet_transactions w
       WHERE w.withdrawable_delta IS NULL
       GROUP BY w.user_id
    ) a ON a.user_id = p.id;

  IF p_apply THEN
    DELETE FROM public.wallet_withdrawable_backfill;

    INSERT INTO public.wallet_withdrawable_backfill
      (user_id, account_status, balance, releases, admin_adjustments, withdrawals_completed,
       withdrawals_pending, previous_withdrawable, applied_withdrawable)
    SELECT t.user_id, t.account_status, t.balance, t.releases, t.admin_adjustments, t.withdrawals_completed,
           t.withdrawals_pending, t.previous_withdrawable, t.new_withdrawable
      FROM _wwb t
     WHERE t.new_withdrawable IS DISTINCT FROM t.previous_withdrawable;

    PERFORM set_config('app.bypass_profile_guard', 'on', true);
    UPDATE public.profiles p
       SET withdrawable_balance = t.new_withdrawable, updated_at = now()
      FROM _wwb t
     WHERE p.id = t.user_id
       AND t.new_withdrawable IS DISTINCT FROM t.previous_withdrawable;
    PERFORM set_config('app.bypass_profile_guard', 'off', true);
  END IF;

  RETURN QUERY
  SELECT t.user_id, t.account_status, t.balance, t.releases, t.admin_adjustments, t.withdrawals_completed,
         t.withdrawals_pending, t.previous_withdrawable, t.new_withdrawable,
         t.new_withdrawable IS DISTINCT FROM t.previous_withdrawable
    FROM _wwb t
   WHERE t.balance > 0 OR t.new_withdrawable IS DISTINCT FROM t.previous_withdrawable
   ORDER BY t.balance DESC, t.user_id;
END;
$function$;

-- Undo the apply: subtract what the backfill added, keeping anything earned
-- since (bounded by the current balance).
CREATE OR REPLACE FUNCTION public.wallet_withdrawable_backfill_revert()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_n integer;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_withdrawable_backfill_revert: backend-only function' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  UPDATE public.profiles p
     SET withdrawable_balance = GREATEST(0, LEAST(p.balance,
           p.withdrawable_balance - (b.applied_withdrawable - b.previous_withdrawable))),
         updated_at = now()
    FROM public.wallet_withdrawable_backfill b
   WHERE b.user_id = p.id AND b.reverted_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  UPDATE public.wallet_withdrawable_backfill SET reverted_at = now() WHERE reverted_at IS NULL;
  RETURN v_n;
END;
$function$;

-- withdrawable_balance = opening (backfill) + releases + withdrawable
-- adjustments + earned money returned by escrow refunds - earned money spent
-- - withdrawals, per user, from wallet_transactions.withdrawable_delta.
CREATE OR REPLACE FUNCTION public.wallet_withdrawable_reconciliation()
RETURNS TABLE(
  user_id                  uuid,
  balance                  numeric,
  withdrawable_balance     numeric,
  opening                  numeric,
  releases                 numeric,
  withdrawable_adjustments numeric,
  earned_returned          numeric,
  earned_spent             numeric,
  withdrawals              numeric,
  expected                 numeric,
  drift                    numeric,
  bounds_ok                boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH d AS (
    SELECT w.user_id,
           COALESCE(sum(w.withdrawable_delta) FILTER (WHERE w.type = 'release'), 0)                           AS releases,
           COALESCE(sum(w.withdrawable_delta) FILTER (WHERE w.type = 'admin_adjustment'), 0)                  AS adj,
           COALESCE(sum(w.withdrawable_delta) FILTER (WHERE w.type = 'refund' AND w.withdrawable_delta > 0), 0) AS returned,
           COALESCE(-sum(w.withdrawable_delta) FILTER (WHERE w.type NOT IN ('release', 'admin_adjustment', 'withdrawal')
                                                         AND w.withdrawable_delta < 0), 0)                    AS spent,
           COALESCE(-sum(w.withdrawable_delta) FILTER (WHERE w.type = 'withdrawal'), 0)                       AS withdrawals
      FROM public.wallet_transactions w
     WHERE w.withdrawable_delta IS NOT NULL
     GROUP BY w.user_id
  ), o AS (
    SELECT b.user_id, sum(b.applied_withdrawable - b.previous_withdrawable) AS opening
      FROM public.wallet_withdrawable_backfill b
     WHERE b.reverted_at IS NULL
     GROUP BY b.user_id
  )
  SELECT p.id, p.balance, p.withdrawable_balance,
         COALESCE(o.opening, 0), COALESCE(d.releases, 0), COALESCE(d.adj, 0), COALESCE(d.returned, 0),
         COALESCE(d.spent, 0), COALESCE(d.withdrawals, 0),
         x.expected,
         p.withdrawable_balance - x.expected,
         (p.withdrawable_balance >= 0 AND p.withdrawable_balance <= p.balance)
    FROM public.profiles p
    LEFT JOIN d ON d.user_id = p.id
    LEFT JOIN o ON o.user_id = p.id
    CROSS JOIN LATERAL (
      SELECT COALESCE(o.opening, 0) + COALESCE(d.releases, 0) + COALESCE(d.adj, 0) + COALESCE(d.returned, 0)
             - COALESCE(d.spent, 0) - COALESCE(d.withdrawals, 0) AS expected
    ) x
   WHERE p.withdrawable_balance <> 0 OR d.user_id IS NOT NULL OR o.user_id IS NOT NULL;
$function$;

COMMENT ON FUNCTION public.wallet_withdrawable_reconciliation() IS
  'Per user: withdrawable_balance vs opening + releases + withdrawable adjustments + earned returned - earned spent - withdrawals. drift <> 0 means a balance change that did not record withdrawable_delta (for example fn_close_dispute_hold).';

DO $grants$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.wallet_withdrawable_backfill(boolean)',
    'public.wallet_withdrawable_backfill_revert()',
    'public.wallet_withdrawable_reconciliation()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END
$grants$;

COMMIT;
