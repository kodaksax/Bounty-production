-- The poster's in-app notice for a new application, written with the application.
--
-- Until now a new application only queued a notifications_outbox row, and the
-- push worker (process-notification) wrote the in-app `notifications` row when
-- it processed that. So the notification center depended on push plumbing:
--   * On staging the vault has no SUPABASE_SERVICE_ROLE_KEY, so neither
--     fn_dispatch_notification_outbox nor the drain can call the worker. On
--     2026-12-15, 415 'application' outbox rows were pending and no
--     'application' notification had ever been written.
--   * Where the worker runs, the notice waits for it, and several applications
--     to one bounty in a burst can share one bundled row that names one person.
--
-- Now handle_bounty_request_notification writes one in-app row per application,
-- in the same transaction: both are saved or neither is. The outbox row is
-- still queued for push and email exactly as before, with `skipInApp` so the
-- worker does not write a second one (it already honours that flag for the
-- Stripe webhook).
--
-- The row names the person who applied. Only the poster can read it
-- (notifications_select_own). The push text does not change: it names nobody,
-- because it crosses Apple's, Google's and Expo's servers and a lock screen.
--
-- Only scenario A changes. The acceptance notice is the body from
-- 20261128200000_notify_offers_not_chosen.sql, live on staging 2026-12-15.

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_bounty_request_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  b_title   text;
  v_job     text;
  v_poster  text;
  v_hunter  text;
  v_in_app  boolean := false;
BEGIN
  SELECT title INTO b_title FROM public.bounties WHERE id = NEW.bounty_id;

  -- Scenario A: New Application (Insert). One in-app row per application; the
  -- push stays bundled per bounty over a 10-minute window.
  IF (TG_OP = 'INSERT') THEN
    -- A notice that can't be written must never stop someone applying. The
    -- worker then writes it, as it used to.
    BEGIN
      -- Same rule as process-notification: a stored in_app = false for the
      -- marketplace category turns the row off; no stored choice means on.
      IF NOT EXISTS (
        SELECT 1 FROM public.notification_channel_preferences p
        WHERE p.user_id = NEW.poster_id AND p.category = 'marketplace'
          AND p.channel = 'in_app' AND p.enabled = false
      ) THEN
        v_job := NULLIF(btrim(b_title), '');
        SELECT NULLIF(btrim(p.username), '') INTO v_hunter
          FROM public.profiles p WHERE p.id = NEW.hunter_id;
        -- Stand-ins for a name nobody chose (lib/utils/placeholder-name.ts).
        IF lower(v_hunter) IN ('unknown', 'user_unknown') OR lower(v_hunter) LIKE '@user\_%' THEN
          v_hunter := NULL;
        END IF;

        INSERT INTO public.notifications (user_id, type, category, title, body, data, read, count)
        VALUES (
          NEW.poster_id, 'application', 'marketplace', 'New application',
          COALESCE(v_hunter, 'Someone') || ' is interested in your bounty'
            || COALESCE(' “' || v_job || '”', '') || '.',
          jsonb_build_object(
            'type', 'application',
            'bountyId', NEW.bounty_id,
            'hunterId', NEW.hunter_id,
            'requestId', NEW.id
          ),
          false, 1
        );
        v_in_app := true;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_in_app := false;
      RAISE WARNING 'handle_bounty_request_notification: in-app notice for request % left to the worker: %',
        NEW.id, SQLERRM;
    END;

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
      ) || CASE WHEN v_in_app THEN jsonb_build_object('skipInApp', true) ELSE '{}'::jsonb END,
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
