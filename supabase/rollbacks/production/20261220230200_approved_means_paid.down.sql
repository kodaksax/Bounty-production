-- Rollback (production) of 20261220230200_approved_means_paid.sql.
-- Jobs the sweep already closed stay closed: they were paid.

BEGIN;

DROP TRIGGER IF EXISTS trg_completion_submissions_paid_approval ON public.completion_submissions;
DROP FUNCTION IF EXISTS public.fn_completion_submissions_require_payment();

DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'finish-paid-jobs';
END
$do$;
DELETE FROM public.job_health_expectations WHERE job_name = 'finish-paid-jobs';
DROP FUNCTION IF EXISTS public.fn_finish_paid_jobs(interval);

COMMIT;
