-- Rollback for 20261223160000_moderation_sweep_runs_index_retention.sql
-- Restores fn_prune_job_health exactly as 20261021230000 defined it and drops
-- the index. Rows already pruned are not restored (they were never read).

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_prune_job_health()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  DELETE FROM public.job_health             WHERE beat_at      < now() - interval '30 days';
  DELETE FROM public.ops_smoke_checks       WHERE requested_at < now() - interval '30 days';
  DELETE FROM public.ops_alerts             WHERE resolved_at  < now() - interval '180 days';
  -- pg_net keeps responses ~6h; labels older than that attribute nothing.
  DELETE FROM public.ops_http_requests      WHERE created_at   < now() - interval '2 days';
  DELETE FROM public.admin_alert_deliveries WHERE created_at   < now() - interval '180 days';
$$;
REVOKE ALL ON FUNCTION public.fn_prune_job_health() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_prune_job_health() FROM anon, authenticated;

UPDATE public.job_health_expectations
   SET description = 'prunes job_health/ops_smoke_checks (30d), ops_http_requests (2d), resolved ops_alerts and admin_alert_deliveries (180d)'
 WHERE job_name = 'job-health-retention-daily';

DROP INDEX IF EXISTS public.moderation_sweep_runs_run_at_idx;

COMMIT;
