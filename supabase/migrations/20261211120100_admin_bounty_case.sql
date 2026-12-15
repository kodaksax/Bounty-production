-- admin_bounty_case(p_bounty_id): everything the admin bounty page needs to
-- answer "why isn't this moving, and what do I do?", in one admin-gated read.
--
-- OPS-09: the admin spoke raw bounties.status. This computes admin_stage from
-- the same inputs and in the same order as the app's jobStage() (poster side:
-- lib/utils/poster-stage-copy.ts describePosterStage + resolveBountyLifecycle),
-- with waiting_on (poster | helper | admin | system | nobody) and since.
-- 'not_chosen' is the helper's own stage and never applies to a whole job.
-- Two inputs the app only has on the device are approximated here:
--   payment_confirming  a bounty_payments row in pending_payment, or v3
--                       funding still authorizing, on an open job (the app's
--                       E.3 comes from the poster's phone);
--   hired/working/silent the helper's own messages in this job's chat
--                       (message_type text/image/file, not the hire welcome,
--                       the same rule as get_conversation_summaries), 48h
--                       silence (FOCUS_POLICY.silenceThresholdHours).
--
-- Also returns, per section, so a failed read says so instead of showing 0:
--   money        admin_bounty_financial_state + fee (v1 release metadata
--                platform_fee, v2 bounty_payments.platform_fee_amount) and
--                held = v1 escrow - release - fee - refund (only while
--                fn_bounty_unsettled_escrow_reason() is set) + v2 captured or
--                authorized and not refunded or transferred + v3 held funding
--   offers       helper name and ID-check fields, distance, offered time,
--                poster_interacted_at, expiry (posting_policy_config), outcome
--                and rejection_source (OPS-09 / OPS-17)
--   work         completion submissions, proof_items as stored (the client
--                parses them with normalizeProofItems, OPS-03)
--   cancellations, disputes (open_dispute_id is the OPEN one, OPS-13),
--   review_items (trust_review_queue, with due_at), integrity notes (OPS-13:
--   contradictions are described, never repaired).
--
-- A hard-deleted bounty (row gone) is rebuilt read-only from bounty_events
-- ('deleted': true) instead of "not found".
--
-- No message text: offers carry the helper's offer note (part of the offer,
-- not the chat); chat metadata lives in admin_bounty_communications().
--
-- Reads profiles.about only: profiles.bio exists on staging but not on prod.
--
-- Read-only. SECURITY DEFINER, admin_assert_role() first, pinned search_path,
-- no anon EXECUTE.
--
-- DOWN: DROP FUNCTION IF EXISTS public.admin_bounty_case(uuid);
--   (supabase/rollbacks/{staging,production}/20261211120100_admin_bounty_case.down.sql)

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_bounty_case(p_bounty_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  b                 public.bounties%rowtype;
  v_now             timestamptz := now();
  v_poster          uuid;
  v_out             jsonb;
  v_class           text;
  v_payment_type    text;
  -- stage inputs
  v_open_dispute    record;
  v_cancel          record;
  v_sub             record;
  v_pending_offers  integer := 0;
  v_first_pending   timestamptz;
  v_deadline_passed boolean := false;
  v_hired_at        timestamptz;
  v_last_helper_msg timestamptz;
  v_hold_reason     text;
  v_confirming_at   timestamptz;
  v_stage           text;
  v_waiting         text;
  v_since           timestamptz;
  v_silent_hours    constant numeric := 48;
  -- offer policy
  v_expiry_hours     integer;
  v_interacted_hours integer;
  v_enabled_at       timestamptz;
  -- sections
  v_money           jsonb;
  v_offers          jsonb;
  v_work            jsonb;
  v_cancels         jsonb;
  v_disputes        jsonb;
  v_reviews         jsonb;
  v_integrity       jsonb := '[]'::jsonb;
  v_people          jsonb;
  -- deleted rebuild
  v_posted          record;
  v_gone            record;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO b FROM public.bounties WHERE id = p_bounty_id;

  -- ── Hard-deleted: rebuild what the event ledger still knows ─────────────
  IF NOT FOUND THEN
    SELECT e.occurred_at, e.actor_id, e.metadata INTO v_posted
      FROM public.bounty_events e
     WHERE e.bounty_id = p_bounty_id AND e.event_type = 'bounty.posted'
     ORDER BY e.occurred_at LIMIT 1;
    SELECT e.occurred_at, e.actor_id, e.metadata, e.event_type, e.source INTO v_gone
      FROM public.bounty_events e
     WHERE e.bounty_id = p_bounty_id AND e.event_key = 'bounty.deleted:' || p_bounty_id::text
     LIMIT 1;

    IF v_posted.occurred_at IS NULL AND v_gone.occurred_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.bounty_events e WHERE e.bounty_id = p_bounty_id) THEN
      RETURN jsonb_build_object('found', false, 'bounty_id', p_bounty_id);
    END IF;

    RETURN jsonb_build_object(
      'found', true,
      'deleted', true,
      'bounty', jsonb_build_object(
        'id', p_bounty_id,
        'title', COALESCE(v_posted.metadata ->> 'title', v_gone.metadata ->> 'title'),
        'category', v_posted.metadata ->> 'category',
        'amount', COALESCE((v_gone.metadata ->> 'amount')::numeric,
                           (SELECT e.amount FROM public.bounty_events e
                             WHERE e.bounty_id = p_bounty_id AND e.event_type = 'bounty.posted' LIMIT 1)),
        'is_for_honor', COALESCE((v_gone.metadata ->> 'is_for_honor')::boolean,
                                 (v_posted.metadata ->> 'is_for_honor')::boolean, false),
        'funding_mode', COALESCE(v_gone.metadata ->> 'funding_mode', v_posted.metadata ->> 'funding_mode'),
        'created_at', COALESCE((v_gone.metadata ->> 'created_at')::timestamptz, v_posted.occurred_at),
        'poster_id', COALESCE((v_gone.metadata ->> 'poster_id')::uuid, v_posted.actor_id),
        'accepted_by', (v_gone.metadata ->> 'hunter_id')::uuid,
        'is_test', COALESCE((v_gone.metadata ->> 'is_test')::boolean, false),
        'last_status', COALESCE(v_gone.metadata ->> 'status', v_gone.metadata ->> 'from')
      ),
      'deletion', CASE WHEN v_gone.occurred_at IS NULL THEN NULL ELSE jsonb_build_object(
        'at', v_gone.occurred_at,
        'actor_id', v_gone.actor_id,
        'actor_kind', COALESCE(v_gone.metadata ->> 'actor_kind',
                               CASE WHEN v_gone.source = 'system' THEN 'system' END),
        'by_poster', (v_gone.metadata ->> 'by_poster')::boolean,
        'event_type', v_gone.event_type) END,
      'poster', (SELECT jsonb_build_object('id', p.id, 'username', COALESCE(p.username, p.display_name))
                   FROM public.profiles p
                  WHERE p.id = COALESCE((v_gone.metadata ->> 'poster_id')::uuid, v_posted.actor_id)),
      'event_count', (SELECT count(*) FROM public.bounty_events e WHERE e.bounty_id = p_bounty_id),
      'offer_count', (SELECT count(*) FROM public.bounty_events e
                       WHERE e.bounty_id = p_bounty_id AND e.event_type = 'application.submitted')
    );
  END IF;

  v_poster := COALESCE(b.poster_id, b.user_id);

  -- ── Class and payment type ─────────────────────────────────────────────
  SELECT CASE
           WHEN p.id IS NULL THEN 'unknown'
           WHEN COALESCE(p.is_internal, false) OR COALESCE(b.is_test, false) THEN 'internal'
           ELSE 'external'
         END
    INTO v_class
    FROM (SELECT 1) one
    LEFT JOIN public.profiles p ON p.id = v_poster;

  v_payment_type := CASE
    WHEN COALESCE(b.is_for_honor, false) OR COALESCE(b.amount, 0) = 0 THEN 'honor'
    WHEN b.funding_mode = 'at_accept' THEN 'pays_at_hire'
    WHEN b.funding_mode = 'at_post' THEN 'funded'
    ELSE 'unknown'
  END;

  -- ── Stage inputs ───────────────────────────────────────────────────────
  SELECT d.id, d.initiator_id, (d.created_at AT TIME ZONE 'UTC') AS created_at
    INTO v_open_dispute
    FROM public.bounty_disputes d
   WHERE d.bounty_id = b.id
     AND d.status NOT IN ('resolved_hunter_wins', 'resolved_poster_wins', 'closed', 'cancelled', 'resolved')
     AND d.status NOT LIKE 'resolved%'
   ORDER BY d.created_at DESC
   LIMIT 1;

  SELECT c.id, c.requester_type::text AS requester_type, c.requester_id,
         COALESCE(c.requested_at AT TIME ZONE 'UTC', c.created_at) AS asked_at
    INTO v_cancel
    FROM public.bounty_cancellations c
   WHERE c.bounty_id = b.id AND c.status = 'pending'
   ORDER BY c.created_at DESC
   LIMIT 1;

  SELECT s.status, s.submitted_at, s.reviewed_at, s.updated_at
    INTO v_sub
    FROM public.completion_submissions s
   WHERE s.bounty_id = b.id
   ORDER BY s.submitted_at DESC NULLS LAST, s.created_at DESC
   LIMIT 1;

  SELECT count(*), min(r.created_at) INTO v_pending_offers, v_first_pending
    FROM public.bounty_requests r
   WHERE r.bounty_id = b.id AND r.status = 'pending' AND r.hunter_id IS NOT NULL;

  v_deadline_passed := b.status::text IN ('open', 'in_progress')
                       AND b.end_date IS NOT NULL AND b.end_date <= v_now;

  v_hold_reason := public.fn_bounty_unsettled_escrow_reason(b.id);

  IF b.accepted_by IS NOT NULL THEN
    SELECT COALESCE(
             (SELECT r.accepted_at AT TIME ZONE 'UTC' FROM public.bounty_requests r
               WHERE r.bounty_id = b.id AND r.hunter_id = b.accepted_by AND r.accepted_at IS NOT NULL
               ORDER BY r.accepted_at DESC LIMIT 1),
             (SELECT e.occurred_at FROM public.bounty_events e
               WHERE e.bounty_id = b.id AND e.event_type = 'bounty.accepted'
               ORDER BY e.occurred_at DESC LIMIT 1))
      INTO v_hired_at;

    SELECT max(m.created_at) INTO v_last_helper_msg
      FROM public.messages m
      JOIN public.conversations cv ON cv.id = m.conversation_id
     WHERE cv.bounty_id = b.id
       AND m.sender_id = b.accepted_by
       AND m.deleted_at IS NULL
       AND m.message_type::text IN ('text', 'image', 'file')
       AND COALESCE(m.text, '') !~ '^\s*Welcome! You''ve been selected for: ';
  END IF;

  IF b.status::text = 'open' THEN
    SELECT min(t) INTO v_confirming_at FROM (
      SELECT bp.created_at AS t FROM public.bounty_payments bp
       WHERE bp.bounty_id = b.id AND bp.status = 'pending_payment'
      UNION ALL
      SELECT f.created_at FROM public.bounty_v3_funding f
       WHERE f.bounty_id = b.id AND f.state = 'authorizing'
    ) x;
  END IF;

  -- ── admin_stage: describePosterStage's order ───────────────────────────
  -- Field checks, not record IS NULL: a record is NULL only when every field is.
  IF v_open_dispute.id IS NOT NULL THEN
    v_stage := 'paused'; v_waiting := 'admin'; v_since := v_open_dispute.created_at;
  ELSIF v_cancel.id IS NOT NULL OR b.status::text = 'cancellation_requested' THEN
    v_stage := 'cancel_requested';
    v_waiting := CASE v_cancel.requester_type
                   WHEN 'hunter' THEN 'poster'
                   WHEN 'poster' THEN 'helper'
                   ELSE 'admin' END;
    v_since := COALESCE(v_cancel.asked_at, b.updated_at);
  ELSIF v_sub.status = 'approved' AND b.status::text IN ('in_progress', 'cancellation_requested') THEN
    v_stage := 'paying'; v_waiting := 'system'; v_since := COALESCE(v_sub.reviewed_at, v_sub.updated_at);
  ELSIF b.status::text = 'in_progress' AND v_sub.status = 'pending' THEN
    v_stage := 'reviewing'; v_waiting := 'poster'; v_since := v_sub.submitted_at;
  ELSIF v_deadline_passed THEN
    v_stage := 'deadline_passed'; v_waiting := 'poster'; v_since := b.end_date;
  ELSIF b.status::text = 'in_progress' THEN
    IF v_sub.status = 'revision_requested' THEN
      v_stage := 'change_requested'; v_waiting := 'helper';
      v_since := COALESCE(v_sub.reviewed_at, v_sub.updated_at);
    ELSIF GREATEST(v_hired_at, v_last_helper_msg) IS NOT NULL
          AND GREATEST(v_hired_at, v_last_helper_msg) <= v_now - make_interval(hours => v_silent_hours::int) THEN
      v_stage := 'silent'; v_waiting := 'helper'; v_since := GREATEST(v_hired_at, v_last_helper_msg);
    ELSIF v_last_helper_msg IS NULL OR (v_hired_at IS NOT NULL AND v_last_helper_msg < v_hired_at) THEN
      v_stage := 'hired'; v_waiting := 'helper'; v_since := COALESCE(v_hired_at, b.updated_at);
    ELSE
      v_stage := 'working'; v_waiting := 'helper'; v_since := v_last_helper_msg;
    END IF;
  ELSIF b.status::text = 'open' THEN
    IF v_confirming_at IS NOT NULL THEN
      v_stage := 'payment_confirming'; v_waiting := 'system'; v_since := v_confirming_at;
    ELSIF v_pending_offers > 0 THEN
      v_stage := 'choosing'; v_waiting := 'poster'; v_since := v_first_pending;
    ELSE
      v_stage := 'posted'; v_waiting := 'nobody'; v_since := b.created_at;
    END IF;
  ELSIF b.status::text = 'completed' THEN
    IF v_hold_reason IS NOT NULL THEN
      v_stage := 'releasing'; v_waiting := 'system';
    ELSE
      v_stage := 'finished'; v_waiting := 'nobody';
    END IF;
    v_since := COALESCE(b.completed_at AT TIME ZONE 'UTC', b.updated_at);
  ELSE
    v_stage := 'closed'; v_waiting := 'nobody'; v_since := b.updated_at;
  END IF;

  -- ── Offer expiry policy (fn_expire_bounty_requests' own settings) ──────
  BEGIN
    SELECT c.request_expiry_hours, c.request_interacted_expiry_hours, c.request_lifecycle_enabled_at
      INTO v_expiry_hours, v_interacted_hours, v_enabled_at
      FROM public.posting_policy_config c WHERE c.id = true;
  EXCEPTION WHEN OTHERS THEN
    v_expiry_hours := NULL;
  END;
  v_expiry_hours     := COALESCE(v_expiry_hours, 72);
  v_interacted_hours := COALESCE(v_interacted_hours, 168);

  -- ── Money ──────────────────────────────────────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
             'financial_status', f.financial_status,
             'hold_reason', f.escrow_hold_reason,
             'escrow', f.escrow_amount,
             'released', f.release_amount,
             'refunded', f.refund_amount,
             'fee', COALESCE(fee.v1_fee, 0) + COALESCE(fee.v2_fee, 0),
             'fee_v1', fee.v1_fee,
             'fee_v2', fee.v2_fee,
             'stripe_confirmed', f.stripe_confirmed,
             'webhook_events', f.webhook_events,
             'pending_ledger_count', f.pending_ledger_count,
             'adjustment_count', f.adjustment_count,
             'adjustment_amount', f.adjustment_amount,
             'held', CASE WHEN f.escrow_hold_reason IS NULL THEN 0 ELSE
                       GREATEST(0, f.escrow_amount - f.release_amount - COALESCE(fee.v1_fee, 0) - f.refund_amount)
                       + COALESCE((SELECT sum(bp.amount) FROM public.bounty_payments bp
                                    WHERE bp.bounty_id = b.id AND bp.status IN ('captured', 'authorized')
                                      AND bp.stripe_refund_id IS NULL AND bp.stripe_transfer_id IS NULL), 0)
                       + COALESCE((SELECT sum(v3.amount_cents) / 100.0 FROM public.bounty_v3_funding v3
                                    WHERE v3.bounty_id = b.id
                                      AND (v3.state IN ('authorizing', 'authorized', 'awaiting_hunter_onboarding', 'capturing')
                                           OR (v3.state = 'capture_failed'
                                               AND (v3.last_error_code IS DISTINCT FROM 'capture_failed_expired'
                                                    OR v3.captured_at IS NOT NULL
                                                    OR v3.stripe_charge_id IS NOT NULL)))), 0)
                     END,
             'v2_payments', (SELECT jsonb_agg(jsonb_build_object(
                                      'status', bp.status, 'amount', bp.amount,
                                      'fee', bp.platform_fee_amount,
                                      'charged', bp.stripe_charge_id IS NOT NULL,
                                      'transferred', bp.stripe_transfer_id IS NOT NULL,
                                      'refunded', bp.stripe_refund_id IS NOT NULL,
                                      'created_at', bp.created_at) ORDER BY bp.created_at)
                               FROM public.bounty_payments bp WHERE bp.bounty_id = b.id),
             'transaction_count', (SELECT count(*) FROM public.wallet_transactions wt WHERE wt.bounty_id = b.id))
      INTO v_money
      FROM public.admin_bounty_financial_state f
      CROSS JOIN LATERAL (
        SELECT (SELECT sum(NULLIF(wt.metadata ->> 'platform_fee', '')::numeric)
                  FROM public.wallet_transactions wt
                 WHERE wt.bounty_id = b.id AND wt.type::text = 'release' AND wt.status::text = 'completed') AS v1_fee,
               (SELECT sum(bp.platform_fee_amount) FROM public.bounty_payments bp
                 WHERE bp.bounty_id = b.id AND bp.stripe_transfer_id IS NOT NULL) AS v2_fee
      ) fee
     WHERE f.bounty_id = b.id;
  EXCEPTION WHEN OTHERS THEN
    v_money := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── People ─────────────────────────────────────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
      'poster', (SELECT jsonb_build_object(
                          'id', p.id, 'username', COALESCE(p.username, p.display_name),
                          'account_status', COALESCE(p.account_status, 'active'),
                          'is_internal', COALESCE(p.is_internal, false),
                          'risk_level', p.risk_level)
                   FROM public.profiles p WHERE p.id = v_poster),
      'former_poster_id', b.former_poster_id,
      'helper', (SELECT jsonb_build_object(
                          'id', p.id, 'username', COALESCE(p.username, p.display_name),
                          'account_status', COALESCE(p.account_status, 'active'),
                          'risk_level', p.risk_level,
                          'id_check', jsonb_build_object(
                            'stripe_identity_status', p.stripe_identity_status,
                            'id_verification_status', p.id_verification_status,
                            'phone_verified', COALESCE(p.phone_verified, false),
                            'age_verified', COALESCE(p.age_verified, false),
                            'username', p.username, 'display_name', p.display_name,
                            'avatar', p.avatar, 'about', p.about))
                   FROM public.profiles p WHERE p.id = b.accepted_by))
      INTO v_people;
  EXCEPTION WHEN OTHERS THEN
    v_people := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Offers ─────────────────────────────────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(o ORDER BY o ->> 'offered_at' DESC), '[]'::jsonb) INTO v_offers
      FROM (
        SELECT jsonb_build_object(
                 'id', r.id,
                 'helper_id', r.hunter_id,
                 'helper_name', COALESCE(p.username, p.display_name),
                 'helper_account_status', p.account_status,
                 'id_check', CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
                     'stripe_identity_status', p.stripe_identity_status,
                     'id_verification_status', p.id_verification_status,
                     'phone_verified', COALESCE(p.phone_verified, false),
                     'age_verified', COALESCE(p.age_verified, false),
                     'username', p.username, 'display_name', p.display_name,
                     'avatar', p.avatar, 'about', p.about) END,
                 'distance_mi', r.distance_mi,
                 'is_far', r.is_far,
                 'offered_at', r.created_at,
                 'message', r.message,
                 'poster_interacted_at', r.poster_interacted_at,
                 'status', r.status::text,
                 'rejection_source', r.rejection_source,
                 'accepted_at', r.accepted_at AT TIME ZONE 'UTC',
                 'rejected_at', r.rejected_at AT TIME ZONE 'UTC',
                 -- When fn_expire_bounty_requests would close it. NULL for
                 -- offers made before the lifecycle started (never expire).
                 'expires_at', CASE
                     WHEN r.status::text <> 'pending' THEN NULL
                     WHEN v_enabled_at IS NULL OR r.created_at < v_enabled_at THEN NULL
                     ELSE GREATEST(r.created_at + make_interval(hours => v_expiry_hours),
                                   COALESCE(r.poster_interacted_at + make_interval(hours => v_interacted_hours),
                                            '-infinity'::timestamptz))
                   END,
                 'outcome', CASE
                     WHEN r.status::text = 'accepted' AND r.hunter_id = b.accepted_by THEN 'hired'
                     WHEN r.status::text = 'accepted' THEN 'accepted_not_hired'
                     WHEN r.status::text = 'rejected' AND r.rejection_source = 'poster' THEN 'declined_by_poster'
                     WHEN r.status::text = 'rejected' AND r.rejection_source = 'system_expiry' THEN 'expired'
                     WHEN r.status::text = 'rejected' AND r.rejection_source = 'system_poster_absent' THEN 'closed_poster_absent'
                     WHEN r.status::text = 'rejected' AND r.rejection_source = 'system_bounty_closed' THEN 'closed_job_closed'
                     WHEN r.status::text = 'rejected' THEN 'closed_unknown_reason'
                     WHEN r.status::text = 'pending' AND v_enabled_at IS NOT NULL AND r.created_at >= v_enabled_at
                          AND v_now >= GREATEST(r.created_at + make_interval(hours => v_expiry_hours),
                                                COALESCE(r.poster_interacted_at + make_interval(hours => v_interacted_hours),
                                                         '-infinity'::timestamptz))
                          THEN 'past_expiry_still_open'
                     ELSE 'waiting'
                   END) AS o
          FROM public.bounty_requests r
          LEFT JOIN public.profiles p ON p.id = r.hunter_id
         WHERE r.bounty_id = b.id
         ORDER BY r.created_at DESC
         LIMIT 200
      ) x;
  EXCEPTION WHEN OTHERS THEN
    v_offers := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Work ───────────────────────────────────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', s.id, 'helper_id', s.hunter_id,
             'helper_name', (SELECT COALESCE(p.username, p.display_name) FROM public.profiles p WHERE p.id = s.hunter_id),
             'status', s.status, 'submitted_at', s.submitted_at, 'reviewed_at', s.reviewed_at,
             'revision_count', s.revision_count, 'message', s.message,
             'proof_items', s.proof_items, 'poster_feedback', s.poster_feedback,
             'review_escalated_at', s.review_escalated_at)
             ORDER BY s.submitted_at DESC NULLS LAST), '[]'::jsonb)
      INTO v_work
      FROM public.completion_submissions s WHERE s.bounty_id = b.id;
  EXCEPTION WHEN OTHERS THEN
    v_work := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Cancellation requests ──────────────────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', c.id, 'status', c.status, 'requester_type', c.requester_type::text,
             'requester_id', c.requester_id,
             'requester_name', (SELECT COALESCE(p.username, p.display_name) FROM public.profiles p WHERE p.id = c.requester_id),
             'reason', c.reason,
             'requested_at', COALESCE(c.requested_at AT TIME ZONE 'UTC', c.created_at),
             'refund_percentage', c.refund_percentage, 'refund_amount', c.refund_amount,
             'response_message', c.response_message, 'resolved_at', c.resolved_at)
             ORDER BY c.created_at DESC), '[]'::jsonb)
      INTO v_cancels
      FROM public.bounty_cancellations c WHERE c.bounty_id = b.id;
  EXCEPTION WHEN OTHERS THEN
    v_cancels := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Disputes and review items ──────────────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', d.id, 'status', d.status, 'reason', d.reason,
             'initiator_id', d.initiator_id,
             'opened_by', CASE WHEN d.initiator_id = v_poster THEN 'poster'
                               WHEN d.initiator_id = b.accepted_by THEN 'helper'
                               WHEN d.stripe_dispute_id IS NOT NULL THEN 'card_issuer'
                               ELSE 'other' END,
             'escalated', COALESCE(d.escalated, false),
             'created_at', d.created_at AT TIME ZONE 'UTC',
             'resolved_at', d.resolved_at AT TIME ZONE 'UTC')
             ORDER BY d.created_at DESC), '[]'::jsonb)
      INTO v_disputes
      FROM public.bounty_disputes d WHERE d.bounty_id = b.id;
  EXCEPTION WHEN OTHERS THEN
    v_disputes := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', q.id, 'kind', q.kind, 'reason_code', q.reason_code, 'status', q.status,
             'opened_at', q.opened_at, 'due_at', q.due_at, 'resolved_at', q.resolved_at,
             'dispute_id', q.dispute_id)
             ORDER BY q.opened_at DESC), '[]'::jsonb)
      INTO v_reviews
      FROM public.trust_review_queue q WHERE q.bounty_id = b.id;
  EXCEPTION WHEN OTHERS THEN
    v_reviews := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Data integrity (OPS-13): described, never repaired ────────────────
  IF b.status::text = 'completed' AND b.accepted_by IS NULL THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'completed_without_helper',
      'note', 'Marked completed, but no helper is recorded as hired.');
  END IF;
  IF b.status::text IN ('in_progress', 'cancellation_requested') AND b.accepted_by IS NULL THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'working_without_helper',
      'note', 'In progress, but no helper is recorded as hired.');
  END IF;
  IF b.status::text = 'open' AND (b.accepted_by IS NOT NULL OR b.accepted_request_id IS NOT NULL) THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'open_with_helper',
      'note', 'Open for offers, but a helper is already recorded as hired.');
  END IF;
  IF (SELECT count(*) FROM public.bounty_requests r WHERE r.bounty_id = b.id AND r.status::text = 'accepted') > 1 THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'several_accepted_offers',
      'note', 'More than one offer is marked accepted.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.bounty_requests r WHERE r.bounty_id = b.id
              AND r.status::text = 'accepted' AND r.rejection_source IS NOT NULL) THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'accepted_offer_with_rejection_source',
      'note', 'An accepted offer also carries a rejection reason.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.bounty_requests r WHERE r.bounty_id = b.id
              AND r.status::text = 'pending' AND r.hunter_id IS NULL) THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'offer_without_helper',
      'note', 'A pending offer has no helper on it.');
  END IF;
  IF b.status::text NOT IN ('open') AND EXISTS (SELECT 1 FROM public.bounty_requests r
              WHERE r.bounty_id = b.id AND r.status::text = 'pending') THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'pending_offer_on_closed_job',
      'note', 'Offers are still pending although the job is no longer open.');
  END IF;
  IF b.accepted_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.bounty_requests r
              WHERE r.bounty_id = b.id AND r.hunter_id = b.accepted_by AND r.status::text = 'accepted') THEN
    v_integrity := v_integrity || jsonb_build_object('code', 'helper_without_accepted_offer',
      'note', 'A helper is recorded as hired, but their offer is not marked accepted.');
  END IF;

  v_out := jsonb_build_object(
    'found', true,
    'deleted', false,
    'bounty', jsonb_build_object(
      'id', b.id, 'title', b.title, 'description', b.description,
      'status', b.status::text, 'amount', b.amount,
      'is_for_honor', COALESCE(b.is_for_honor, false),
      'funding_mode', b.funding_mode,
      'payment_architecture_version', b.payment_architecture_version,
      'category', b.category, 'location', b.location, 'neighborhood', b.neighborhood,
      'work_type', b.work_type,
      'created_at', b.created_at, 'updated_at', b.updated_at,
      'deadline', b.deadline, 'end_date', b.end_date,
      'completed_at', b.completed_at AT TIME ZONE 'UTC',
      'poster_id', v_poster, 'accepted_by', b.accepted_by,
      'is_test', COALESCE(b.is_test, false),
      'is_stale', COALESCE(b.is_stale, false), 'stale_reason', b.stale_reason,
      'attachments_json', b.attachments_json),
    'class', v_class,
    'payment_type', v_payment_type,
    'stage', jsonb_build_object(
      'key', v_stage,
      'waiting_on', v_waiting,
      'since', v_since,
      'hours', CASE WHEN v_since IS NULL THEN NULL
                    ELSE round(EXTRACT(epoch FROM (v_now - v_since)) / 3600.0, 1) END,
      'inputs', jsonb_build_object(
        'open_dispute_id', v_open_dispute.id,
        'pending_cancellation_id', v_cancel.id,
        'latest_submission_status', v_sub.status,
        'pending_offers', v_pending_offers,
        'deadline_passed', v_deadline_passed,
        'hired_at', v_hired_at,
        'last_helper_message_at', v_last_helper_msg,
        'silence_threshold_hours', v_silent_hours,
        'hold_reason', v_hold_reason)),
    'people', v_people,
    'money', v_money,
    'offers', v_offers,
    'offer_policy', jsonb_build_object(
      'expiry_hours', v_expiry_hours,
      'interacted_expiry_hours', v_interacted_hours,
      'lifecycle_enabled_at', v_enabled_at),
    'work', v_work,
    'cancellations', v_cancels,
    'disputes', v_disputes,
    'open_dispute_id', v_open_dispute.id,
    'review_items', v_reviews,
    'integrity', v_integrity
  );

  RETURN v_out;
END;
$$;

COMMENT ON FUNCTION public.admin_bounty_case(uuid) IS
  'Admin bounty case file (OPS-09/13): admin_stage + waiting_on + since in jobStage()''s order, money with fee, offers, work, cancellations, disputes, review items and integrity notes. Rebuilds a hard-deleted bounty from bounty_events. Read-only, admin-gated.';

REVOKE ALL ON FUNCTION public.admin_bounty_case(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_bounty_case(uuid) TO authenticated, service_role;

COMMIT;
