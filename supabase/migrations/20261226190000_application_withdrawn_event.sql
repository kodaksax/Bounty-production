-- Migration: record a withdrawn offer in the job's history
-- Date: 2026-12-26
-- Rollback: supabase/rollbacks/production/20261226190000_application_withdrawn_event.down.sql
--
-- WHY (#1171)
--   Withdrawing an offer deletes its bounty_requests row
--   (lib/services/application-withdrawal.ts), and nothing on the database side
--   recorded it: bounty_events kept 'application.submitted' with no ending, so
--   support couldn't tell why an offer disappeared.
--
-- WHAT
--   An AFTER DELETE trigger that writes one 'application.withdrawn' row when a
--   helper deletes their own pending offer. Other deletes (a job or an account
--   being removed) are not withdrawals and are not recorded. Withdrawing works
--   exactly as before, and a failure here never blocks it.
--
--   Admins only: bounty_events is admin-read, and get_job_story drops
--   event types it doesn't map. The offer's message is not copied. Showing
--   "Withdrawn" to the helper and telling the poster are still to do.

BEGIN;

CREATE OR REPLACE FUNCTION public.trg_bounty_events_from_withdrawn_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF auth.uid() IS NOT DISTINCT FROM OLD.hunter_id AND OLD.status::text = 'pending' THEN
    PERFORM public.record_bounty_event(
      'application.withdrawn:' || OLD.id,
      'application.withdrawn',
      'app',
      OLD.bounty_id,
      OLD.hunter_id,
      now(),
      NULL,
      NULL,
      jsonb_build_object(
        'request_id', OLD.id,
        'hunter_id', OLD.hunter_id,
        'poster_id', OLD.poster_id,
        'offered_at', OLD.created_at
      )
    );
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'bounty_events: withdrawn request trigger suppressed error: %', SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_bounty_events_from_withdrawn_request() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS bounty_events_from_withdrawn_request ON public.bounty_requests;
CREATE TRIGGER bounty_events_from_withdrawn_request
  AFTER DELETE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_bounty_events_from_withdrawn_request();

COMMIT;
