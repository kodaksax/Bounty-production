-- The 'admin_nudge' notification type (Admin Operations Audit 2026-12-01:
-- OPS-03, prompt 12). An operator's reminder about one job, sent by
-- admin_send_nudge (next migration) through send_system_notification so it
-- gets the same guarded path, bell row and push/email outbox as every other
-- staff notice.
--
--   notifications_type_check   + 'admin_nudge'. The list is the live list on
--                              staging AND prod on 2026-12-11 (identical,
--                              including support_reply / call_missed /
--                              call_incoming, which some repo migrations lack).
--   send_system_notification   + 'admin_nudge' in the allowed types, category
--                              'marketplace'. The body is otherwise the live
--                              body (md5(prosrc) cdc37c8a9cd1942017a3aa2537e8e3f2
--                              on staging and prod on 2026-12-11), with CRLF
--                              line endings normalised to LF.
--
-- Who can send it: unchanged rules. A signed-in non-admin may only send the
-- three dispute types (that branch is untouched), so 'admin_nudge' is
-- reachable only by is_admin() callers and backend roles.
--
-- process-notification needs no deploy: an unlisted type already falls back
-- to 'marketplace' (push + email by the person's own switches, quiet hours
-- honoured). The type is added to its TYPE_CATEGORY for clarity only.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211130000_admin_nudge_notification_type.down.sql
--   restores the 2026-12-11 body and, if no 'admin_nudge' rows exist, the old
--   CHECK. Run after the 20261211130100 down.

BEGIN;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge']));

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
    'admin_nudge'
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
                     'workflow_dispute_created','account_warning','account_restricted') THEN 'security'
    WHEN p_type IN ('verification_submitted','verification_verified',
                     'verification_rejected','verification_canceled') THEN 'verification'
    -- About the person's own job: their marketplace switches and quiet hours
    -- apply, the same as the app's own reminders.
    WHEN p_type = 'admin_nudge' THEN 'marketplace'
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
