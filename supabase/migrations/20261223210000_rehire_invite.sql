-- #1317 (split from #1197): "ask a past helper first", nudge-only version.
--
-- Owner decision 2026-12-23: the job stays public as usual; the poster can
-- tell one helper they hired before about it, and that helper gets a notice
-- ("<poster> posted a job like last time") whose tap opens the job, where
-- offering is one tap. No visibility rules change.
--
-- This migration is the server half:
--   1. notifications_type_check gains 'rehire_invite' (full-list rebuild that
--      refuses to run if it would drop a type the database allows);
--   2. invite_past_helper(p_bounty_id, p_helper_id), callable by a signed-in
--      user, which sends the notice only when ALL of these hold:
--        * the caller posted p_bounty_id and it is open;
--        * p_helper_id completed a job for the caller before (status
--          'completed' with accepted_by = the helper);
--        * neither has blocked the other and the helper is not suspended or
--          banned;
--        * it has not already been sent for this job to this helper
--          (returns 'already_sent'; serialised per job and helper).
--      It returns 'sent' or 'already_sent'; refusals raise
--      not_signed_in / not_your_job / job_not_open / not_a_past_helper /
--      helper_unavailable.
-- The app half (a "Tell <name>" toggle when reposting a finished job) is not
-- in this migration.
--
-- Rollback: supabase/rollbacks/production/20261223210000_rehire_invite.down.sql
-- Checked by scripts/verify-rehire-invite-pglite.mjs.

BEGIN;

-- The full list, as the repo's rebuilds do (notifications-type-check-migrations
-- .test.ts): production's live list on 2026-12-23 (54 types, including
-- account_restored and support_case_reply, which no repo migration adds) plus
-- 'rehire_invite'. Fail closed: if the database being migrated allows a type
-- this list lacks, stop and name it instead of dropping it.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(m[1], ', ') INTO v_missing
    FROM pg_constraint c,
         regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') AS m
   WHERE c.conrelid = 'public.notifications'::regclass AND c.conname = 'notifications_type_check'
     AND NOT (m[1] = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite']));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'rehire invite: notifications_type_check here allows types this rebuild would drop: %', v_missing;
  END IF;
END $$;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite']));

CREATE OR REPLACE FUNCTION public.invite_past_helper(p_bounty_id uuid, p_helper_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid    uuid := auth.uid();
  v_title  text;
  v_status text;
  v_poster uuid;
  v_name   text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501';
  END IF;

  SELECT b.title, b.status::text, COALESCE(b.poster_id, b.user_id)
    INTO v_title, v_status, v_poster
    FROM public.bounties b
   WHERE b.id = p_bounty_id;
  IF NOT FOUND OR v_poster IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'not_your_job' USING ERRCODE = '42501';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'job_not_open' USING ERRCODE = '22023';
  END IF;

  IF p_helper_id IS NULL OR p_helper_id = v_uid OR NOT EXISTS (
       SELECT 1 FROM public.bounties pb
        WHERE COALESCE(pb.poster_id, pb.user_id) = v_uid
          AND pb.accepted_by = p_helper_id
          AND pb.status = 'completed')
  THEN
    RAISE EXCEPTION 'not_a_past_helper' USING ERRCODE = '42501';
  END IF;

  IF public.is_blocked_pair(v_uid, p_helper_id)
     OR EXISTS (SELECT 1 FROM public.profiles p
                 WHERE p.id = p_helper_id AND COALESCE(p.account_status, 'active') IN ('suspended', 'banned'))
  THEN
    RAISE EXCEPTION 'helper_unavailable' USING ERRCODE = '42501';
  END IF;

  -- One notice per job per helper, even when two taps arrive together.
  PERFORM pg_advisory_xact_lock(hashtext('rehire_invite:' || p_bounty_id::text || ':' || p_helper_id::text));
  IF EXISTS (SELECT 1 FROM public.notifications_outbox o
              WHERE o.bounty_id = p_bounty_id::text
                AND o.data ->> 'type' = 'rehire_invite'
                AND o.recipients @> jsonb_build_array(p_helper_id))
  THEN
    RETURN 'already_sent';
  END IF;

  SELECT NULLIF(btrim(p.username), '') INTO v_name FROM public.profiles p WHERE p.id = v_uid;

  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(p_helper_id),
    COALESCE(v_name, 'Someone you helped before') || ' posted a job like last time',
    COALESCE(NULLIF(btrim(v_title), ''), 'A new job') || '. Take a look and offer if you can help.',
    jsonb_build_object('type', 'rehire_invite', 'bounty_id', p_bounty_id, 'poster_id', v_uid),
    p_bounty_id::text
  );
  RETURN 'sent';
END;
$function$;

REVOKE ALL ON FUNCTION public.invite_past_helper(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.invite_past_helper(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.invite_past_helper(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
