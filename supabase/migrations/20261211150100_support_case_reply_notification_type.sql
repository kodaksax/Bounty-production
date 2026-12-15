-- notifications_type_check + send_system_notification: allow 'support_case_reply',
-- so the Support inbox can answer the person a support case is about through
-- the app's own notice path (push, bell, and the email fan-out) (COM-03).
--
-- Not 'support_reply': that type belongs to PostHog support tickets. It
-- deep-links to /support/<ticketId> and is never emailed (support-reply-webhook
-- emails itself). Support cases mostly come from web posters reached by email,
-- so the answer must go through the blanket email fan-out.
--
-- Same body as 20261211140200 (PR #1122, md5 of prosrc with CR stripped on
-- staging 2026-12-11: 429c29564a25f42e23a825914b9bb47e) plus
-- 'support_case_reply' in the allowed list and the 'messages' category. End
-- users still cannot send it (the end-user list is unchanged).
--
-- notifications_type_check: the live staging list on 2026-12-11 (prod's list
-- + admin_nudge + account_restored) plus 'support_case_reply'.
--
-- ORDER: after 20261211140200. On prod, compare md5(replace(prosrc, chr(13),
-- '')) with the value above first; if it differs, rebuild from the live body.
--
-- process-notification lists it under 'messages' (TYPE_CATEGORY). Until that
-- function is redeployed an unlisted type falls back to 'marketplace': still
-- delivered by push and email, under the marketplace switches.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211150100_support_case_reply_notification_type.down.sql
--   (restores the 20261211140200 body; refuses while support_case_reply rows exist).

BEGIN;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply']));

