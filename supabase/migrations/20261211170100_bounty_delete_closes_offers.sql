-- =====================================================================
-- When a poster deletes a job, close its pending offers as 'poster_deleted'
-- and tell each helper the listing was removed (OPS-08, decision 9).
--
-- BEFORE (read 2026-12-11)
--   A hard delete erased the offers. A status = 'deleted' update reached the
--   catch-all branch of fn_reject_pending_requests_on_bounty_close:
--   rejection_source 'system_bounty_closed' and "This bounty is no longer
--   available ... this wasn't a rejection", stored as already read.
--   That function differs between staging and prod (md5 3e6e6d57... vs
--   fb1adc53...), so this migration does not redefine it.
--
-- WHAT THIS DOES
--   A separate AFTER UPDATE OF status trigger. It runs only when the poster
--   moves their own job to 'deleted' (auth.uid() is the poster). It is named
--   to sort before trg_bounties_reject_pending_requests_on_close, so it closes
--   the pending offers first and that trigger finds none left. For each offer:
--     status 'rejected', rejection_source 'poster_deleted', rejected_at now();
--     one notifications_outbox row, type application_bounty_closed,
--     reason poster_deleted, inAppUnread true:
--       "Lee removed '[job]'. Your offer is closed. Nothing was charged to you."
--   aa_hold_hunter_closure_notices (on staging and prod) turns that into an
--   UNREAD in-app row and a line in the 17:00 closure digest, the same as a
--   poster cancel. One notice per offer: hunter_closure_items is unique on
--   (hunter_id, request_id).
--   Admin or server deletes are left to the existing trigger.
--   Errors are logged as a WARNING and the delete still goes through. Any
--   offer still pending is then closed by the existing trigger.
--
-- DOWN
--   DROP TRIGGER IF EXISTS trg_bounties_a_close_offers_on_poster_delete ON public.bounties;
--   DROP FUNCTION IF EXISTS public.fn_close_offers_on_poster_delete();
-- =====================================================================

CREATE OR REPLACE FUNCTION public.fn_close_offers_on_poster_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_poster text;
  v_job    text;
BEGIN
  IF NEW.status::text <> 'deleted'
     OR OLD.status::text = 'deleted'
     OR v_caller IS NULL
     OR v_caller IS DISTINCT FROM COALESCE(NEW.poster_id, NEW.user_id)
  THEN
    RETURN NEW;
  END IF;

  v_poster := public.fn_job_poster_first_name(NEW.id);
  v_job    := NULLIF(btrim(NEW.title), '');

  WITH closed AS (
    UPDATE public.bounty_requests br
    SET status = 'rejected',
        rejection_source = 'poster_deleted',
        rejected_at = now()
    WHERE br.bounty_id = NEW.id
      AND br.status = 'pending'
      AND br.hunter_id IS NOT NULL
    RETURNING br.id, br.hunter_id
  )
  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  SELECT
    jsonb_build_array(c.hunter_id),
    COALESCE(v_job, 'Your offer'),
    COALESCE(v_poster, 'The poster') || ' removed'
      || CASE WHEN v_job IS NULL THEN ' the job' ELSE ' ''' || v_job || '''' END
      || '. Your offer is closed. Nothing was charged to you.',
    jsonb_build_object('type', 'application_bounty_closed', 'bountyId', NEW.id, 'applicationId', c.id,
                       'reason', 'poster_deleted', 'inAppUnread', true),
    NEW.id::text
  FROM closed c;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_close_offers_on_poster_delete failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fn_close_offers_on_poster_delete() IS
  'AFTER UPDATE OF status: poster deleted the job -> pending offers rejected as poster_deleted, one "removed" notice per helper.';

DROP TRIGGER IF EXISTS trg_bounties_a_close_offers_on_poster_delete ON public.bounties;
CREATE TRIGGER trg_bounties_a_close_offers_on_poster_delete
  AFTER UPDATE OF status ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_close_offers_on_poster_delete();

REVOKE ALL ON FUNCTION public.fn_close_offers_on_poster_delete() FROM PUBLIC, anon, authenticated;
