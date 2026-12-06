-- Rollback for 20261203120100_wallet_withdrawable_backfill.sql
--
-- If the backfill was applied, subtract what it added from each user's
-- withdrawable_balance (anything earned since is kept, bounded by balance),
-- then drop the backfill log, the three functions and the log table.
-- Run before 20261203120000_wallet_two_balances.down.sql.

BEGIN;

DO $revert$
BEGIN
  IF to_regprocedure('public.wallet_withdrawable_backfill_revert()') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.wallet_withdrawable_backfill WHERE reverted_at IS NULL) THEN
    PERFORM public.wallet_withdrawable_backfill_revert();
  END IF;
END
$revert$;

DROP FUNCTION IF EXISTS public.wallet_withdrawable_reconciliation();
DROP FUNCTION IF EXISTS public.wallet_withdrawable_backfill_revert();
DROP FUNCTION IF EXISTS public.wallet_withdrawable_backfill(boolean);
DROP TABLE IF EXISTS public.wallet_withdrawable_backfill;

COMMIT;
