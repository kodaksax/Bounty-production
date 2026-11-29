-- =====================================================================
-- Tell helpers what happened to their offer (Whole-Job Test, prompt 7).
-- Ray and Cam asked how they'd find out when the poster chose someone else.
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
-- WHAT THIS DOES
--   Names below are "Lee": the first word of the poster's username, the same
--   rule the helper's job page uses (useBountyLifecycle -> firstName), so a
--   notice and the page agree. No username: "The poster" / "the poster".
--   [job] is the job's title, which is also each notice's title.
--
--   1. A hire (the job moves to in_progress with accepted_by set):
--      * the chosen offer is left alone, so the RPC moves it
--        pending -> accepted as it was written to, and the chosen helper
--        gets the acceptance notice, now in plain words:
--          "Lee chose you for '[job]'. Next: message Lee to agree a day and
--           time."
--      * every other pending offer is closed as before ('rejected',
--        'system_bounty_closed'), and its helper gets ONE unread in-app row
--        and ONE push, type offer_not_chosen:
--          "Lee chose someone else for '[job]'. Your offer is closed."
--        The in-app row is written here, in the hire's transaction; the
--        outbox row carries skipInApp, so process-notification sends only
--        the push (and, with the matching process-notification change, no
--        email). A withdrawn offer is a deleted row, so it is never a
--        recipient. Once per helper per job.
--      Money held, not merely tapped: all of this runs inside
--      fn_accept_bounty_request after fn_reserve_escrow_for_acceptance has
--      succeeded. If anything in the hire fails, the transaction rolls back
--      and so does every notice (the outbox dispatch is a pg_net request,
--      queued in the same transaction). A failure to notify never undoes the
--      hire: it is caught per helper and logged as a WARNING.
--
--   2. A cancel (status 'cancelled'; every path to it is the poster's own
--      cancel, or an admin approving the poster's request): SBA-09 still
--      holds the notice for the 17:00 digest, so there is no immediate push,
--      but the in-app row is now UNREAD and says:
--          "Lee cancelled '[job]'. Your offer is closed. Nothing was charged
--           to you."
--      The notice asks for that with data.inAppUnread; fn_hold_hunter_closure_notice
--      honours it and otherwise still stores the row read.
--
--   NOT CHANGED: the other closures. archived / deleted jobs keep
--   "Application no longer available"; offer expiry (fn_expire_bounty_requests)
--   and the absent-poster sweep (fn_sweep_absent_posters) are other
--   producers and are not touched.
--
--   3. notifications_type_check is rebuilt from the repo's list
--      (20261027120000_bounty_proof_pages.sql), plus moderation_alert
--      (20261106200100, live on staging and production since 2026-11-07 but
--      only on an unmerged branch), plus offer_not_chosen. Not from the live
--      list. Compare the target's live list first
--      (scripts/ops/notify-not-chosen-prod-check.sql, part 4): a type live
--      there but missing here is dropped, and the ADD fails if rows of it
--      exist. Staging 2026-11-28: no difference beyond offer_not_chosen.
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
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(f, ', ') INTO v_missing
  FROM (VALUES ('public.fn_reject_pending_requests_on_bounty_close()'),
               ('public.handle_bounty_request_notification()'),
               ('public.fn_hold_hunter_closure_notice()')) AS x(f)
  WHERE to_regprocedure(f) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'notify offers not chosen: missing function(s): %', v_missing;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.bounties'::regclass AND tgname = 'trg_bounties_reject_pending_requests_on_close'
  ) THEN
    RAISE EXCEPTION 'notify offers not chosen: trg_bounties_reject_pending_requests_on_close is missing';
  END IF;
END $$;

-- ─── 1. The type list: the repo's, plus moderation_alert and offer_not_chosen
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[
  'application', 'acceptance', 'completion', 'payment', 'message', 'follow',
  'cancellation_request', 'cancellation_accepted', 'cancellation_rejected',
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created',
  'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed',
  'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated',
  'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled',
  'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed',
  'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled',
  'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge',
  'application_pending_reminder', 'application_expired', 'rating_reminder',
  'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter',
  'bounty_location_nudge', 'application_closure_digest',
  'proof_consent_request',
  -- 20261106200100_notifications_moderation_alert_type.sql (live on staging
  -- and production since 2026-11-07, not on main): moderation-sweep sends it.
  'moderation_alert',
  'offer_not_chosen'
]::text[]));

-- ─── 2. The poster's name, as the helper's job page shows it ────────────────
CREATE OR REPLACE FUNCTION public.fn_job_poster_first_name(p_bounty_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '')
  FROM public.bounties b
  JOIN public.profiles p ON p.id = COALESCE(b.poster_id, b.user_id)
  WHERE b.id = p_bounty_id
$function$;

COMMENT ON FUNCTION public.fn_job_poster_first_name(uuid) IS
  'First word of the job poster''s username, or NULL: the name the helper''s job page shows (useBountyLifecycle -> firstName). For notice copy only.';

REVOKE ALL ON FUNCTION public.fn_job_poster_first_name(uuid) FROM PUBLIC, anon, authenticated;

-- ─── 3. One not-chosen helper's notice ──────────────────────────────────────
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

-- ─── 4. Closing the other offers: hire and cancel copy ──────────────────────
CREATE OR REPLACE FUNCTION public.fn_reject_pending_requests_on_bounty_close()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_poster text;
  v_job    text;
  r        record;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status::text <> 'open' THEN
    v_poster := public.fn_job_poster_first_name(NEW.id);
    v_job    := NULLIF(btrim(NEW.title), '');

    IF NEW.status::text = 'in_progress' AND NEW.accepted_by IS NOT NULL THEN
      -- A hire. The chosen offer is the RPC's to accept; close the others and
      -- tell each of their helpers.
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

    ELSIF NEW.status::text = 'cancelled' THEN
      -- The poster cancelled. Still held for the 17:00 digest (no push), but
      -- the in-app row is unread and plain.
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
        COALESCE(v_job, 'Your offer'),
        COALESCE(v_poster, 'The poster') || ' cancelled'
          || CASE WHEN v_job IS NULL THEN ' the job' ELSE ' ''' || v_job || '''' END
          || '. Your offer is closed. Nothing was charged to you.',
        jsonb_build_object('type', 'application_bounty_closed', 'bountyId', NEW.id, 'applicationId', c.id,
                           'reason', 'poster_cancelled', 'inAppUnread', true),
        NEW.id::text
      FROM closed c;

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

-- ─── 5. SBA-09's hold: an unread row when the notice asks for one ───────────
-- The body live on staging on 2026-11-28, with one change: read is
-- NOT data.inAppUnread (default: read, as before).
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
        NOT COALESCE((NEW.data ->> 'inAppUnread')::boolean, false), 1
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

-- ─── 6. The chosen helper's notice, in plain words ──────────────────────────
-- The body live on staging on 2026-11-28, with the acceptance copy changed.
-- The new-offer notice to the poster (scenario A) is unchanged.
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
