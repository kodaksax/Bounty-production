-- Rollback for 20261227170000_money_check_run_time_alert.sql
BEGIN;

DELETE FROM public.job_health_expectations
 WHERE job_name IN ('stripe-payout-reconciliation-run-time', 'stripe-balance-sync-run-time');

-- An open alert for a check that no longer exists would never clear.
UPDATE public.ops_alerts SET resolved_at = now()
 WHERE alert_key IN ('stripe-payout-reconciliation-run-time', 'stripe-balance-sync-run-time')
   AND resolved_at IS NULL;

COMMIT;
