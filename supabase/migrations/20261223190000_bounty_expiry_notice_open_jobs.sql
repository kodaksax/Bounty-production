-- #1237: the "your job's time has passed" notice, fixed and scheduled.
--
-- enqueue_bounty_expiry_notifications() (20260712) has never run in
-- production: no cron calls it, and 0 bounty_expiry notifications exist. As
-- written it also told the poster of an IN-PROGRESS job, with a helper
-- working, that the job "is no longer active". Owner decision 2026-12-23: fix
-- it and schedule it.
--
-- What it does now, hourly:
--   * open jobs only (never in_progress or anything later);
--   * whose "when" window (end_date) ended within the last 7 days, so the
--     first run cannot send a backlog for long-gone windows;
--   * once per job (expiry_notified_at, as before);
--   * to the poster: "The time you set for "<title>" has passed. Change the
--     time or take it down." Tapping it opens the job page (app change).
-- Nothing about the job changes; it stays open.
--
-- Volume: 10 of 262 production jobs have ever had an end_date; 0 qualify today.
--
-- Rollback: supabase/rollbacks/production/20261223190000_bounty_expiry_notice_open_jobs.down.sql
-- Checked by scripts/verify-bounty-expiry-notice-pglite.mjs.

BEGIN;

CREATE OR REPLACE FUNCTION public.enqueue_bounty_expiry_notifications()
 RETURNS TABLE(outbox_id uuid, bounty_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  rec RECORD;
  new_outbox_id UUID;
BEGIN
  FOR rec IN
    SELECT
      b.id                             AS bounty_id,
      COALESCE(b.poster_id, b.user_id) AS poster_id,
      b.title                          AS bounty_title
    FROM public.bounties b
    WHERE b.end_date IS NOT NULL
      AND b.end_date < now()
      AND b.end_date >= now() - interval '7 days'
      AND b.status = 'open'
      AND b.expiry_notified_at IS NULL
      AND COALESCE(b.poster_id, b.user_id) IS NOT NULL
    FOR UPDATE OF b SKIP LOCKED
  LOOP
    INSERT INTO public.notifications_outbox (
      recipients,
      title,
      body,
      data,
      bounty_id
    ) VALUES (
      jsonb_build_array(rec.poster_id),
      'The time you set has passed',
      'The time you set for "' || COALESCE(NULLIF(btrim(rec.bounty_title), ''), 'your job')
        || '" has passed. Change the time or take it down.',
      jsonb_build_object(
        'type',      'bounty_expiry',
        'bounty_id', rec.bounty_id
      ),
      rec.bounty_id::text
    )
    RETURNING id INTO new_outbox_id;

    -- Stamp the bounty so we never notify twice.
    UPDATE public.bounties
    SET expiry_notified_at = now()
    WHERE id = rec.bounty_id;

    outbox_id := new_outbox_id;
    bounty_id := rec.bounty_id;
    RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.enqueue_bounty_expiry_notifications() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_bounty_expiry_notifications() FROM anon, authenticated;
-- The (unscheduled) expire-bounties edge function calls it as service_role.
GRANT EXECUTE ON FUNCTION public.enqueue_bounty_expiry_notifications() TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, description)
VALUES ('bounty-expiry-notice-hourly', '3 hours', NULL,
        'SQL job; heartbeat appended to cron command (#1237): tells posters when an open job''s time has passed')
ON CONFLICT (job_name) DO UPDATE
  SET max_silence = EXCLUDED.max_silence, probe_sql = EXCLUDED.probe_sql, description = EXCLUDED.description;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'bounty-expiry-notice-hourly';
END $$;
SELECT cron.schedule('bounty-expiry-notice-hourly', '17 * * * *',
  $$SELECT count(*) FROM public.enqueue_bounty_expiry_notifications(); SELECT public.record_job_heartbeat('bounty-expiry-notice-hourly');$$);

COMMIT;
