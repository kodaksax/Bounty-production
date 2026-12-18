-- Rollback for 20261215130000_application_in_app_notice.sql
--
-- Restores handle_bounty_request_notification to the body from
-- 20261128200000_notify_offers_not_chosen.sql, live on staging on 2026-12-15.
-- The push worker writes the in-app row again.
--
-- Compare production's live body before using this there.
--
-- Notices already written stay. Outbox rows already queued keep `skipInApp`,
-- which is right: their notice exists.

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_bounty_request_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  b_title  text;
  v_job    text;
  v_poster text;
BEGIN
  SELECT title INTO b_title FROM public.bounties WHERE id = NEW.bounty_id;

  -- Scenario A: New Application (Insert) — bundled per-bounty over a 10-minute
  -- window ("3 people applied to your bounty"). Bundled rows can't carry a
  -- single request_id for Accept/Decline (client hides those actions once
  -- count > 1 and shows "View Bounty" instead), so request_id here reflects
  -- only the most recent applicant in the bundle window — harmless since it's
  -- unused once bundled.
  IF (TG_OP = 'INSERT') THEN
    PERFORM public.enqueue_bundled_notification(
      jsonb_build_array(NEW.poster_id),
      'application:' || NEW.bounty_id::text,
      600,
      'New Bounty Application',
      'Someone applied to your bounty: ' || COALESCE(b_title, 'Bounty'),
      jsonb_build_object(
        'bounty_id', NEW.bounty_id,
        'hunter_id', NEW.hunter_id,
        'request_id', NEW.id,
        'type', 'application'
      ),
      NEW.bounty_id::text
    );
  END IF;

  -- Scenario B: the poster chose this helper (pending -> accepted). Not
  -- bundled: a helper gets one per job.
  IF (TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status = 'accepted') THEN
    v_job    := NULLIF(btrim(b_title), '');
    v_poster := public.fn_job_poster_first_name(NEW.bounty_id);
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.hunter_id),
      COALESCE(v_job, 'You got the job'),
      COALESCE(v_poster, 'The poster') || ' chose you'
        || CASE WHEN v_job IS NULL THEN '' ELSE ' for ''' || v_job || '''' END
        || '. Next: message ' || COALESCE(v_poster, 'the poster') || ' to agree a day and time.',
      jsonb_build_object('bounty_id', NEW.bounty_id, 'request_id', NEW.id, 'type', 'acceptance'),
      NEW.bounty_id::text
    );
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
