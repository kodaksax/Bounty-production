-- Rollback for 20261228180000_lifecycle_email_events.sql
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'drain-lifecycle-email-events') THEN
      PERFORM cron.unschedule('drain-lifecycle-email-events');
    END IF;
  END IF;
  IF to_regclass('public.job_health_expectations') IS NOT NULL THEN
    DELETE FROM public.job_health_expectations WHERE job_name = 'drain-lifecycle-email-events';
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_queue_lifecycle_signup_event ON public.profiles;
DROP TRIGGER IF EXISTS trg_queue_lifecycle_bounty_posted_event ON public.bounties;
DROP FUNCTION IF EXISTS public.queue_lifecycle_signup_event();
DROP FUNCTION IF EXISTS public.queue_lifecycle_bounty_posted_event();
DROP FUNCTION IF EXISTS public.drain_lifecycle_email_events();
DROP TABLE IF EXISTS public.lifecycle_email_events;

COMMIT;
