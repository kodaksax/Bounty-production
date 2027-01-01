-- A reminder to hire in the app when a job chat goes quiet.
--
-- Why: in the 30 days to 2026-12-31 most job chats where both people wrote
-- ended with the job taken down and nobody hired in the app. Nothing tells
-- either side, after they have talked, that the next step is the Hire button.
--
-- What it does, hourly:
--   * a job chat on an OPEN job, between the poster and one other person,
--     where both have written at least one message;
--   * the last message is more than 24 hours old (the chat went quiet) and no
--     more than 7 days old (so the first run sends no backlog);
--   * that person's offer on the job, if any, was not turned down;
--   * both accounts active, not internal, not deleted; the job is not a test;
--   * once per chat, ever (ledger primary key), and at most one per poster in
--     any 24 hours;
--   * two notices, one to each side. Hiring in the app means accepting the
--     helper's offer, so the words depend on whether they have made one:
--       poster, offer waiting: "Ready to hire <helper>?" / "You and <helper>
--         talked about "<title>". Hire in the app to lock it in. You pay when
--         you hire, and the money is held until you approve the work."
--       poster, no offer yet: "Ready to hire <helper>?" / "You and <helper>
--         talked about "<title>". Ask them to send an offer in the app, then
--         hire them there. You pay when you hire, and the money is held until
--         you approve the work."
--       helper, offer waiting: "Still talking about "<title>"?" / "If you
--         and <poster> agreed on the job, ask them to hire you in the app
--         before you start. That way your pay is held for you in the app."
--       helper, no offer yet: "Still talking about "<title>"?" / "If you and
--         <poster> agreed on the job, send your offer in the app so they can
--         hire you there. That way your pay is held for you before you start."
-- Nothing about the job, the chat or any offer changes.
--
-- Routing: data.type = 'hire_in_app_reminder' with bountyId, conversationId,
-- role and hasOffer. Builds already installed file an unknown type under
-- marketplace and open the job from bountyId. The app change in this PR opens
-- the poster's offers page, and for the helper the chat (offer waiting) or the
-- job page where the offer button is (no offer yet). It ships over the air.
--
-- Volume at 2026-12-31: 1 chat qualifies.
--
-- Order: apply this before merging the PR (the RLS check expects the ledger).
-- No Edge Function depends on it.
--
-- Rollback: supabase/rollbacks/production/20261231210000_hire_in_app_reminder.down.sql
-- Checked by scripts/verify-hire-in-app-reminder-pglite.mjs.

BEGIN;

