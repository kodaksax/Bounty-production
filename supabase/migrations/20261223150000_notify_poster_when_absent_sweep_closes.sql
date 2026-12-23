-- =====================================================================
-- G-03 (#1196): tell the poster when the absent-poster sweep closes their job.
--
-- fn_sweep_absent_posters archives an open, unfunded bounty whose poster has
-- been away (status 'archived', stale_reason 'poster_absent') and notifies
-- every hunter whose offer it closes. The poster gets nothing. In production
-- 20 outside bounties were closed this way and 0 of their posters ever posted
-- again. One of them (Alexandria, Nov 18) was a recurring paid cleaning job.
--
-- This adds one notice to the poster, sent through the normal outbox, so
-- process-notification delivers it by push, in-app and email under the
-- poster's own channel switches and quiet hours. Many of these posters have no
-- push token, which is why the email matters.
--
-- Design:
--   * An AFTER UPDATE trigger on public.bounties, not an edit of
--     fn_sweep_absent_posters, so the sweep's locking and bookkeeping are
--     untouched.
--   * Fires only on the sweep's own write. The sweep archives with
--     stale_detected_at = now() in the same UPDATE that sets status, and the
--     sweep also FLAGS funded bounties (is_stale, stale_reason 'poster_absent',
--     status left open). Nothing clears stale_reason afterwards, so when a
--     flagged bounty is later archived by its poster, an admin or account
--     deletion, stale_reason is still 'poster_absent'. Checking stale_reason
--     alone would tell that poster "we closed it, you were away" about
--     something they or an admin did. stale_detected_at only moves when the
--     sweep writes it, so it separates the two.
--   * Type 'stale_bounty' ("your bounty has been inactive") is already in
--     notifications_type_check, TYPE_CATEGORY ('marketplace') and the app
--     taxonomy, and nothing sends it today, so no constraint change and no
--     edge-function deploy are needed. data.reason = 'poster_absent' says why.
--   * One notice per bounty (dedupe on the outbox), never for test bounties,
--     internal posters, deleted rows, or suspended/banned posters.
--   * Wrapped in an exception handler: a failed notice can never block the
--     sweep's archive.
--
-- Not applied anywhere. Apply to staging, then production, only with a go.
-- Rollback: supabase/rollbacks/{staging,production}/20261223150000_notify_poster_when_absent_sweep_closes.down.sql
-- No backfill: the 20 posters already closed are a founder decision (outreach).
-- =====================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_notify_poster_on_absent_close()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  c_title_max CONSTANT integer := 60;
  v_internal  boolean;
  v_account   text;
  v_offers    integer;
  v_title     text;
  v_body      text;
BEGIN
  IF NEW.status::text IS DISTINCT FROM 'archived'
     OR OLD.status::text IS NOT DISTINCT FROM 'archived'
     OR NEW.stale_reason IS DISTINCT FROM 'poster_absent'
     -- The sweep's write, not a later archive of a bounty it only flagged.
     OR NEW.stale_detected_at IS NULL
     OR NEW.stale_detected_at IS NOT DISTINCT FROM OLD.stale_detected_at
     OR NEW.poster_id IS NULL
     OR COALESCE(NEW.is_test, false)
     OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(p.is_internal, false), p.account_status
    INTO v_internal, v_account
  FROM public.profiles p WHERE p.id = NEW.poster_id;

  IF COALESCE(v_internal, false) OR v_account IN ('suspended', 'banned') THEN
    RETURN NEW;
  END IF;

  -- One notice per bounty, whatever re-archives it later.
  IF EXISTS (
    SELECT 1 FROM public.notifications_outbox o
    WHERE o.bounty_id = NEW.id::text
      AND o.data ->> 'type' = 'stale_bounty'
      AND o.data ->> 'reason' = 'poster_absent'
  ) THEN
    RETURN NEW;
  END IF;

  -- Offers that closed without the poster deciding (72h expiry or this sweep).
  SELECT count(*)::integer INTO v_offers
  FROM public.bounty_requests br
  WHERE br.bounty_id = NEW.id
    AND br.status = 'rejected'
    AND br.rejection_source IN ('system_expiry', 'system_poster_absent');

  v_title := COALESCE(NULLIF(btrim(NEW.title), ''), 'your job');
  IF length(v_title) > c_title_max THEN
    v_title := rtrim(left(v_title, c_title_max - 1)) || '…';
  END IF;

  v_body := CASE
    WHEN v_offers = 1 THEN
      '1 person offered to do it, but the offer closed before you answered, so we took the job down.'
    WHEN v_offers > 1 THEN
      v_offers || ' people offered to do it, but their offers closed before you answered, so we took the job down.'
    ELSE
      'It had no offers yet and you''ve been away, so we took the job down.'
  END
  || ' Still need it done? Open the job and tap Repost this bounty. Your details are kept.';

  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(NEW.poster_id),
    'We closed "' || v_title || '"',
    v_body,
    jsonb_build_object(
      'type', 'stale_bounty',
      'reason', 'poster_absent',
      'bountyId', NEW.id,
      'offersClosed', v_offers
    ),
    NEW.id::text
  );

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_poster_on_absent_close failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fn_notify_poster_on_absent_close() IS
  'G-03 (#1196). When a bounty becomes archived with stale_reason poster_absent (fn_sweep_absent_posters), queue one stale_bounty notice to its poster explaining why and pointing to Repost this bounty. Skips test bounties, internal and suspended/banned posters; one notice per bounty; never blocks the update.';

REVOKE ALL ON FUNCTION public.fn_notify_poster_on_absent_close() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_notify_poster_on_absent_close() FROM anon;
REVOKE ALL ON FUNCTION public.fn_notify_poster_on_absent_close() FROM authenticated;

DROP TRIGGER IF EXISTS trg_bounties_notify_poster_on_absent_close ON public.bounties;
CREATE TRIGGER trg_bounties_notify_poster_on_absent_close
  AFTER UPDATE OF status, stale_reason ON public.bounties
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_notify_poster_on_absent_close();

COMMIT;
