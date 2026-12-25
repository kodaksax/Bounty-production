-- Migration: index and prune moderation_sweep_runs (#1230)
-- Date: 2026-12-23
-- Rollback: supabase/rollbacks/production/20261223160000_moderation_sweep_runs_index_retention.down.sql
--
-- WHY
--   The job-health probe for moderation-sweep-10min runs
--   `SELECT max(run_at) FROM moderation_sweep_runs WHERE succeeded` every
--   5 minutes. The table has only its primary key, so every call reads every
--   row: prod 2026-12-23 had 12,740 rows, 25,755 sequential scans and 3 index
--   scans. It grows 144 rows a day and nothing ever deletes from it.
--
--   Measured the same day, the probe takes about 3 ms, and all probes together
--   about 30 ms. So this does not explain the cron's 1.2 s mean in #1230 (runs
--   average about 350 ms, p95 about 1.9 s, which points at contention when
--   several crons start on the same minute). This migration only stops the
--   one unbounded table from growing into a real cost.
--
-- WHAT
--   1. Index (run_at DESC). It serves the probe (backward scan, first
--      succeeded row) and the other readers, which all ask for the latest run:
--      admin_moderation_metrics() `max(run_at)` and
--      scripts/verify-anti-scam-gate.js `ORDER BY run_at DESC LIMIT 1`.
--   2. fn_prune_job_health() also deletes sweep runs older than 90 days. The
--      body is otherwise exactly 20261021230000's (checked against prod
--      2026-12-23). It runs daily from job-health-retention-daily.
--
-- Nothing reads run history older than the latest row, so 90 days is generous.

BEGIN;

CREATE INDEX IF NOT EXISTS moderation_sweep_runs_run_at_idx
  ON public.moderation_sweep_runs (run_at DESC);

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
  -- Only the latest run is ever read (#1230).
  DELETE FROM public.moderation_sweep_runs  WHERE run_at       < now() - interval '90 days';
$$;
REVOKE ALL ON FUNCTION public.fn_prune_job_health() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_prune_job_health() FROM anon, authenticated;

UPDATE public.job_health_expectations
   SET description = 'prunes job_health/ops_smoke_checks (30d), ops_http_requests (2d), moderation_sweep_runs (90d), resolved ops_alerts and admin_alert_deliveries (180d)'
 WHERE job_name = 'job-health-retention-daily';

COMMIT;