CREATE OR REPLACE FUNCTION public.send_system_notification(p_user_id uuid, p_type text, p_title text, p_body text, p_data jsonb DEFAULT NULL::jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_category     text;
  v_uid          uuid := auth.uid();
  v_role         text := COALESCE(auth.role(), '');
  v_title        text := p_title;
  v_body         text := p_body;
  v_data         jsonb := p_data;
  v_bounty_id    uuid;
  v_dispute_id   uuid;
  v_bounty_title text;
  v_parties      uuid[];
BEGIN
  IF p_type NOT IN (
    'dispute_created',
    'dispute_resolved',
    'dispute_escalated',
    'workflow_dispute_created',
    'account_warning',
    'account_restricted',
    'verification_submitted',
    'verification_verified',
    'verification_rejected',
    'verification_canceled',
    -- 20261211130000: an operator's reminder about one job (admin_send_nudge).
    -- Not in the end-user list below, so only admins and the backend send it.
    'admin_nudge',
    -- 20261211140200: an admin lifted a suspension or ban (admin console
    -- Restore). Not in the end-user list below: only admins and the backend.
    'account_restored',
    -- 20261211150100: an admin's answer on a support case (admin_reply_support_case).
    -- Not in the end-user list below: only admins and the backend send it.
    'support_case_reply'
  ) THEN
    RAISE EXCEPTION 'Unsupported notification type: %', p_type;
  END IF;

  -- service_role, cron and other backend contexts (no end-user JWT) and
  -- verified admins keep the original behaviour. Everyone else is a
  -- signed-in end user calling over PostgREST.
  IF v_role IN ('authenticated', 'anon') AND NOT public.is_admin() THEN
    IF v_uid IS NULL THEN
      RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
    END IF;

    IF p_type NOT IN ('dispute_created', 'workflow_dispute_created', 'dispute_resolved') THEN
      RAISE EXCEPTION 'notification type % is reserved for Bounty staff', p_type
        USING ERRCODE = '42501';
    END IF;

    BEGIN
      v_bounty_id := NULLIF(p_data ->> 'bountyId', '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      v_bounty_id := NULL;
    END;
    IF v_bounty_id IS NULL THEN
      RAISE EXCEPTION 'bountyId is required' USING ERRCODE = '42501';
    END IF;

    -- Both the sender and the recipient must be parties to a bounty that
    -- actually has a dispute: poster, accepted hunter, a dispute initiator or
    -- a cancellation requester.
    SELECT b.title,
           array_remove(
             ARRAY[b.poster_id, b.user_id, b.accepted_by]
             || COALESCE((SELECT array_agg(d.initiator_id) FROM public.bounty_disputes d WHERE d.bounty_id = b.id), '{}')
             || COALESCE((SELECT array_agg(c.requester_id) FROM public.bounty_cancellations c WHERE c.bounty_id = b.id), '{}'),
             NULL)
      INTO v_bounty_title, v_parties
      FROM public.bounties b
     WHERE b.id = v_bounty_id
       AND EXISTS (SELECT 1 FROM public.bounty_disputes d WHERE d.bounty_id = b.id);

    IF v_parties IS NULL OR NOT (v_uid = ANY (v_parties)) OR NOT (p_user_id = ANY (v_parties)) THEN
      RAISE EXCEPTION 'not a party to a disputed bounty' USING ERRCODE = '42501';
    END IF;

    IF p_type = 'dispute_resolved' THEN
      BEGIN
        v_dispute_id := NULLIF(p_data ->> 'disputeId', '')::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        v_dispute_id := NULL;
      END;
      IF v_dispute_id IS NULL OR NOT EXISTS (
        SELECT 1
          FROM public.bounty_disputes d
         WHERE d.id = v_dispute_id
           AND d.bounty_id = v_bounty_id
           AND d.status IN ('closed', 'resolved', 'resolved_hunter_wins', 'resolved_poster_wins')
      ) THEN
        RAISE EXCEPTION 'a closed dispute for this bounty is required' USING ERRCODE = '42501';
      END IF;
    END IF;

    -- Server-composed copy: a party can trigger the notification, never
    -- author it.
    v_bounty_title := left(COALESCE(v_bounty_title, 'your bounty'), 80);
    IF p_type = 'dispute_resolved' THEN
      v_title := 'Dispute closed';
      v_body  := format('A dispute on "%s" was closed.', v_bounty_title);
    ELSE
      v_title := 'Dispute opened';
      v_body  := format('A dispute was opened on "%s".', v_bounty_title);
    END IF;
    v_data := jsonb_strip_nulls(jsonb_build_object(
      'bountyId',       v_bounty_id,
      'disputeId',      p_data -> 'disputeId',
      'cancellationId', p_data -> 'cancellationId'
    ));
  END IF;

  v_category := CASE
    WHEN p_type IN ('dispute_created','dispute_resolved','dispute_escalated',
                     'workflow_dispute_created','account_warning','account_restricted',
                     'account_restored') THEN 'security'
    WHEN p_type IN ('verification_submitted','verification_verified',
                     'verification_rejected','verification_canceled') THEN 'verification'
    -- About the person's own job: their marketplace switches and quiet hours
    -- apply, the same as the app's own reminders.
    WHEN p_type = 'admin_nudge' THEN 'marketplace'
    -- An answer from the Bounty team: the person's message switches apply.
    WHEN p_type = 'support_case_reply' THEN 'messages'
  END;

  INSERT INTO public.notifications (user_id, type, category, title, body, data, read)
  VALUES (p_user_id, p_type, v_category, v_title, v_body, v_data, false);

  BEGIN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, status)
    VALUES (
      jsonb_build_array(p_user_id),
      v_title,
      v_body,
      COALESCE(v_data, '{}'::jsonb) || jsonb_build_object('type', p_type, 'skipInApp', true),
      'pending'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'send_system_notification: notifications_outbox enqueue failed (non-fatal) for user %, type %: %',
      p_user_id, p_type, SQLERRM;
  END;
END;
$function$;

-- Grants are unchanged by CREATE OR REPLACE; restated so the file stands alone.
REVOKE ALL ON FUNCTION public.send_system_notification(uuid, text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_system_notification(uuid, text, text, text, jsonb) TO authenticated, service_role;

COMMIT;