-- 1. The type is allowed on in-app notification rows. The full list, as every
-- rebuild does (notifications-type-check-migrations.test.ts): the list in
-- 20261227130000_payout_setup_complete_bell.sql plus 'hire_in_app_reminder'.
-- Fail closed: if this database allows a type the list lacks, stop and say so.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(m[1], ', ') INTO v_missing
    FROM pg_constraint c,
         regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') AS m
   WHERE c.conrelid = 'public.notifications'::regclass AND c.conname = 'notifications_type_check'
     AND NOT (m[1] = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite', 'payout_setup_complete', 'hire_in_app_reminder']));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'hire in app reminder: notifications_type_check here allows types this rebuild would drop: %', v_missing;
  END IF;
END $$;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite', 'payout_setup_complete', 'hire_in_app_reminder']));

-- 2. One row per chat that was reminded. The primary key makes a second
-- reminder for the same chat impossible, even if two runs overlap.
CREATE TABLE IF NOT EXISTS public.hire_in_app_reminder_ledger (
  conversation_id uuid PRIMARY KEY,
  bounty_id       uuid NOT NULL,
  poster_id       uuid NOT NULL,
  helper_id       uuid NOT NULL,
  sent_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hire_in_app_reminder_ledger_poster_sent_idx
  ON public.hire_in_app_reminder_ledger (poster_id, sent_at DESC);

COMMENT ON TABLE public.hire_in_app_reminder_ledger IS
  'Each job chat that got the "hire in the app" reminder (fn_remind_hire_in_app). Server only.';

-- Server only: RLS on with no policies, and no client grants (Supabase
-- auto-grants new tables; REVOKE FROM PUBLIC does not cover that).
ALTER TABLE public.hire_in_app_reminder_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hire_in_app_reminder_ledger FROM PUBLIC;
REVOKE ALL ON public.hire_in_app_reminder_ledger FROM anon;
REVOKE ALL ON public.hire_in_app_reminder_ledger FROM authenticated;
GRANT ALL ON public.hire_in_app_reminder_ledger TO service_role;

-- 3. The hourly run.
CREATE OR REPLACE FUNCTION public.fn_remind_hire_in_app()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  rec           RECORD;
  v_sent        integer := 0;
  v_title       text;
  v_poster_name text;
  v_helper_name text;
  v_has_offer   boolean;
BEGIN
  -- One run at a time, so two runs can't both spend a poster's daily limit.
  PERFORM pg_advisory_xact_lock(hashtext('fn_remind_hire_in_app'));

  FOR rec IN
    SELECT
      cv.id                             AS conversation_id,
      b.id                              AS bounty_id,
      COALESCE(b.poster_id, b.user_id)  AS poster_id,
      other.user_id                     AS helper_id,
      b.title                           AS bounty_title,
      lm.last_at
    FROM public.conversations cv
    JOIN public.bounties b ON b.id = cv.bounty_id
    JOIN public.conversation_participants other
      ON other.conversation_id = cv.id
     AND other.user_id <> COALESCE(b.poster_id, b.user_id)
     AND other.deleted_at IS NULL
     AND other.left_at IS NULL
    CROSS JOIN LATERAL (
      SELECT max(m.created_at)                                     AS last_at,
             bool_or(m.sender_id = COALESCE(b.poster_id, b.user_id)) AS poster_wrote,
             bool_or(m.sender_id = other.user_id)                   AS helper_wrote
        FROM public.messages m
       WHERE m.conversation_id = cv.id
         AND m.deleted_at IS NULL
         AND m.message_type IS DISTINCT FROM 'system'
    ) lm
    JOIN public.profiles pp ON pp.id = COALESCE(b.poster_id, b.user_id)
    JOIN public.profiles hp ON hp.id = other.user_id
    WHERE b.status = 'open'
      AND COALESCE(b.is_test, false) = false
      AND cv.is_group IS NOT TRUE
      AND cv.archived_at IS NULL
      -- exactly the poster and this one person, both still in the chat
      AND EXISTS (
        SELECT 1 FROM public.conversation_participants x
         WHERE x.conversation_id = cv.id
           AND x.user_id = COALESCE(b.poster_id, b.user_id)
           AND x.deleted_at IS NULL AND x.left_at IS NULL)
      AND (SELECT count(*) FROM public.conversation_participants x
            WHERE x.conversation_id = cv.id
              AND x.deleted_at IS NULL AND x.left_at IS NULL) = 2
      -- both wrote, and it has been quiet for a day (but not over a week)
      AND lm.poster_wrote AND lm.helper_wrote
      AND lm.last_at <  now() - interval '24 hours'
      AND lm.last_at >= now() - interval '7 days'
      -- the poster did not turn this person's offer down
      AND NOT EXISTS (
        SELECT 1 FROM public.bounty_requests r
         WHERE r.bounty_id = b.id AND r.hunter_id = other.user_id
           AND r.status = 'rejected')
      -- real, active people
      AND COALESCE(pp.account_status, 'active') = 'active'
      AND COALESCE(hp.account_status, 'active') = 'active'
      AND COALESCE(pp.is_internal, false) = false
      AND COALESCE(hp.is_internal, false) = false
      AND pp.deleted_at IS NULL
      AND hp.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.hire_in_app_reminder_ledger l
         WHERE l.conversation_id = cv.id)
    ORDER BY lm.last_at DESC
  LOOP
    -- At most one per poster in any 24 hours (checked per row: one run can
    -- find two chats for the same poster).
    IF EXISTS (
      SELECT 1 FROM public.hire_in_app_reminder_ledger l
       WHERE l.poster_id = rec.poster_id
         AND l.sent_at > now() - interval '24 hours'
    ) THEN
      CONTINUE;
    END IF;

    INSERT INTO public.hire_in_app_reminder_ledger (conversation_id, bounty_id, poster_id, helper_id)
    VALUES (rec.conversation_id, rec.bounty_id, rec.poster_id, rec.helper_id)
    ON CONFLICT (conversation_id) DO NOTHING;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    v_title := COALESCE(NULLIF(btrim(rec.bounty_title), ''), 'your job');
    v_has_offer := EXISTS (
      SELECT 1 FROM public.bounty_requests r
       WHERE r.bounty_id = rec.bounty_id AND r.hunter_id = rec.helper_id
         AND r.status = 'pending');
    SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') INTO v_poster_name
      FROM public.profiles p WHERE p.id = rec.poster_id;
    SELECT NULLIF(split_part(btrim(p.username), ' ', 1), '') INTO v_helper_name
      FROM public.profiles p WHERE p.id = rec.helper_id;

    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(rec.poster_id),
      'Ready to hire ' || COALESCE(v_helper_name, 'them') || '?',
      'You and ' || COALESCE(v_helper_name, 'your helper') || ' talked about "' || v_title || '". '
        || CASE WHEN v_has_offer
             THEN 'Hire in the app to lock it in.'
             ELSE 'Ask them to send an offer in the app, then hire them there.'
           END
        || ' You pay when you hire, and the money is held until you approve the work.',
      jsonb_build_object(
        'type',           'hire_in_app_reminder',
        'role',           'poster',
        'bountyId',       rec.bounty_id,
        'conversationId', rec.conversation_id,
        'hunterId',       rec.helper_id,
        'hasOffer',       v_has_offer
      ),
      rec.bounty_id::text
    ),
    (
      jsonb_build_array(rec.helper_id),
      'Still talking about "' || v_title || '"?',
      'If you and ' || COALESCE(v_poster_name, 'the poster') || ' agreed on the job, '
        || CASE WHEN v_has_offer
             THEN 'ask them to hire you in the app before you start. That way your pay is held for you in the app.'
             ELSE 'send your offer in the app so they can hire you there. That way your pay is held for you before you start.'
           END,
      jsonb_build_object(
        'type',           'hire_in_app_reminder',
        'role',           'helper',
        'bountyId',       rec.bounty_id,
        'conversationId', rec.conversation_id,
        'hasOffer',       v_has_offer
      ),
      rec.bounty_id::text
    );

    v_sent := v_sent + 1;
  END LOOP;

  RETURN v_sent;
END;
$function$;

COMMENT ON FUNCTION public.fn_remind_hire_in_app() IS
  'Hourly: reminds both sides of a quiet job chat (open job, both wrote, quiet 24h to 7d) to hire in the app. Once per chat, at most one per poster per 24h. Returns chats reminded.';

REVOKE ALL ON FUNCTION public.fn_remind_hire_in_app() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_remind_hire_in_app() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_remind_hire_in_app() TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, description)
VALUES ('hire-in-app-reminder-hourly', '3 hours', NULL,
        'SQL job; heartbeat appended to cron command: reminds both sides of a quiet job chat to hire in the app')
ON CONFLICT (job_name) DO UPDATE
  SET max_silence = EXCLUDED.max_silence, probe_sql = EXCLUDED.probe_sql, description = EXCLUDED.description;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'hire-in-app-reminder-hourly';
END $$;
SELECT cron.schedule('hire-in-app-reminder-hourly', '41 * * * *',
  $$SELECT public.fn_remind_hire_in_app(); SELECT public.record_job_heartbeat('hire-in-app-reminder-hourly');$$);

COMMIT;
