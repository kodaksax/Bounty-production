-- Rollback for supabase/migrations/20261231210000_hire_in_app_reminder.sql.
-- Stops the hourly reminder and removes its function and ledger.
-- 'hire_in_app_reminder' stays in notifications_type_check: removing it would
-- fail once a bell row of that type exists, and an unused allowed value is
-- harmless (the same choice earlier type migrations made).

BEGIN;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'hire-in-app-reminder-hourly';
END $$;

DELETE FROM public.job_health_expectations WHERE job_name = 'hire-in-app-reminder-hourly';

DROP FUNCTION IF EXISTS public.fn_remind_hire_in_app();
DROP TABLE IF EXISTS public.hire_in_app_reminder_ledger;

COMMIT;
