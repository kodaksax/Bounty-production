-- Rolls back 20261215150000_attribution_write_alert.sql.
-- Stops the check and closes its open alert. No attribution data is touched.
BEGIN;
DELETE FROM public.job_health_expectations WHERE job_name = 'attribution-writes-daily';
UPDATE public.ops_alerts
   SET resolved_at = now(), resolution_note = 'Check removed (20261215150000 rolled back).'
 WHERE alert_key = 'attribution-writes-daily' AND resolved_at IS NULL;
DROP FUNCTION IF EXISTS public.fn_attribution_write_check(date);
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261215150000';
COMMIT;
