-- Rollback for supabase/migrations/20261223190000_bounty_expiry_notice_open_jobs.sql (#1237).
-- Unschedules the hourly job, removes its health expectation, and restores the
-- 20260712 function body verbatim (md5 b957600e50b0e5824af7d6a9d68987c3, the
-- body production had on 2026-12-23). Grants as production had them then:
-- service_role only.

BEGIN;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'bounty-expiry-notice-hourly';
END $$;

DELETE FROM public.job_health_expectations WHERE job_name = 'bounty-expiry-notice-hourly';

CREATE OR REPLACE FUNCTION public.enqueue_bounty_expiry_notifications()
RETURNS TABLE (outbox_id UUID, bounty_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  rec RECORD;
  new_outbox_id UUID;
BEGIN
  FOR rec IN
    SELECT
      b.id            AS bounty_id,
      b.user_id       AS poster_id,
      b.title         AS bounty_title
    FROM public.bounties b
    WHERE b.end_date IS NOT NULL
      AND b.end_date < now()
      AND b.status IN ('open', 'in_progress')
      AND b.expiry_notified_at IS NULL
    FOR UPDATE SKIP LOCKED
  LOOP
    -- Enqueue the outbox notification.
    INSERT INTO public.notifications_outbox (
      recipients,
      title,
      body,
      data,
      bounty_id
    ) VALUES (
      jsonb_build_array(rec.poster_id),
      'Bounty Expired',
      'Your bounty "' || rec.bounty_title || '" has reached its end time and is no longer active.',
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
$$;

REVOKE ALL ON FUNCTION public.enqueue_bounty_expiry_notifications() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_bounty_expiry_notifications() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_bounty_expiry_notifications() TO service_role;

COMMIT;
