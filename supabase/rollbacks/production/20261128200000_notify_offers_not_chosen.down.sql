-- Rollback for 20261128200000_notify_offers_not_chosen.sql
--
-- Restores the three functions to the bodies live on staging on 2026-11-28:
--   fn_reject_pending_requests_on_bounty_close  (a hire closes every pending
--     offer, the chosen one included, as application_bounty_closed)
--   fn_hold_hunter_closure_notice               (held rows always stored read)
--   handle_bounty_request_notification          ("Bounty Accepted!")
-- and drops the two helper functions.
--
-- Compare production's live bodies before using this there: they are not
-- known to match staging's.
--
-- notifications_type_check is left as the migration set it: offer_not_chosen
-- rows already written would fail the old list. To restore a type the
-- migration dropped (staging: moderation_alert), add it back explicitly.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_reject_pending_requests_on_bounty_close()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status::text <> 'open' THEN
    WITH closed AS (
      UPDATE public.bounty_requests br
      SET status = 'rejected',
          rejection_source = 'system_bounty_closed',
          rejected_at = now()
      WHERE br.bounty_id = NEW.id
        AND br.status = 'pending'
        AND br.hunter_id IS NOT NULL
      RETURNING br.id, br.hunter_id
    )
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    SELECT
      jsonb_build_array(c.hunter_id),
      'Application no longer available',
      'This bounty is no longer available, so your application was closed automatically -- this wasn''t a rejection.',
      jsonb_build_object('type', 'application_bounty_closed', 'bountyId', NEW.id, 'applicationId', c.id),
      NEW.id::text
    FROM closed c;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_reject_pending_requests_on_bounty_close failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_hold_hunter_closure_notice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_type    text := NEW.data ->> 'type';
  v_hunter  uuid;
  v_bounty  uuid;
  v_request uuid;
  v_title   text;
  v_item    uuid;
  v_notif   uuid;
BEGIN
  IF v_type IS NULL OR v_type NOT IN ('application_expired', 'application_bounty_closed') THEN
    RETURN NEW;
  END IF;
  -- Every producer addresses exactly one hunter. Anything else is not one of
  -- theirs and goes out as before.
  IF jsonb_typeof(NEW.recipients) IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.recipients) <> 1 THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_hunter  := (NEW.recipients ->> 0)::uuid;
    v_bounty  := NULLIF(NEW.data ->> 'bountyId', '')::uuid;
    v_request := COALESCE(NULLIF(NEW.data ->> 'applicationId', ''), NULLIF(NEW.data ->> 'requestId', ''))::uuid;
    SELECT b.title INTO v_title FROM public.bounties b WHERE b.id = v_bounty;

    INSERT INTO public.hunter_closure_items
      (hunter_id, notification_type, reason, request_id, bounty_id, bounty_title, title, body, data)
    VALUES
      (v_hunter, v_type, NEW.data ->> 'reason', v_request, v_bounty, v_title,
       COALESCE(NEW.title, ''), COALESCE(NEW.body, ''), NEW.data)
    ON CONFLICT (hunter_id, request_id) WHERE request_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_item;

    -- Already recorded: this is a repeat notice for the same application.
    IF v_item IS NULL THEN
      RETURN NULL;
    END IF;

    -- Same rule as process-notification: a stored in_app = false for the
    -- marketplace category turns the in-app row off; no row means on.
    IF NOT EXISTS (
      SELECT 1 FROM public.notification_channel_preferences p
      WHERE p.user_id = v_hunter AND p.category = 'marketplace' AND p.channel = 'in_app' AND p.enabled = false
    ) THEN
      INSERT INTO public.notifications (user_id, type, category, title, body, data, read, count)
      VALUES (
        v_hunter, v_type, 'marketplace', COALESCE(NEW.title, ''), COALESCE(NEW.body, ''),
        (NEW.data - 'requestId') || jsonb_build_object('heldForDigest', true, 'closureItemId', v_item),
        true, 1
      )
      RETURNING id INTO v_notif;
      UPDATE public.hunter_closure_items SET notification_id = v_notif WHERE id = v_item;
    END IF;

    RETURN NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fn_hold_hunter_closure_notice: sending % to % immediately after error: %',
      v_type, NEW.recipients, SQLERRM;
    RETURN NEW;
  END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_bounty_request_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  b_title text;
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

  -- Scenario B: Acceptance (Update status from pending to accepted) — not
  -- bundled, a hunter only gets one acceptance notification per bounty.
  IF (TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status = 'accepted') THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.hunter_id),
      'Bounty Accepted!',
      'Your application for "' || COALESCE(b_title, 'Bounty') || '" was accepted',
      jsonb_build_object('bounty_id', NEW.bounty_id, 'request_id', NEW.id, 'type', 'acceptance'),
      NEW.bounty_id::text
    );
  END IF;

  RETURN NEW;
END;
$function$;

DROP FUNCTION IF EXISTS public.fn_notify_offer_not_chosen(uuid, uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.fn_job_poster_first_name(uuid);

COMMIT;
