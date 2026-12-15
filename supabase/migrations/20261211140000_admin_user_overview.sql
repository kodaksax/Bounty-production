-- admin_user_overview(p_user_id): one person's whole history for
-- /admin/user/[id], in one admin-gated read (UX-08, UX-03).
--
-- The page used to show posted / accepted / completed only, so 320 of 361
-- external people who made offers read 0 / 0 / 0 (audit 2026-12-01). This
-- returns, per section, everything the five tabs need:
--
--   person     status, internal flag, class, roles (admin claim from
--              auth.users, poster, helper), ID check fields (the inputs of
--              deriveVerificationStatus, plus email_confirmed from auth),
--              risk (profiles.risk_*, admin_user_radar_history from
--              20261209120000), last_session_at (last_seen_at is null for
--              everyone)
--   poster     jobs by status, offers received (pending, oldest pending),
--              funding (v1 escrow, v2 payments, v3 funding), held money on
--              their jobs, jobs that can be nudged
--   helper     offers by outcome, hires (bounties.accepted_by), submissions,
--              ratings received (hidden ones counted apart) and given,
--              earnings (one row per release, same rule as admin_user_stats:
--              credited to bounties.accepted_by), withdrawals, cached payout
--              flags (the page reads Stripe live through admin-profiles)
--   trust      reports against them (their profile, their jobs, their
--              messages) and filed by them, warnings with the delivery
--              outcome of each notice, blocks both ways, admin actions on
--              them, disputes they are part of
--   comms      conversation and message counts and last activity (no message
--              text), notifications, delivery problems (failed outbox rows,
--              push receipt errors, email fallbacks, push tokens), support
--              tickets / cases / requests
--   money      balances and the latest ledger rows (read-only)
--
-- A section whose read fails comes back as {"unavailable": true, "error": ...}
-- so the page says "couldn't check", never 0.
--
-- Warnings and their notices: since PR #1104 the console writes the
-- admin_warnings row, then send_system_notification('account_warning'); from
-- this change it also puts data.warningId on the notice. A notice is matched
-- by warningId, or, for older ones, the first account_warning notice to the
-- same person within 10 minutes after the warning. No match = "not sent"
-- (prod on 2026-12-11: 12 warnings, 0 notices).
--
-- Suspend / ban / restore: admin-profiles now returns its admin_action_log
-- row id and the console puts it on the notice as data.noticeRef, so each
-- status change on the Trust tab shows its notice's delivery the same way.
--
-- Delivery state reuses fn_admin_nudge_outcome (20261211130100, PR #1121):
-- apply that first.
--
-- Read-only. SECURITY DEFINER, admin_assert_role() first, pinned search_path,
-- no anon EXECUTE.
--
-- DOWN: DROP FUNCTION IF EXISTS public.admin_user_overview(uuid);
--       DROP FUNCTION IF EXISTS public.fn_admin_notice_delivery(uuid, text, text, timestamptz);
--   (supabase/rollbacks/{staging,production}/20261211140000_admin_user_overview.down.sql)

BEGIN;

-- ── Delivery of one account notice (warning, restriction, restore) ─────────
-- Finds the bell row and outbox row for a notice by data.<p_key> = p_ref, or
-- the first notice of that type to the person within 10 minutes after p_at,
-- and describes what happened to it. Internal: no API grant.
CREATE OR REPLACE FUNCTION public.fn_admin_notice_delivery(
  p_user_id uuid,
  p_type    text,
  p_ref     text,
  p_at      timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n  public.notifications%ROWTYPE;
  v_o  public.notifications_outbox%ROWTYPE;
  v_rc record;
  v_out jsonb;
BEGIN
  SELECT * INTO v_n
    FROM public.notifications n
   WHERE n.user_id = p_user_id AND n.type = p_type
     AND (n.data ->> 'warningId' = p_ref OR n.data ->> 'noticeRef' = p_ref)
   ORDER BY n.created_at LIMIT 1;
  IF v_n.id IS NULL THEN
    SELECT * INTO v_n
      FROM public.notifications n
     WHERE n.user_id = p_user_id AND n.type = p_type
       AND n.data ->> 'warningId' IS NULL AND n.data ->> 'noticeRef' IS NULL
       AND n.created_at >= p_at AND n.created_at < p_at + interval '10 minutes'
     ORDER BY n.created_at LIMIT 1;
  END IF;

  SELECT * INTO v_o
    FROM public.notifications_outbox o
   WHERE o.recipients @> jsonb_build_array(p_user_id)
     AND o.data ->> 'type' = p_type
     AND (o.data ->> 'warningId' = p_ref OR o.data ->> 'noticeRef' = p_ref)
   ORDER BY o.created_at LIMIT 1;
  IF v_o.id IS NULL AND v_n.id IS NOT NULL THEN
    SELECT * INTO v_o
      FROM public.notifications_outbox o
     WHERE o.recipients @> jsonb_build_array(p_user_id)
       AND o.data ->> 'type' = p_type
       AND o.created_at >= v_n.created_at - interval '5 seconds'
       AND o.created_at <  v_n.created_at + interval '1 minute'
     ORDER BY o.created_at LIMIT 1;
  END IF;

  v_out := public.fn_admin_nudge_outcome(v_n.id, v_o.id, p_user_id)
           || jsonb_build_object('notification_id', v_n.id, 'outbox_id', v_o.id,
                                 'notified_at', v_n.created_at);

  IF v_o.id IS NOT NULL THEN
    SELECT t.status, t.error_code, t.fallback_result
      INTO v_rc
      FROM public.push_receipt_tickets t
     WHERE t.outbox_id = v_o.id AND t.user_id = p_user_id
     ORDER BY (t.status = 'ok') ASC, t.created_at DESC
     LIMIT 1;
    v_out := v_out || jsonb_build_object(
      'push_receipt', v_rc.status,
      'push_receipt_error', v_rc.error_code,
      'email_fallback', COALESCE(v_rc.fallback_result,
        (SELECT 'queued' FROM public.notification_email_fallbacks f
          WHERE f.outbox_id = v_o.id AND f.user_id = p_user_id LIMIT 1)));
  END IF;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_admin_notice_delivery(uuid, text, text, timestamptz) FROM PUBLIC, anon, authenticated;

-- ── The overview ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_user_overview(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  p          public.profiles%ROWTYPE;
  v_now      timestamptz := now();
  v_auth     record;
  v_person   jsonb;
  v_risk     jsonb;
  v_poster   jsonb;
  v_helper   jsonb;
  v_earn     jsonb;
  v_trust    jsonb;
  v_comms    jsonb;
  v_money    jsonb;
  v_jobs     jsonb;
  v_disputes jsonb;
  v_posted   integer := 0;
  v_offers   integer := 0;
  v_hires    integer := 0;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO p FROM public.profiles WHERE id = p_user_id;
  IF p.id IS NULL THEN
    RETURN jsonb_build_object('found', false, 'user_id', p_user_id,
      'auth_account', EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_user_id));
  END IF;

  -- ── Person ──────────────────────────────────────────────────────────────
  BEGIN
    SELECT u.email_confirmed_at IS NOT NULL AS email_confirmed,
           COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin' AS is_admin_claim,
           u.banned_until, u.last_sign_in_at
      INTO v_auth
      FROM auth.users u WHERE u.id = p_user_id;

    SELECT count(*) INTO v_posted FROM public.bounties b
     WHERE b.poster_id = p_user_id OR (b.poster_id IS NULL AND b.user_id = p_user_id);
    SELECT count(*) INTO v_offers FROM public.bounty_requests r WHERE r.hunter_id = p_user_id;
    SELECT count(*) INTO v_hires  FROM public.bounties b WHERE b.accepted_by = p_user_id;

    v_person := jsonb_build_object(
      'id', p.id,
      'username', COALESCE(p.username, p.display_name, p.full_name),
      'display_name', COALESCE(p.display_name, p.full_name),
      'email', p.email,
      'avatar', p.avatar,
      'account_status', COALESCE(p.account_status, 'active'),
      'is_internal', COALESCE(p.is_internal, false),
      -- A person, not a job: deleted is its own class, never external.
      'class', CASE WHEN p.deleted_at IS NOT NULL THEN 'deleted'
                    WHEN COALESCE(p.is_internal, false) THEN 'internal'
                    ELSE 'external' END,
      'primary_role', p.primary_role,
      'roles', jsonb_build_object(
        'admin', COALESCE(v_auth.is_admin_claim, false),
        'poster', v_posted > 0,
        'helper', v_offers > 0 OR v_hires > 0),
      'created_at', p.created_at,
      'last_session_at', p.last_session_at,
      'last_sign_in_at', v_auth.last_sign_in_at,
      'banned_until', v_auth.banned_until,
      'deleted_at', p.deleted_at,
      'restriction', jsonb_build_object(
        'restricted', COALESCE(p.account_restricted, false),
        'reason', p.restriction_reason,
        'at', p.restricted_at),
      'id_check', jsonb_build_object(
        'stripe_identity_status', p.stripe_identity_status,
        'id_verification_status', p.id_verification_status,
        'id_rejection_reason', p.id_verification_rejection_reason,
        'id_submitted_at', p.id_submitted_at,
        'id_reviewed_at', p.id_reviewed_at,
        'verified_since', p.verified_since,
        'phone_verified', COALESCE(p.phone_verified, false),
        'age_verified', COALESCE(p.age_verified, false),
        'email_confirmed', COALESCE(v_auth.email_confirmed, false),
        'username', p.username, 'display_name', p.display_name,
        'avatar', p.avatar, 'about', p.about));
  EXCEPTION WHEN OTHERS THEN
    v_person := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Risk ────────────────────────────────────────────────────────────────
  BEGIN
    v_risk := jsonb_build_object(
      'risk_level', p.risk_level,
      'risk_score', p.risk_score,
      'cancellation_count', COALESCE(p.cancellation_count, 0),
      'radar', public.admin_user_radar_history(p_user_id));
  EXCEPTION WHEN OTHERS THEN
    v_risk := jsonb_build_object('risk_level', p.risk_level, 'risk_score', p.risk_score,
      'cancellation_count', COALESCE(p.cancellation_count, 0),
      'radar', jsonb_build_object('unavailable', true, 'error', SQLERRM));
  END;

  -- ── As poster ───────────────────────────────────────────────────────────
  BEGIN
    WITH mine AS (
      SELECT b.* FROM public.bounties b
       WHERE b.poster_id = p_user_id OR (b.poster_id IS NULL AND b.user_id = p_user_id)
    ), offers AS (
      SELECT r.* FROM public.bounty_requests r JOIN mine m ON m.id = r.bounty_id
       WHERE r.hunter_id IS NOT NULL AND r.hunter_id <> p_user_id
    ), held AS (
      SELECT m.id,
             CASE WHEN public.fn_bounty_unsettled_escrow_reason(m.id) IS NULL THEN 0 ELSE
               COALESCE((SELECT GREATEST(0, f.escrow_amount - f.release_amount - f.refund_amount
                                 - COALESCE((SELECT sum(NULLIF(wt.metadata ->> 'platform_fee', '')::numeric)
                                               FROM public.wallet_transactions wt
                                              WHERE wt.bounty_id = m.id AND wt.type::text = 'release'
                                                AND wt.status::text = 'completed'), 0))
                           FROM public.admin_bounty_financial_state f WHERE f.bounty_id = m.id), 0)
               + COALESCE((SELECT sum(bp.amount) FROM public.bounty_payments bp
                            WHERE bp.bounty_id = m.id AND bp.status IN ('captured', 'authorized')
                              AND bp.stripe_refund_id IS NULL AND bp.stripe_transfer_id IS NULL), 0)
             END AS held
        FROM mine m
    )
    SELECT jsonb_build_object(
      'jobs', jsonb_build_object(
        'total', (SELECT count(*) FROM mine),
        'open', (SELECT count(*) FROM mine WHERE status::text = 'open'),
        'in_progress', (SELECT count(*) FROM mine WHERE status::text IN ('in_progress', 'cancellation_requested')),
        'completed', (SELECT count(*) FROM mine WHERE status::text = 'completed'),
        'cancelled', (SELECT count(*) FROM mine WHERE status::text IN ('cancelled', 'archived', 'expired')),
        'test', (SELECT count(*) FROM mine WHERE COALESCE(is_test, false)),
        'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'created_at' DESC) FROM (
            SELECT jsonb_build_object('id', m.id, 'title', m.title, 'status', m.status::text,
                     'amount', m.amount, 'is_for_honor', COALESCE(m.is_for_honor, false),
                     'created_at', m.created_at, 'accepted_by', m.accepted_by,
                     'offers', (SELECT count(*) FROM offers o WHERE o.bounty_id = m.id),
                     'pending_offers', (SELECT count(*) FROM offers o WHERE o.bounty_id = m.id AND o.status::text = 'pending')) x
              FROM mine m ORDER BY m.created_at DESC LIMIT 10) s), '[]'::jsonb)),
      'offers_received', jsonb_build_object(
        'total', (SELECT count(*) FROM offers),
        'pending', (SELECT count(*) FROM offers WHERE status::text = 'pending'),
        'accepted', (SELECT count(*) FROM offers WHERE status::text = 'accepted'),
        'declined_or_closed', (SELECT count(*) FROM offers WHERE status::text = 'rejected'),
        'oldest_pending_at', (SELECT min(created_at) FROM offers WHERE status::text = 'pending'),
        'oldest_pending_bounty_id', (SELECT bounty_id FROM offers WHERE status::text = 'pending'
                                      ORDER BY created_at LIMIT 1),
        'never_opened', (SELECT count(*) FROM offers WHERE status::text = 'pending' AND poster_interacted_at IS NULL)),
      'funding', jsonb_build_object(
        'v1_escrow_funded', COALESCE((SELECT sum(abs(t.amount)) FROM public.wallet_transactions t
                                        WHERE t.user_id = p_user_id AND t.type::text = 'escrow'
                                          AND t.status::text = 'completed'), 0),
        'v2_payments', (SELECT count(*) FROM public.bounty_payments bp JOIN mine m ON m.id = bp.bounty_id),
        'v2_captured', COALESCE((SELECT sum(bp.amount) FROM public.bounty_payments bp JOIN mine m ON m.id = bp.bounty_id
                                  WHERE bp.stripe_charge_id IS NOT NULL), 0),
        'v3_funded', COALESCE((SELECT sum(f.amount_cents) / 100.0 FROM public.bounty_v3_funding f JOIN mine m ON m.id = f.bounty_id
                                WHERE f.state NOT IN ('failed', 'canceled', 'cancelled', 'expired')), 0),
        'held_now', COALESCE((SELECT sum(held) FROM held), 0),
        'jobs_holding', (SELECT count(*) FROM held WHERE held > 0)))
      INTO v_poster;
  EXCEPTION WHEN OTHERS THEN
    v_poster := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── As helper ───────────────────────────────────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
      'offers', jsonb_build_object(
        'total', count(*),
        'pending', count(*) FILTER (WHERE r.status::text = 'pending'),
        'accepted', count(*) FILTER (WHERE r.status::text = 'accepted'),
        'declined', count(*) FILTER (WHERE r.status::text = 'rejected' AND r.rejection_source = 'poster'),
        'expired_or_closed', count(*) FILTER (WHERE r.status::text = 'rejected' AND r.rejection_source IS DISTINCT FROM 'poster'),
        'last_at', max(r.created_at),
        'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'offered_at' DESC) FROM (
            SELECT jsonb_build_object('id', r2.id, 'bounty_id', r2.bounty_id, 'title', b.title,
                     'status', r2.status::text, 'rejection_source', r2.rejection_source,
                     'offered_at', r2.created_at, 'hired', COALESCE(b.accepted_by = p_user_id, false)) x
              FROM public.bounty_requests r2 LEFT JOIN public.bounties b ON b.id = r2.bounty_id
             WHERE r2.hunter_id = p_user_id ORDER BY r2.created_at DESC LIMIT 10) s), '[]'::jsonb)),
      'hires', (SELECT jsonb_build_object(
          'total', count(*),
          'in_progress', count(*) FILTER (WHERE b.status::text IN ('in_progress', 'cancellation_requested')),
          'completed', count(*) FILTER (WHERE b.status::text = 'completed'),
          'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'created_at' DESC) FROM (
              SELECT jsonb_build_object('id', b2.id, 'title', b2.title, 'status', b2.status::text,
                       'amount', b2.amount, 'created_at', b2.created_at, 'poster_id', b2.poster_id) x
                FROM public.bounties b2 WHERE b2.accepted_by = p_user_id ORDER BY b2.created_at DESC LIMIT 10) s), '[]'::jsonb))
          FROM public.bounties b WHERE b.accepted_by = p_user_id),
      'submissions', (SELECT jsonb_build_object(
          'total', count(*),
          'pending', count(*) FILTER (WHERE s.status = 'pending'),
          'approved', count(*) FILTER (WHERE s.status = 'approved'),
          'revision_requested', count(*) FILTER (WHERE s.status = 'revision_requested'),
          'rejected', count(*) FILTER (WHERE s.status = 'rejected'),
          'last_at', max(s.submitted_at))
          FROM public.completion_submissions s WHERE s.hunter_id = p_user_id),
      'ratings', jsonb_build_object(
        'received', (SELECT count(*) FROM public.ratings rt WHERE rt.to_user_id = p_user_id AND rt.hidden_at IS NULL),
        'received_hidden', (SELECT count(*) FROM public.ratings rt WHERE rt.to_user_id = p_user_id AND rt.hidden_at IS NOT NULL),
        'average', (SELECT round(avg(rt.rating), 2) FROM public.ratings rt WHERE rt.to_user_id = p_user_id AND rt.hidden_at IS NULL),
        'given', (SELECT count(*) FROM public.ratings rt WHERE rt.from_user_id = p_user_id),
        'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'created_at' DESC) FROM (
            SELECT jsonb_build_object('id', rt.id, 'bounty_id', rt.bounty_id, 'rating', rt.rating,
                     'comment', left(rt.comment, 280), 'from_user_id', rt.from_user_id,
                     'rater_role', rt.rater_role, 'created_at', rt.created_at, 'hidden', rt.hidden_at IS NOT NULL) x
              FROM public.ratings rt WHERE rt.to_user_id = p_user_id ORDER BY rt.created_at DESC LIMIT 5) s), '[]'::jsonb)),
      'withdrawals', (SELECT jsonb_build_object(
          'total', count(*),
          'completed', count(*) FILTER (WHERE t.status::text IN ('completed', 'manually_paid')),
          'completed_amount', COALESCE(sum(abs(t.amount)) FILTER (WHERE t.status::text IN ('completed', 'manually_paid')), 0),
          'pending', count(*) FILTER (WHERE t.status::text = 'pending'),
          'failed', count(*) FILTER (WHERE t.status::text = 'failed'),
          'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'created_at' DESC) FROM (
              SELECT jsonb_build_object('id', t2.id, 'amount', abs(t2.amount), 'status', t2.status::text,
                       'created_at', t2.created_at, 'payout_method', t2.payout_method,
                       'stripe_payout_status', t2.stripe_payout_status) x
                FROM public.wallet_transactions t2
               WHERE t2.user_id = p_user_id AND t2.type::text = 'withdrawal'
               ORDER BY t2.created_at DESC LIMIT 5) s), '[]'::jsonb))
          FROM public.wallet_transactions t WHERE t.user_id = p_user_id AND t.type::text = 'withdrawal'),
      'payout_cached', jsonb_build_object(
        'connect_account_id', p.stripe_connect_account_id,
        'payouts_enabled', COALESCE(p.stripe_connect_payouts_enabled, p.payouts_enabled),
        'details_submitted', p.details_submitted,
        'payout_failed_at', p.payout_failed_at,
        'payout_failure_code', p.payout_failure_code))
      INTO v_helper
      FROM public.bounty_requests r WHERE r.hunter_id = p_user_id;
  EXCEPTION WHEN OTHERS THEN
    v_helper := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Earnings: one row per release, credited to bounties.accepted_by ──────
  -- Same rule as admin_user_stats (20261208073519). total is null when any
  -- release has no recorded amount, so the page never shows a made-up sum.
  BEGIN
    WITH wallet_releases AS (
      SELECT t.id, t.bounty_id, COALESCE(b.accepted_by, t.user_id) AS helper_id,
             abs(t.amount) AS net, NULLIF(t.metadata ->> 'platform_fee', '')::numeric AS fee,
             COALESCE(t.completed_at, t.created_at) AS at
        FROM public.wallet_transactions t
        LEFT JOIN public.bounties b ON b.id = t.bounty_id
       WHERE t.type::text = 'release' AND t.status::text = 'completed'
    ), rel AS (
      SELECT 'v1'::text AS rail, w.id::text AS ref, w.bounty_id, w.net, w.fee, w.at
        FROM wallet_releases w WHERE w.helper_id = p_user_id
      UNION ALL
      SELECT 'v2', bp.id::text, bp.bounty_id, bp.amount - bp.platform_fee_amount, bp.platform_fee_amount, bp.updated_at
        FROM public.bounty_payments bp LEFT JOIN public.bounties b ON b.id = bp.bounty_id
       WHERE COALESCE(b.accepted_by, bp.hunter_id) = p_user_id
         AND bp.stripe_transfer_id IS NOT NULL AND bp.status IN ('release_pending', 'released')
         AND NOT EXISTS (SELECT 1 FROM wallet_releases w WHERE w.bounty_id = bp.bounty_id)
      UNION ALL
      SELECT 'v3', f.bounty_id::text, f.bounty_id, f.hunter_amount_cents / 100.0, NULL::numeric, f.updated_at
        FROM public.bounty_v3_funding f LEFT JOIN public.bounties b ON b.id = f.bounty_id
       WHERE COALESCE(b.accepted_by, f.hunter_id) = p_user_id
         AND f.stripe_transfer_id IS NOT NULL AND f.state IN ('capturing', 'released')
         AND NOT EXISTS (SELECT 1 FROM wallet_releases w WHERE w.bounty_id = f.bounty_id)
    )
    SELECT jsonb_build_object(
      'total', CASE WHEN count(*) = count(rel.net) THEN COALESCE(sum(rel.net), 0) END,
      'count', count(*),
      'missing_amounts', count(*) - count(rel.net),
      'releases', COALESCE(jsonb_agg(jsonb_build_object(
          'rail', rel.rail, 'ref', rel.ref, 'bounty_id', rel.bounty_id,
          'title', (SELECT b.title FROM public.bounties b WHERE b.id = rel.bounty_id),
          'net', rel.net, 'fee', rel.fee, 'at', rel.at) ORDER BY rel.at DESC), '[]'::jsonb))
      INTO v_earn FROM rel;
  EXCEPTION WHEN OTHERS THEN
    v_earn := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Jobs that can be nudged (open/in progress, either side) ─────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(x ORDER BY x ->> 'created_at' DESC), '[]'::jsonb) INTO v_jobs FROM (
      SELECT jsonb_build_object('bounty_id', b.id, 'title', b.title, 'status', b.status::text,
               'role', CASE WHEN b.accepted_by = p_user_id THEN 'helper' ELSE 'poster' END,
               'created_at', b.created_at) x
        FROM public.bounties b
       WHERE b.status::text IN ('open', 'in_progress', 'cancellation_requested')
         AND (b.poster_id = p_user_id OR b.accepted_by = p_user_id)
       ORDER BY b.created_at DESC LIMIT 20) s;
  EXCEPTION WHEN OTHERS THEN
    v_jobs := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Trust ───────────────────────────────────────────────────────────────
  BEGIN
    WITH against AS (
      SELECT r.*, 'profile'::text AS about_kind FROM public.reports r
       WHERE r.content_type = 'profile' AND r.content_id = p_user_id
      UNION ALL
      SELECT r.*, 'job' FROM public.reports r
       WHERE r.content_type = 'bounty'
         AND r.content_id IN (SELECT b.id FROM public.bounties b WHERE b.poster_id = p_user_id)
      UNION ALL
      SELECT r.*, 'message' FROM public.reports r
       WHERE r.content_type = 'message'
         AND r.content_id IN (SELECT m.id FROM public.messages m WHERE m.sender_id = p_user_id)
    )
    SELECT jsonb_build_object(
      'reports_against', jsonb_build_object(
        'total', (SELECT count(*) FROM against),
        'open', (SELECT count(*) FROM against WHERE COALESCE(status, 'pending') IN ('pending', 'open', 'reviewing')),
        'recent', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', a.id, 'about', a.about_kind, 'content_id', a.content_id, 'reason', a.reason,
            'details', left(a.details, 280), 'status', a.status, 'reporter_id', a.reporter_id,
            'created_at', a.created_at, 'reviewed_at', a.reviewed_at) ORDER BY a.created_at DESC)
            FROM (SELECT * FROM against ORDER BY created_at DESC LIMIT 10) a), '[]'::jsonb)),
      'reports_filed', jsonb_build_object(
        'total', (SELECT count(*) FROM public.reports r WHERE r.reporter_id = p_user_id),
        'recent', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', r.id, 'about', r.content_type, 'content_id', r.content_id, 'reason', r.reason,
            'status', r.status, 'created_at', r.created_at) ORDER BY r.created_at DESC)
            FROM (SELECT * FROM public.reports r0 WHERE r0.reporter_id = p_user_id
                   ORDER BY r0.created_at DESC LIMIT 5) r), '[]'::jsonb)),
      'warnings', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', w.id, 'violation_type', w.violation_type, 'message', w.message,
          'bounty_id', w.bounty_id, 'admin_id', w.admin_id,
          'admin_name', (SELECT COALESCE(a.username, a.display_name) FROM public.profiles a WHERE a.id = w.admin_id),
          'created_at', w.created_at, 'read_in_app', COALESCE(w.is_read, false),
          'delivery', public.fn_admin_notice_delivery(p_user_id, 'account_warning', w.id::text, w.created_at))
          ORDER BY w.created_at DESC)
          FROM public.admin_warnings w WHERE w.user_id = p_user_id), '[]'::jsonb),
      'blocks', jsonb_build_object(
        'by_them', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'user_id', bu.blocked_id,
            'username', (SELECT COALESCE(x.username, x.display_name) FROM public.profiles x WHERE x.id = bu.blocked_id),
            'created_at', bu.created_at) ORDER BY bu.created_at DESC)
            FROM public.blocked_users bu WHERE bu.blocker_id = p_user_id), '[]'::jsonb),
        'of_them', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'user_id', bu.blocker_id,
            'username', (SELECT COALESCE(x.username, x.display_name) FROM public.profiles x WHERE x.id = bu.blocker_id),
            'created_at', bu.created_at) ORDER BY bu.created_at DESC)
            FROM public.blocked_users bu WHERE bu.blocked_id = p_user_id), '[]'::jsonb)),
      'admin_actions', jsonb_build_object(
        'total', (SELECT count(*) FROM public.admin_action_log l WHERE l.target_user_id = p_user_id),
        'recent', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', l.id, 'action_type', l.action_type, 'reason', l.reason, 'result', l.result,
            'amount', l.amount, 'bounty_id', l.target_bounty_id,
            'admin_id', l.admin_user_id,
            'admin_name', (SELECT COALESCE(a.username, a.display_name) FROM public.profiles a WHERE a.id = l.admin_user_id),
            'metadata', l.metadata, 'created_at', l.created_at,
            -- Suspend / ban send account_restricted, restore account_restored
            -- (data.noticeRef = this row's id since 20261211140000).
            'delivery', CASE
              WHEN l.action_type = 'account_status_change' AND l.result = 'success'
                   AND l.metadata ->> 'new_status' IN ('suspended', 'banned')
                THEN public.fn_admin_notice_delivery(p_user_id, 'account_restricted', l.id::text, l.created_at)
              WHEN l.action_type = 'account_status_change' AND l.result = 'success'
                   AND l.metadata ->> 'new_status' = 'active'
                THEN public.fn_admin_notice_delivery(p_user_id, 'account_restored', l.id::text, l.created_at)
            END) ORDER BY l.created_at DESC)
            FROM (SELECT * FROM public.admin_action_log l0 WHERE l0.target_user_id = p_user_id
                   ORDER BY l0.created_at DESC LIMIT 20) l), '[]'::jsonb)),
      'moderation_on_their_jobs', (SELECT count(*) FROM public.bounty_moderation bm
                                    JOIN public.bounties b ON b.id = bm.bounty_id
                                   WHERE b.poster_id = p_user_id))
      INTO v_trust;
  EXCEPTION WHEN OTHERS THEN
    v_trust := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Disputes they are part of ────────────────────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
      'total', count(*),
      'open', count(*) FILTER (WHERE d.status NOT LIKE 'resolved%' AND d.status NOT IN ('closed', 'cancelled')),
      'recent', COALESCE(jsonb_agg(jsonb_build_object(
          'id', d.id, 'bounty_id', d.bounty_id, 'status', d.status,
          'opened_by_them', d.initiator_id = p_user_id, 'created_at', d.created_at)
          ORDER BY d.created_at DESC) FILTER (WHERE d.id IS NOT NULL), '[]'::jsonb))
      INTO v_disputes
      FROM public.bounty_disputes d
     WHERE d.initiator_id = p_user_id OR d.respondent_id = p_user_id
        OR d.bounty_id IN (SELECT b.id FROM public.bounties b
                            WHERE b.poster_id = p_user_id OR b.accepted_by = p_user_id);
  EXCEPTION WHEN OTHERS THEN
    v_disputes := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Comms (metadata only, no message text) ─────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
      'conversations', (SELECT count(DISTINCT cp.conversation_id) FROM public.conversation_participants cp
                         WHERE cp.user_id = p_user_id AND cp.deleted_at IS NULL),
      'messages_sent', (SELECT count(*) FROM public.messages m
                         WHERE m.sender_id = p_user_id AND m.message_type::text <> 'system'),
      'last_message_at', (SELECT max(m.created_at) FROM public.messages m
                           WHERE m.sender_id = p_user_id AND m.message_type::text <> 'system'),
      'notifications', (SELECT jsonb_build_object('total', count(*), 'unread', count(*) FILTER (WHERE NOT n.read),
                                                  'last_at', max(n.created_at))
                          FROM public.notifications n WHERE n.user_id = p_user_id),
      'push_tokens', (SELECT jsonb_build_object('total', count(*), 'enabled', count(*) FILTER (WHERE COALESCE(t.enabled, true)),
                                                'last_updated_at', max(t.updated_at))
                        FROM public.push_tokens t WHERE t.user_id = p_user_id),
      'delivery_problems', jsonb_build_object(
        'failed_outbox_30d', (SELECT count(*) FROM public.notifications_outbox o
                               WHERE o.recipients @> jsonb_build_array(p_user_id)
                                 AND o.status = 'failed' AND o.created_at > v_now - interval '30 days'),
        'push_errors_30d', (SELECT count(*) FROM public.push_receipt_tickets t
                             WHERE t.user_id = p_user_id AND t.status NOT IN ('ok', 'pending')
                               AND t.created_at > v_now - interval '30 days'),
        'email_fallbacks_30d', (SELECT count(*) FROM public.notification_email_fallbacks f
                                 WHERE f.user_id = p_user_id AND f.created_at > v_now - interval '30 days'),
        'recent', COALESCE((SELECT jsonb_agg(x ORDER BY x ->> 'at' DESC) FROM (
            SELECT jsonb_build_object('kind', 'push_receipt', 'type', t.notification_type,
                     'status', t.status, 'error', COALESCE(t.error_code, left(t.error_message, 160)),
                     'fallback', t.fallback_result, 'at', t.created_at) x
              FROM public.push_receipt_tickets t
             WHERE t.user_id = p_user_id AND t.status NOT IN ('ok', 'pending')
            UNION ALL
            SELECT jsonb_build_object('kind', 'outbox_failed', 'type', o.data ->> 'type',
                     'status', o.status, 'error', left(o.last_error, 160), 'at', o.created_at)
              FROM public.notifications_outbox o
             WHERE o.recipients @> jsonb_build_array(p_user_id) AND o.status = 'failed'
            ORDER BY 1 LIMIT 10) s), '[]'::jsonb)),
      'support', jsonb_build_object(
        'tickets', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', st.id, 'status', st.status, 'channel', st.channel, 'entry_point', st.entry_point,
            'bounty_id', st.bounty_id, 'created_at', st.created_at,
            'last_customer_message_at', st.last_customer_message_at,
            'last_team_reply_at', st.last_team_reply_at) ORDER BY st.created_at DESC)
            FROM (SELECT * FROM public.support_tickets s0 WHERE s0.user_id = p_user_id
                   ORDER BY s0.created_at DESC LIMIT 10) st), '[]'::jsonb),
        'cases', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', sc.id, 'status', sc.status, 'kind', sc.kind, 'summary', left(sc.summary, 200),
            'bounty_id', sc.bounty_id, 'created_at', sc.created_at, 'resolved_at', sc.resolved_at)
            ORDER BY sc.created_at DESC)
            FROM (SELECT * FROM public.support_cases c0 WHERE c0.poster_id = p_user_id
                   ORDER BY c0.created_at DESC LIMIT 10) sc), '[]'::jsonb),
        'email_requests', (SELECT count(*) FROM public.support_requests sr WHERE sr.user_id = p_user_id)))
      INTO v_comms;
  EXCEPTION WHEN OTHERS THEN
    v_comms := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Money (read-only) ───────────────────────────────────────────────────
  BEGIN
    SELECT jsonb_build_object(
      'balance', COALESCE(p.balance, 0),
      'withdrawable_balance', p.withdrawable_balance,
      'balance_on_hold', COALESCE(p.balance_on_hold, 0),
      'balance_frozen', COALESCE(p.balance_frozen, false),
      'spent', COALESCE((SELECT sum(abs(t.amount)) FROM public.wallet_transactions t
                          WHERE t.user_id = p_user_id AND t.type::text = 'escrow' AND t.status::text = 'completed'), 0),
      'transaction_count', (SELECT count(*) FROM public.wallet_transactions t WHERE t.user_id = p_user_id),
      'adjustments', (SELECT count(*) FROM public.admin_action_log l
                       WHERE l.target_user_id = p_user_id AND l.action_type = 'manual_balance_adjustment'),
      'recent', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', t.id, 'type', t.type::text, 'amount', t.amount, 'status', t.status::text,
          'bounty_id', t.bounty_id, 'description', left(t.description, 160),
          'platform_fee', NULLIF(t.metadata ->> 'platform_fee', '')::numeric,
          'created_at', t.created_at) ORDER BY t.created_at DESC)
          FROM (SELECT * FROM public.wallet_transactions t0 WHERE t0.user_id = p_user_id
                 ORDER BY t0.created_at DESC LIMIT 15) t), '[]'::jsonb))
      INTO v_money;
  EXCEPTION WHEN OTHERS THEN
    v_money := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  RETURN jsonb_build_object(
    'found', true,
    'generated_at', v_now,
    'person', v_person,
    'risk', v_risk,
    'poster', v_poster,
    'helper', v_helper,
    'earnings', v_earn,
    'nudgeable_jobs', v_jobs,
    'trust', v_trust,
    'disputes', v_disputes,
    'comms', v_comms,
    'money', v_money);
END;
$$;

COMMENT ON FUNCTION public.admin_user_overview(uuid) IS
  'Admin user page (UX-08): person, risk, as poster, as helper, earnings by release, trust (reports, warnings with delivery, blocks, admin actions), disputes, comms metadata, money. Failed sections say so. Read-only, admin-gated. See 20261211140000.';

REVOKE ALL ON FUNCTION public.admin_user_overview(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_user_overview(uuid) TO authenticated, service_role;

COMMIT;
