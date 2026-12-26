-- Tell an admin when the Stripe checks get slow, before they get cut off (#1231).
--
-- Both money checks read Stripe once per connected account, so they take longer
-- as accounts are added. The platform stops waiting for a function after 150
-- seconds, and a check that is cut off covers only part of the accounts. The
-- existing expectations notice a check that stopped running, not one that is
-- about to.
--
-- Two checks in the existing ops-alert system (fn_check_job_health, every five
-- minutes). Each fails when the last three runs of the past day all took longer
-- than 90 seconds, 60% of that limit. One slow run says nothing.
--   stripe-payout-reconciliation-run-time: reconciliation_reports.duration_ms,
--     which every run already writes.
--   stripe-balance-sync-run-time: job_health rows named stripe-balance-sync,
--     written by admin-withdrawals from this change on. Until it is deployed
--     there are none, and the check passes.
--
-- Read-only on money tables.
--
-- Rollback: supabase/rollbacks/production/20261227010000_money_check_run_time_alert.down.sql

BEGIN;

INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, detail_sql, description)
VALUES
  ('stripe-payout-reconciliation-run-time', interval '1 second',
   $q$SELECT CASE WHEN count(*) = 3 AND min(duration_ms) > 90000 THEN min(run_at) ELSE now() END
      FROM (SELECT run_at, duration_ms FROM public.reconciliation_reports
             WHERE error IS NULL AND duration_ms IS NOT NULL AND run_at > now() - interval '1 day'
             ORDER BY run_at DESC LIMIT 3) runs$q$,
   $q$SELECT jsonb_build_object('headline', format('the last 3 runs took %s seconds; the limit is 150.',
             string_agg(round(duration_ms / 1000.0)::text, ', ' ORDER BY run_at)))
      FROM (SELECT run_at, duration_ms FROM public.reconciliation_reports
             WHERE error IS NULL AND duration_ms IS NOT NULL AND run_at > now() - interval '1 day'
             ORDER BY run_at DESC LIMIT 3) runs$q$,
   'reconciliation edge fn run time: fails when 3 runs in a row take over 90s (60% of the 150s request limit)'),
  ('stripe-balance-sync-run-time', interval '1 second',
   $q$SELECT CASE WHEN count(*) = 3 AND min(ms) > 90000 THEN min(beat_at) ELSE now() END
      FROM (SELECT beat_at, (detail ->> 'duration_ms')::numeric AS ms FROM public.job_health
             WHERE job_name = 'stripe-balance-sync' AND beat_at > now() - interval '1 day'
             ORDER BY beat_at DESC LIMIT 3) runs$q$,
   $q$SELECT jsonb_build_object('headline', format('the last 3 runs took %s seconds; the limit is 150.',
             string_agg(round(ms / 1000.0)::text, ', ' ORDER BY beat_at)))
      FROM (SELECT beat_at, (detail ->> 'duration_ms')::numeric AS ms FROM public.job_health
             WHERE job_name = 'stripe-balance-sync' AND beat_at > now() - interval '1 day'
             ORDER BY beat_at DESC LIMIT 3) runs$q$,
   'admin-withdrawals run_stripe_balance_sync run time: fails when 3 runs in a row take over 90s (60% of the 150s request limit)')
ON CONFLICT (job_name) DO UPDATE
  SET max_silence = EXCLUDED.max_silence,
      probe_sql   = EXCLUDED.probe_sql,
      detail_sql  = EXCLUDED.detail_sql,
      description = EXCLUDED.description;

COMMIT;
