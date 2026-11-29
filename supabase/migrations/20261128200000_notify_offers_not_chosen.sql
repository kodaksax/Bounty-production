-- =====================================================================
-- Tell the people not chosen, when the poster chooses someone (Whole-Job
-- Test, prompt 7). Ray and Cam asked how they'd find out.
--
-- WHAT HAPPENED ON A HIRE (staging, read 2026-11-28)
--   fn_accept_bounty_request sets the job to in_progress BEFORE it marks the
--   chosen offer accepted. That UPDATE fires
--   trg_bounties_reject_pending_requests_on_close, so
--   fn_reject_pending_requests_on_bounty_close sees EVERY offer still pending,
--   the chosen one included, and for each:
--     * sets status 'rejected', rejection_source 'system_bounty_closed';
--     * queues application_bounty_closed ("Application no longer available
--       ... this wasn't a rejection"), which aa_hold_hunter_closure_notices
--       (SBA-09) turns into an already-read in-app row and a line in the
--       17:00 closure digest. No push, nothing unread.
--   The RPC then flips the chosen offer rejected -> accepted. Because OLD was
--   no longer 'pending', handle_bounty_request_notification's acceptance
--   notice never fired either. On the 7 latest staging hires, every chosen
--   helper's offer carries rejection_source 'system_bounty_closed', a closure
--   item (so the digest tells them it closed) and the "no longer available"
--   row.
--
-- WHAT THIS DOES (the hire path only)
--   A hire is the job moving to in_progress with accepted_by set. Then:
--     * the chosen helper's offer is left alone, so the RPC moves it
--       pending -> accepted as it was written to;
--     * every other pending offer is closed as before ('rejected',
--       'system_bounty_closed'), and its helper gets ONE unread in-app row
--       and ONE push, type offer_not_chosen:
--         title: the job's title
--         body:  "Lee chose someone else for 'Rake leaves in my front yard'.
--                 Your offer is closed."
--       The name is the first word of the poster's username, the same rule
--       the helper's job page uses (useBountyLifecycle -> firstName), so the
--       notice and the page agree. No username: "The poster".
--   The in-app row is written here, in the hire's transaction, so it exists
--   exactly when the hire committed. The outbox row carries skipInApp, so
--   process-notification sends only the push (and, with the matching
--   process-notification change, no email). A withdrawn offer is a deleted
--   row, so it is never a recipient.
--
--   Money held, not merely tapped: this runs inside fn_accept_bounty_request
--   after fn_reserve_escrow_for_acceptance has succeeded. If anything in the
--   hire fails, the transaction rolls back and so does every notice (the
--   outbox dispatch is a pg_net request, queued in the same transaction).
--
--   Once per helper per job: a helper who already has an offer_not_chosen
--   row or outbox row for this job gets nothing more. A retried accept
--   fails with request_not_pending before reaching here.
--
--   A failure to notify never undoes the hire or the closing of the offers:
--   it is caught per helper and logged as a WARNING.
--
-- NOT CHANGED: every other status change (cancelled, expired, archived ...)
-- takes the existing path, byte for byte: application_bounty_closed, held by
-- SBA-09 into the daily digest.
--
-- Deploy order: process-notification first (it knows offer_not_chosen is
-- push/in-app only), then this migration. If this lands first, the deployed
-- worker also emails the notice to helpers with marketplace email on.
--
-- Rollback: supabase/rollbacks/production/20261128200000_notify_offers_not_chosen.down.sql
-- =====================================================================

BEGIN;

-- ─── 0. Preconditions ───────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regprocedure('public.fn_reject_pending_requests_on_bounty_close()') IS NULL THEN
    RAISE EXCEPTION 'notify offers not chosen: fn_reject_pending_requests_on_bounty_close() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.bounties'::regclass AND tgname = 'trg_bounties_reject_pending_requests_on_close'
  ) THEN
    RAISE EXCEPTION 'notify offers not chosen: trg_bounties_reject_pending_requests_on_close is missing';
  END IF;
END $$;

