-- Rollback for 20261128200000_notify_offers_not_chosen.sql
--
-- Restores fn_reject_pending_requests_on_bounty_close to the body live on
-- staging on 2026-11-28 (a hire closes every pending offer, the chosen one
-- included, as application_bounty_closed), and drops the notice function.
-- The widened notifications_type_check is kept: offer_not_chosen rows already
-- written would otherwise fail it.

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

DROP FUNCTION IF EXISTS public.fn_notify_offer_not_chosen(uuid, uuid, uuid, text, text);

COMMIT;