-- ─── 1. Allow the new type, appended to the LIVE list ───────────────────────
DO $$
DECLARE
  v_def  text;
  v_vals text[];
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO v_def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.notifications'::regclass AND c.conname = 'notifications_type_check' AND c.contype = 'c';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'notify offers not chosen: notifications has no CHECK constraint notifications_type_check';
  END IF;
  SELECT array_agg(m[1] ORDER BY ord) INTO v_vals
  FROM regexp_matches(v_def, '''([^'']+)''::text', 'g') WITH ORDINALITY AS x(m, ord);
  IF v_vals IS NULL OR cardinality(v_vals) = 0 THEN
    RAISE EXCEPTION 'notify offers not chosen: could not read notifications_type_check (%)', v_def;
  END IF;
  IF NOT ('offer_not_chosen' = ANY (v_vals)) THEN
    v_vals := v_vals || 'offer_not_chosen'::text;
    ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
    EXECUTE format('ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[%s]))',
                   (SELECT string_agg(quote_literal(v) || '::text', ', ' ORDER BY o)
                    FROM unnest(v_vals) WITH ORDINALITY AS u(v, o)));
  END IF;
END $$;

-- ─── 2. One helper's notice ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_notify_offer_not_chosen(
  p_bounty_id  uuid,
  p_hunter_id  uuid,
  p_request_id uuid,
  p_poster     text,
  p_job_title  text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_title text := COALESCE(NULLIF(btrim(p_job_title), ''), 'Your offer');
  v_body  text;
  -- applicationId, never requestId: the notification sheet shows the
  -- poster's Accept / Decline buttons for any marketplace row with a
  -- requestId (see fn_hold_hunter_closure_notice).
  v_data  jsonb := jsonb_build_object(
    'type', 'offer_not_chosen',
    'bountyId', p_bounty_id,
    'applicationId', p_request_id,
    'reason', 'poster_chose_other'
  );
BEGIN
  v_body := COALESCE(NULLIF(btrim(p_poster), ''), 'The poster') || ' chose someone else'
         || CASE WHEN NULLIF(btrim(p_job_title), '') IS NULL THEN ''
                 ELSE ' for ''' || btrim(p_job_title) || '''' END
         || '. Your offer is closed.';

  -- Once per helper per job.
  IF EXISTS (
       SELECT 1 FROM public.notifications n
       WHERE n.user_id = p_hunter_id AND n.type = 'offer_not_chosen' AND n.data ->> 'bountyId' = p_bounty_id::text)
     OR EXISTS (
       SELECT 1 FROM public.notifications_outbox o
       WHERE o.bounty_id = p_bounty_id::text AND o.data ->> 'type' = 'offer_not_chosen'
         AND o.recipients ? p_hunter_id::text) THEN
    RETURN;
  END IF;

  -- Same rule as process-notification: a stored in_app = false for the
  -- marketplace category turns the in-app row off; no row means on.
  IF NOT EXISTS (
    SELECT 1 FROM public.notification_channel_preferences p
    WHERE p.user_id = p_hunter_id AND p.category = 'marketplace' AND p.channel = 'in_app' AND p.enabled = false
  ) THEN
    INSERT INTO public.notifications (user_id, type, category, title, body, data, read, count)
    VALUES (p_hunter_id, 'offer_not_chosen', 'marketplace', v_title, v_body, v_data, false, 1);
  END IF;

  -- The push. process-notification applies push preferences and quiet hours.
  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (jsonb_build_array(p_hunter_id), v_title, v_body, v_data || jsonb_build_object('skipInApp', true), p_bounty_id::text);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_offer_not_chosen: no notice for hunter % on bounty %: %', p_hunter_id, p_bounty_id, SQLERRM;
END;
$function$;

COMMENT ON FUNCTION public.fn_notify_offer_not_chosen(uuid, uuid, uuid, text, text) IS
  'Whole-Job Test prompt 7. One unread in-app row and one push (outbox, skipInApp) telling a helper the poster chose someone else. Once per helper per job; never raises. Called only by fn_reject_pending_requests_on_bounty_close.';

REVOKE ALL ON FUNCTION public.fn_notify_offer_not_chosen(uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;

-- ─── 3. The trigger function: hire path added, close path unchanged ─────────
CREATE OR REPLACE FUNCTION public.fn_reject_pending_requests_on_bounty_close()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_poster text;
  r        record;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status::text <> 'open' THEN
    IF NEW.status::text = 'in_progress' AND NEW.accepted_by IS NOT NULL THEN
      -- A hire. The chosen offer is the RPC's to accept; close the others and
      -- tell each of their helpers.
      SELECT split_part(btrim(p.username), ' ', 1) INTO v_poster
      FROM public.profiles p WHERE p.id = COALESCE(NEW.poster_id, NEW.user_id);

      FOR r IN
        UPDATE public.bounty_requests br
        SET status = 'rejected',
            rejection_source = 'system_bounty_closed',
            rejected_at = now()
        WHERE br.bounty_id = NEW.id
          AND br.status = 'pending'
          AND br.hunter_id IS NOT NULL
          AND br.hunter_id <> NEW.accepted_by
          AND br.id IS DISTINCT FROM NEW.accepted_request_id
        RETURNING br.id, br.hunter_id
      LOOP
        PERFORM public.fn_notify_offer_not_chosen(NEW.id, r.hunter_id, r.id, v_poster, NEW.title);
      END LOOP;
    ELSE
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
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_reject_pending_requests_on_bounty_close failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$function$;

COMMIT;
