-- Verified release (Admin Operations Audit 2026-12-01, FIN-05).
--
-- What was wrong: the console could never call a release verified. On prod
-- (read 2026-12-11) 55 bounties were released_unverified, 0 verified, and 52
-- "completed_without_stripe_confirmation" (high) findings could never clear:
--   * v1 releases are an internal wallet credit. There is no Stripe object to
--     confirm them, so a webhook was demanded that can never come.
--   * "Stripe confirmed" counted FUNDING webhooks (payment_intent.succeeded,
--     charge.succeeded, ...) as proof that money was released.
--   * verified_gmv was therefore always $0.
--
-- One definition of release proof, used everywhere (fn_bounty_release_proof):
--   v1 (wallet)   'wallet_release'  : a completed wallet_transactions 'release' row.
--                                     The internal credit IS the settlement.
--   v2 (bounty_payments) 'stripe_transfer' : status = 'released' with a
--                                     stripe_transfer_id. Only the
--                                     transfer.created webhook (reversed=false)
--                                     sets 'released'; transfer.reversed moves
--                                     the row to 'failed', so it stops counting.
--                                     release_pending + transfer id (API 200, no
--                                     webhook yet) does NOT count.
--   v3 (bounty_v3_funding) 'stripe_transfer' : state = 'released' with a
--                                     transfer id (same webhook rule).
--   A bounty's architecture is decided by which rows it has: a bounty_payments
--   row that took money (not pending_payment/canceled/failed-without-charge)
--   makes it v2, so a stray wallet release row on a v2 job never counts.
--   Honor jobs have no release; callers treat them separately.
--
-- "Helper cashed out" is tracked separately (helper_cashed_out on the view):
-- v1 only, true when the helper has a withdrawal with stripe_payout_status =
-- 'paid' created after this release; NULL when there is no v1 release (v2/v3
-- payouts happen on the helper's Connect account and are not tracked).
--
-- Changed objects (bodies taken from the live definitions on 2026-12-11;
-- staging and prod were logic-identical, see the PR):
--   admin_bounty_financial_state  stripe_confirmed = Stripe release transfer
--                                 only; financial_status follows proof; three
--                                 new columns at the end.
--   admin_financial_anomalies     completed_release_unproven replaces
--                                 completed_without_stripe_confirmation;
--                                 new release_transfer_reversed (critical).
--   fn_admin_bounty_facts         paid = release proof (v3 now counts; a v2
--                                 transfer that is not confirmed or was
--                                 reversed no longer does).
--   admin_overview                gmv_stripe_confirmed / unconfirmed_completions
--   admin_marketplace_overview    verified_gmv(_lifetime) / unverified_completions
--                                 now use release_verified. Key names are kept
--                                 so shipped admin clients keep reading them.
--
-- Read-only on money. Every admin_* function keeps admin_assert_role() first.
--
-- Down: supabase/rollbacks/{staging,production}/20261211200000_release_proof.down.sql

BEGIN;

-- ── fn_bounty_release_proof ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_bounty_release_proof(p_bounty_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  SELECT CASE
    -- v2: the bounty's money went through bounty_payments.
    WHEN EXISTS (
           SELECT 1 FROM public.bounty_payments bp
            WHERE bp.bounty_id = p_bounty_id
              AND (bp.status NOT IN ('pending_payment', 'canceled', 'failed')
                   OR bp.stripe_charge_id IS NOT NULL
                   OR bp.stripe_transfer_id IS NOT NULL))
      THEN CASE WHEN EXISTS (
                  SELECT 1 FROM public.bounty_payments bp
                   WHERE bp.bounty_id = p_bounty_id
                     AND bp.status = 'released'
                     AND bp.stripe_transfer_id IS NOT NULL)
                THEN 'stripe_transfer' END
    -- v3: funding row.
    WHEN EXISTS (SELECT 1 FROM public.bounty_v3_funding f WHERE f.bounty_id = p_bounty_id)
      THEN CASE WHEN EXISTS (
                  SELECT 1 FROM public.bounty_v3_funding f
                   WHERE f.bounty_id = p_bounty_id
                     AND f.state = 'released'
                     AND f.stripe_transfer_id IS NOT NULL)
                THEN 'stripe_transfer' END
    -- v1: the completed wallet release row is the settlement.
    WHEN EXISTS (
           SELECT 1 FROM public.wallet_transactions w
            WHERE w.bounty_id = p_bounty_id
              AND w.type::text = 'release'
              AND w.status::text = 'completed')
      THEN 'wallet_release'
    ELSE NULL
  END;
$function$;

COMMENT ON FUNCTION public.fn_bounty_release_proof(uuid) IS
  'Internal. How a bounty''s release is proven: wallet_release (v1 completed release row), stripe_transfer (v2/v3 transfer confirmed by transfer.created and not reversed), or NULL. FIN-05, 20261211200000.';

REVOKE ALL ON FUNCTION public.fn_bounty_release_proof(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_bounty_release_proof(uuid) TO service_role;


-- ── admin_bounty_financial_state ────────────────────────────────────────
-- Same columns in the same order, plus release_proof, release_verified and
-- helper_cashed_out at the end. Changed: stripe_confirmed now means "Stripe
-- confirmed a release transfer" (it used to be true for any funding webhook),
-- and financial_status = 'released_verified' follows release proof.
CREATE OR REPLACE VIEW public.admin_bounty_financial_state AS
SELECT b.id AS bounty_id,
    b.status::text AS marketplace_status,
    COALESCE(b.poster_id, b.user_id) AS poster_id,
    b.accepted_by AS hunter_id,
    b.amount,
    COALESCE(b.is_for_honor, false) AS is_for_honor,
    b.created_at,
    b.completed_at,
    COALESCE(w.escrow_amount, 0::numeric) AS escrow_amount,
    COALESCE(w.release_amount, 0::numeric) AS release_amount,
    COALESCE(w.refund_amount, 0::numeric) AS refund_amount,
    COALESCE(w.pending_count, 0::bigint) AS pending_ledger_count,
    COALESCE(p.payment_records, 0::bigint) AS payment_records,
    COALESCE(p.stripe_confirmed, false) AS payment_record_confirmed,
    COALESCE(e.webhook_events, 0::bigint) AS webhook_events,
    COALESCE(rp.proof = 'stripe_transfer'::text, false) AS stripe_confirmed,
        CASE
            WHEN h.reason IS NOT NULL AND b.status::text = 'completed'::text THEN 'release_pending'::text
            WHEN h.reason IS NOT NULL THEN 'escrow_held'::text
            WHEN COALESCE(b.is_for_honor, false) OR COALESCE(b.amount, 0::numeric) = 0::numeric THEN 'not_applicable'::text
            WHEN COALESCE(w.refund_amount, 0::numeric) > 0::numeric AND COALESCE(w.release_amount, 0::numeric) = 0::numeric THEN 'refunded'::text
            WHEN rp.proof IS NOT NULL THEN 'released_verified'::text
            WHEN COALESCE(w.release_amount, 0::numeric) > 0::numeric THEN 'released_unverified'::text
            WHEN COALESCE(w.escrow_amount, 0::numeric) > 0::numeric AND b.status::text = 'completed'::text THEN 'release_pending'::text
            WHEN COALESCE(w.escrow_amount, 0::numeric) > 0::numeric THEN 'escrow_held'::text
            WHEN b.status::text = 'completed'::text THEN 'completed_unfunded'::text
            ELSE 'unfunded'::text
        END AS financial_status,
    h.reason AS escrow_hold_reason,
    COALESCE(w.adjustment_count, 0::bigint) AS adjustment_count,
    COALESCE(w.adjustment_amount, 0::numeric) AS adjustment_amount,
    rp.proof AS release_proof,
    rp.proof IS NOT NULL AS release_verified,
    co.cashed_out AS helper_cashed_out
   FROM bounties b
     LEFT JOIN LATERAL ( SELECT sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'escrow'::text AND wt.status::text = 'completed'::text) AS escrow_amount,
            sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'release'::text AND wt.status::text = 'completed'::text) AS release_amount,
            sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'refund'::text AND wt.status::text = 'completed'::text) AS refund_amount,
            count(*) FILTER (WHERE wt.status::text = 'pending'::text) AS pending_count,
            count(*) FILTER (WHERE wt.type::text = 'admin_adjustment'::text AND wt.status::text = 'completed'::text) AS adjustment_count,
            sum(wt.amount) FILTER (WHERE wt.type::text = 'admin_adjustment'::text AND wt.status::text = 'completed'::text) AS adjustment_amount
           FROM wallet_transactions wt
          WHERE wt.bounty_id = b.id) w ON true
     LEFT JOIN LATERAL ( SELECT count(*) AS payment_records,
            bool_or(bp.stripe_charge_id IS NOT NULL OR bp.stripe_transfer_id IS NOT NULL) AS stripe_confirmed
           FROM bounty_payments bp
          WHERE bp.bounty_id = b.id) p ON true
     LEFT JOIN LATERAL ( SELECT count(*) AS webhook_events
           FROM bounty_events be
          WHERE be.bounty_id = b.id AND be.source = 'webhook'::text AND (be.event_type = ANY (ARRAY['stripe.payment_intent.succeeded'::text, 'stripe.charge.succeeded'::text, 'stripe.charge.captured'::text, 'stripe.transfer.created'::text, 'stripe.transfer.paid'::text, 'stripe.payout.paid'::text, 'stripe.checkout.session.completed'::text, 'stripe.checkout.session.async_payment_succeeded'::text]))) e ON true
     CROSS JOIN LATERAL ( SELECT fn_bounty_unsettled_escrow_reason(b.id) AS reason) h
     CROSS JOIN LATERAL ( SELECT fn_bounty_release_proof(b.id) AS proof) rp
     LEFT JOIN LATERAL ( SELECT EXISTS ( SELECT 1
                   FROM wallet_transactions wd
                  WHERE wd.user_id = rel.user_id AND wd.type::text = 'withdrawal'::text AND wd.stripe_payout_status = 'paid'::text AND wd.created_at >= rel.created_at) AS cashed_out
           FROM ( SELECT wr.user_id, min(wr.created_at) AS created_at
                   FROM wallet_transactions wr
                  WHERE wr.bounty_id = b.id AND wr.type::text = 'release'::text AND wr.status::text = 'completed'::text
                  GROUP BY wr.user_id
                 LIMIT 1) rel
          WHERE rp.proof = 'wallet_release'::text) co ON true;

COMMENT ON VIEW public.admin_bounty_financial_state IS
  'Per-bounty money state. release_verified / release_proof follow fn_bounty_release_proof() (FIN-05, 20261211200000); stripe_confirmed = a confirmed Stripe release transfer only.';

-- ── admin_financial_anomalies: completed_release_unproven replaces
--    completed_without_stripe_confirmation; release_transfer_reversed is new.
CREATE OR REPLACE FUNCTION public.admin_financial_anomalies(p_limit integer DEFAULT 200)
 RETURNS TABLE(anomaly_type text, severity text, entity_type text, entity_id text, bounty_id uuid, user_id uuid, amount numeric, detected_at timestamp with time zone, summary text, detail jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
BEGIN
  PERFORM public.admin_assert_role();

  RETURN QUERY
  WITH findings AS (
    SELECT 'completed_without_financial_record'::text AS anomaly_type,
           'critical'::text AS severity,
           'bounty'::text AS entity_type,
           f.bounty_id::text AS entity_id,
           f.bounty_id,
           f.poster_id AS user_id,
           f.amount,
           COALESCE(f.completed_at AT TIME ZONE 'UTC', f.created_at) AS detected_at,
           'Bounty is marked completed but no escrow, release or payment record exists.'::text AS summary,
           jsonb_build_object('marketplace_status', f.marketplace_status,
                              'financial_status', f.financial_status) AS detail
    FROM public.admin_bounty_financial_state f
    WHERE f.marketplace_status = 'completed'
      AND NOT f.is_for_honor
      AND COALESCE(f.amount, 0) > 0
      AND f.escrow_amount = 0 AND f.release_amount = 0 AND f.payment_records = 0

    UNION ALL
    -- FIN-05: proof is per architecture (fn_bounty_release_proof): a completed
    -- wallet release row for v1, a confirmed and unreversed Stripe transfer for
    -- v2/v3. A funding webhook is never release proof.
    SELECT 'completed_release_unproven', 'high', 'bounty',
           f.bounty_id::text, f.bounty_id, f.poster_id, f.amount,
           COALESCE(f.completed_at AT TIME ZONE 'UTC', f.created_at),
           'Bounty is completed but its release is not proven: no completed wallet release (v1) and no confirmed, unreversed Stripe transfer (v2/v3).',
           jsonb_build_object('financial_status', f.financial_status,
                              'release_amount', f.release_amount,
                              'escrow_amount', f.escrow_amount,
                              'payment_records', f.payment_records,
                              'escrow_hold_reason', f.escrow_hold_reason)
    FROM public.admin_bounty_financial_state f
    WHERE f.marketplace_status = 'completed'
      AND NOT f.is_for_honor
      AND COALESCE(f.amount, 0) > 0
      AND NOT f.release_verified
      AND (f.release_amount > 0 OR f.escrow_amount > 0 OR f.payment_records > 0)

    UNION ALL
    SELECT 'release_transfer_reversed', 'critical', 'bounty_payment',
           p.id::text, p.bounty_id, p.hunter_id, p.amount, p.updated_at,
           'Stripe reversed or failed the transfer that paid the helper (v2). The helper has not been paid for this job.',
           jsonb_build_object('status', p.status, 'stripe_transfer_id', p.stripe_transfer_id)
    FROM public.bounty_payments p
    WHERE p.status = 'failed'
      AND p.stripe_transfer_id IS NOT NULL

    UNION ALL
    SELECT 'release_transfer_reversed', 'critical', 'bounty_v3_funding',
           v3.bounty_id::text, v3.bounty_id, v3.hunter_id, v3.amount_cents / 100.0, v3.updated_at,
           'Stripe reversed the transfer that paid the helper (v3). The helper has not been paid for this job.',
           jsonb_build_object('state', v3.state, 'stripe_transfer_id', v3.stripe_transfer_id)
    FROM public.bounty_v3_funding v3
    WHERE v3.last_error_code = 'transfer_reversed'

    UNION ALL
    SELECT 'financial_record_without_bounty', 'critical', 'wallet_transaction',
           w.id::text, w.bounty_id, COALESCE(w.user_id, w.sender_id), ABS(w.amount), w.created_at,
           'Wallet transaction references a bounty id with no matching bounty row.',
           jsonb_build_object('type', w.type, 'status', w.status, 'orphan_bounty_id', w.bounty_id)
    FROM public.wallet_transactions w
    WHERE w.bounty_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.bounties b WHERE b.id = w.bounty_id)

    UNION ALL
    SELECT 'financial_record_without_bounty', 'critical', 'bounty_payment',
           p.id::text, p.bounty_id, p.poster_id, p.amount, p.created_at,
           'Bounty payment record references a bounty id with no matching bounty row.',
           jsonb_build_object('status', p.status, 'orphan_bounty_id', p.bounty_id)
    FROM public.bounty_payments p
    WHERE p.bounty_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.bounties b WHERE b.id = p.bounty_id)

    UNION ALL
    SELECT 'release_without_transfer', 'critical', 'wallet_transaction',
           w.id::text, w.bounty_id, COALESCE(w.receiver_id, w.user_id), ABS(w.amount),
           COALESCE(w.completed_at AT TIME ZONE 'UTC', w.created_at),
           'Escrow was released on a Stripe-native (v2) bounty but no transfer id was ever recorded.',
           jsonb_build_object('transaction_status', w.status,
                              'payment_architecture_version', b.payment_architecture_version)
    FROM public.wallet_transactions w
    JOIN public.bounties b ON b.id = w.bounty_id
    WHERE w.type::text = 'release'
      AND w.status::text = 'completed'
      AND w.stripe_transfer_id IS NULL
      AND (COALESCE(b.payment_architecture_version, 1) >= 2
           OR EXISTS (SELECT 1 FROM public.bounty_payments bp WHERE bp.bounty_id = b.id))

    UNION ALL
    SELECT 'payout_success_without_stripe_confirmation',
           CASE WHEN w.created_at >= now() - interval '90 days' THEN 'critical' ELSE 'medium' END,
           'wallet_transaction', w.id::text, NULL::uuid, w.user_id, ABS(w.amount),
           COALESCE(w.completed_at AT TIME ZONE 'UTC', w.created_at),
           'Withdrawal is marked completed but carries no Stripe payout id and no payout webhook.',
           jsonb_build_object('payout_method', w.payout_method,
                              'stripe_transfer_id', w.stripe_transfer_id,
                              'age_days', EXTRACT(day FROM now() - w.created_at)::int)
    FROM public.wallet_transactions w
    WHERE w.type::text = 'withdrawal'
      AND w.status::text = 'completed'
      AND w.stripe_payout_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.bounty_events e
        WHERE e.source = 'webhook'
          AND e.event_type IN ('stripe.payout.paid', 'stripe.transfer.paid')
          AND e.correlation_id IS NOT NULL
          AND e.correlation_id = w.stripe_transfer_id)

    UNION ALL
    SELECT 'stripe_payout_failure', 'critical', 'bounty_event',
           e.id::text, e.bounty_id, e.actor_id, e.amount, e.occurred_at,
           'Stripe reported a failed payout or transfer.',
           e.metadata
    FROM public.bounty_events e
    WHERE e.event_type IN ('stripe.payout.failed', 'stripe.transfer.failed', 'payout.failed')

    UNION ALL
    SELECT 'payout_pending_too_long', 'critical', 'wallet_transaction',
           w.id::text, NULL::uuid, w.user_id, ABS(w.amount), w.created_at,
           'Withdrawal has been pending for more than 72 hours.',
           jsonb_build_object('pending_hours', ROUND(EXTRACT(epoch FROM now() - w.created_at) / 3600.0)::int,
                              'stripe_transfer_id', w.stripe_transfer_id,
                              'stripe_payout_id', w.stripe_payout_id)
    FROM public.wallet_transactions w
    WHERE w.type::text = 'withdrawal'
      AND w.status::text = 'pending'
      AND w.created_at < now() - interval '72 hours'

    UNION ALL
    SELECT 'escrow_held_on_terminal_bounty', 'high', 'bounty',
           f.bounty_id::text, f.bounty_id, f.poster_id,
           f.escrow_amount - f.release_amount - f.refund_amount, f.created_at,
           'Bounty is cancelled/archived/deleted but escrow was never released or refunded.',
           jsonb_build_object('marketplace_status', f.marketplace_status,
                              'escrow_amount', f.escrow_amount,
                              'release_amount', f.release_amount,
                              'refund_amount', f.refund_amount)
    FROM public.admin_bounty_financial_state f
    WHERE f.marketplace_status IN ('cancelled', 'archived', 'deleted')
      AND f.escrow_amount - f.release_amount - f.refund_amount > 0

    UNION ALL
    SELECT 'escrow_amount_mismatch', 'high', 'bounty',
           f.bounty_id::text, f.bounty_id, f.poster_id, f.escrow_amount - f.amount, f.created_at,
           'Amount held in escrow does not match the bounty amount.',
           jsonb_build_object('bounty_amount', f.amount, 'escrow_amount', f.escrow_amount)
    FROM public.admin_bounty_financial_state f
    WHERE NOT f.is_for_honor
      AND f.escrow_amount > 0
      AND ABS(f.escrow_amount - COALESCE(f.amount, 0)) > 0.01

    UNION ALL
    SELECT 'webhook_processing_failure', 'critical', 'stripe_event',
           s.stripe_event_id, NULL::uuid, NULL::uuid, NULL::numeric, s.created_at,
           'Stripe webhook failed processing and was never retried successfully.',
           jsonb_build_object('event_type', s.event_type, 'retry_count', s.retry_count,
                              'last_error', s.last_error)
    FROM public.stripe_events s
    WHERE s.status = 'failed'

    UNION ALL
    SELECT 'webhook_unprocessed', 'high', 'stripe_event',
           s.stripe_event_id, NULL::uuid, NULL::uuid, NULL::numeric, s.created_at,
           'Stripe webhook was received more than an hour ago and never finished processing.',
           jsonb_build_object('event_type', s.event_type, 'retry_count', s.retry_count)
    FROM public.stripe_events s
    WHERE COALESCE(s.processed, false) = false
      AND COALESCE(s.status, '') <> 'failed'
      AND s.created_at < now() - interval '1 hour'

    UNION ALL
    SELECT 'duplicate_financial_record', 'critical', 'wallet_transaction',
           w2.id::text, w2.bounty_id, COALESCE(w2.user_id, w2.sender_id), ABS(w2.amount), w2.created_at,
           'A second identical ledger row was written for the same bounty within 60 seconds.',
           jsonb_build_object('type', w2.type, 'duplicate_of', w1.id, 'amount', ABS(w2.amount))
    FROM public.wallet_transactions w1
    JOIN public.wallet_transactions w2
      ON w2.bounty_id = w1.bounty_id
     AND w2.type = w1.type
     AND w2.amount = w1.amount
     AND w2.id <> w1.id
     AND w2.created_at > w1.created_at
     AND w2.created_at <= w1.created_at + interval '60 seconds'
    WHERE w1.bounty_id IS NOT NULL
      AND w1.status::text = 'completed'
      AND w2.status::text = 'completed'
  )
  SELECT f.anomaly_type, f.severity, f.entity_type, f.entity_id, f.bounty_id, f.user_id,
         f.amount, f.detected_at, f.summary, f.detail
  FROM findings f
  ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
           f.detected_at DESC
  LIMIT v_limit;
END;
$function$;

-- ── fn_admin_bounty_facts: paid = release proof ─────────────────────────
CREATE OR REPLACE FUNCTION public.fn_admin_bounty_facts()
 RETURNS TABLE(bounty_id uuid, created_at timestamp with time zone, status text, cls text, removed boolean, honor boolean, has_offer boolean, hired boolean, hired_at timestamp with time zone, submitted boolean, approved boolean, approved_at timestamp with time zone, paid boolean, verified boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH f AS (
    SELECT
      b.id,
      b.created_at,
      b.status::text AS status,
      c.cls,
      EXISTS (SELECT 1 FROM public.bounty_moderation m
               WHERE m.bounty_id = b.id
                 AND (m.state IN ('removed', 'hidden') OR m.resolution = 'suspicious_confirmed')) AS removed,
      (COALESCE(b.is_for_honor, false) OR COALESCE(b.amount, 0) = 0) AS honor,
      (EXISTS (SELECT 1 FROM public.bounty_requests r WHERE r.bounty_id = b.id)
        OR EXISTS (SELECT 1 FROM public.bounty_events e
                    WHERE e.bounty_id = b.id AND e.event_type = 'application.submitted')) AS has_offer,
      (b.accepted_by IS NOT NULL AND b.accepted_by IS DISTINCT FROM b.poster_id) AS hired,
      COALESCE(
        (SELECT min(r.accepted_at AT TIME ZONE 'UTC') FROM public.bounty_requests r
          WHERE r.bounty_id = b.id AND r.status::text = 'accepted'),
        (SELECT min(e.occurred_at) FROM public.bounty_events e
          WHERE e.bounty_id = b.id AND e.event_type = 'bounty.accepted')
      ) AS hired_ts,
      (EXISTS (SELECT 1 FROM public.completion_submissions cs WHERE cs.bounty_id = b.id)
        OR EXISTS (SELECT 1 FROM public.bounty_events e
                    WHERE e.bounty_id = b.id AND e.event_type = 'completion.submitted')) AS submitted,
      (EXISTS (SELECT 1 FROM public.completion_submissions cs
                WHERE cs.bounty_id = b.id AND cs.status = 'approved')
        OR EXISTS (SELECT 1 FROM public.bounty_events e
                    WHERE e.bounty_id = b.id AND e.event_type = 'completion.approved'
                      AND e.source <> 'inferred')) AS approved,
      COALESCE(
        (SELECT min(cs.reviewed_at) FROM public.completion_submissions cs
          WHERE cs.bounty_id = b.id AND cs.status = 'approved'),
        (SELECT min(e.occurred_at) FROM public.bounty_events e
          WHERE e.bounty_id = b.id AND e.event_type = 'completion.approved' AND e.source <> 'inferred'),
        b.completed_at AT TIME ZONE 'UTC'
      ) AS approved_ts,
      -- FIN-05: one definition of "money was released" (20261211200000).
      (public.fn_bounty_release_proof(b.id) IS NOT NULL) AS paid
    FROM public.bounties b
    JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
  )
  SELECT f.id, f.created_at, f.status, f.cls, f.removed, f.honor, f.has_offer,
         f.hired, CASE WHEN f.hired THEN f.hired_ts END,
         f.submitted, f.approved, CASE WHEN f.approved THEN f.approved_ts END,
         f.paid,
         (f.hired AND f.approved AND (f.paid OR f.honor))
    FROM f;
$function$;

-- ── admin_overview: gmv_stripe_confirmed / unconfirmed_completions now
--    count proven releases (key names kept for shipped clients).
CREATE OR REPLACE FUNCTION public.admin_overview(p_from timestamp with time zone DEFAULT NULL::timestamp with time zone, p_to timestamp with time zone DEFAULT NULL::timestamp with time zone, p_class text DEFAULT 'external'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_to      timestamptz := COALESCE(p_to, now());
  v_from    timestamptz := COALESCE(p_from, COALESCE(p_to, now()) - interval '30 days');
  v_class   text        := COALESCE(p_class, 'external');
  v_sources jsonb := '{}'::jsonb;
  v_metrics jsonb := '{}'::jsonb;
  v_by      jsonb;
  v_n       numeric;
  v_n2      numeric;
  v_parts   record;
BEGIN
  PERFORM public.admin_assert_role();

  IF v_class NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'p_class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;
  IF v_from >= v_to THEN
    RAISE EXCEPTION 'p_from must be before p_to' USING ERRCODE = '22023';
  END IF;

  -- ── bounties: posted in window, removed by moderation, live now ────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
      FROM (
        SELECT f.cls,
               count(*) FILTER (WHERE f.created_at >= v_from AND f.created_at < v_to) AS published,
               count(*) FILTER (WHERE f.created_at >= v_from AND f.created_at < v_to AND f.removed) AS removed_by_moderation,
               count(*) FILTER (WHERE f.status = 'open' AND NOT f.removed) AS open_now,
               count(*) FILTER (WHERE f.status = 'in_progress' AND NOT f.removed) AS in_progress_now
          FROM public.fn_admin_bounty_facts() f
         GROUP BY f.cls
      ) s;
    v_metrics := v_metrics || public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['published', 'removed_by_moderation', 'open_now', 'in_progress_now']);
    v_sources := v_sources || jsonb_build_object('bounties', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('bounties', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── offers: sent in window; waiting on a poster now ───────────────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
      FROM (
        SELECT f.cls,
               count(*) FILTER (WHERE r.created_at >= v_from AND r.created_at < v_to) AS offers,
               count(*) FILTER (WHERE r.status::text = 'pending' AND f.status = 'open' AND NOT f.removed) AS offers_waiting,
               count(*) FILTER (WHERE r.status::text = 'pending' AND f.status = 'open' AND NOT f.removed
                                  AND r.poster_interacted_at IS NULL
                                  AND r.created_at < now() - interval '24 hours') AS offers_unopened_24h
          FROM public.bounty_requests r
          JOIN public.fn_admin_bounty_facts() f ON f.bounty_id = r.bounty_id
         GROUP BY f.cls
      ) s;
    v_metrics := v_metrics || public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['offers', 'offers_waiting', 'offers_unopened_24h']);
    v_sources := v_sources || jsonb_build_object('offers', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('offers', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── completions: hires and verified completions in window ─────────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
      FROM (
        SELECT f.cls,
               count(*) FILTER (WHERE f.hired_at >= v_from AND f.hired_at < v_to) AS hires,
               count(*) FILTER (WHERE f.verified AND f.approved_at >= v_from AND f.approved_at < v_to) AS verified_completions,
               count(*) FILTER (WHERE f.status = 'completed' AND NOT f.verified) AS completed_not_verified
          FROM public.fn_admin_bounty_facts() f
         GROUP BY f.cls
      ) s;
    v_metrics := v_metrics || public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['hires', 'verified_completions', 'completed_not_verified']);
    v_sources := v_sources || jsonb_build_object('completions', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('completions', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── people: first-ever post / first-ever offer in window ──────────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
      FROM (
        SELECT CASE WHEN p.id IS NULL THEN 'unknown'
                    WHEN COALESCE(p.is_internal, false) THEN 'internal'
                    ELSE 'external' END AS cls,
               count(*) FILTER (WHERE a.kind = 'bounty.posted') AS new_posters,
               count(*) FILTER (WHERE a.kind = 'application.submitted') AS new_helpers
          FROM (
            SELECT e.actor_id, e.event_type AS kind, min(e.occurred_at) AS first_at
              FROM public.bounty_events e
             WHERE e.event_type IN ('bounty.posted', 'application.submitted') AND e.actor_id IS NOT NULL
             GROUP BY e.actor_id, e.event_type
          ) a
          LEFT JOIN public.profiles p ON p.id = a.actor_id
         WHERE a.first_at >= v_from AND a.first_at < v_to
         GROUP BY 1
      ) s;
    v_metrics := v_metrics || public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['new_posters', 'new_helpers']);
    v_sources := v_sources || jsonb_build_object('people', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('people', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── held money (now): the one definition, fn_admin_held_money() ───────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, jsonb_build_object('held', s)), '{}'::jsonb) INTO v_by
      FROM (SELECT h.cls, sum(h.held) AS s FROM public.fn_admin_held_money() h GROUP BY h.cls) x;
    SELECT COALESCE(sum(h.v1), 0) AS v1, COALESCE(sum(h.v2), 0) AS v2, COALESCE(sum(h.v3), 0) AS v3,
           count(*) FILTER (WHERE h.held > 0) AS bounties
      INTO v_parts
      FROM public.fn_admin_held_money() h
     WHERE v_class = 'all' OR h.cls = v_class;
    v_metrics := v_metrics || jsonb_build_object('held',
      (public.fn_admin_pivot_by_class(v_by, v_class, ARRAY['held']) -> 'held')
      || jsonb_build_object('v1', v_parts.v1, 'v2', v_parts.v2, 'v3', v_parts.v3, 'bounties', v_parts.bounties));
    v_sources := v_sources || jsonb_build_object('held_money', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('held_money', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── GMV: marked completed vs Stripe-confirmed, in window ──────────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
      FROM (
        SELECT c.cls,
               COALESCE(sum(fs.amount) FILTER (
                 WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_from
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) <  v_to), 0) AS gmv_marked_completed,
               COALESCE(sum(fs.amount) FILTER (
                 WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor AND fs.release_verified
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_from
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) <  v_to), 0) AS gmv_stripe_confirmed,
               count(*) FILTER (WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor
                                  AND NOT fs.release_verified) AS unconfirmed_completions
          FROM public.admin_bounty_financial_state fs
          JOIN public.bounties b ON b.id = fs.bounty_id
          JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = fs.bounty_id
         GROUP BY c.cls
      ) s;
    v_metrics := v_metrics || public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['gmv_marked_completed', 'gmv_stripe_confirmed', 'unconfirmed_completions']);
    v_sources := v_sources || jsonb_build_object('gmv', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('gmv', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── Queues (now, all classes) ──────────────────────────────────────────
  BEGIN
    SELECT count(*) INTO v_n FROM public.bounty_disputes
     WHERE status::text IN ('open', 'pending', 'under_review', 'escalated');
    v_metrics := v_metrics || jsonb_build_object('open_disputes', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('disputes', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('disputes', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.reports WHERE status = 'pending';
    v_metrics := v_metrics || jsonb_build_object('pending_reports', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('reports', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('reports', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.bounty_moderation WHERE state IN ('flagged', 'under_review');
    v_metrics := v_metrics || jsonb_build_object('moderation_queue', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('moderation_queue', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('moderation_queue', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.moderation_alerts WHERE acknowledged_at IS NULL;
    v_metrics := v_metrics || jsonb_build_object('moderation_alerts', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('moderation_alerts', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('moderation_alerts', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    v_metrics := v_metrics || public.fn_admin_ops_alert_metrics();
    v_sources := v_sources || jsonb_build_object('ops_alerts', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('ops_alerts', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    -- Same rule as the admin-verifications-list edge function.
    SELECT count(*) INTO v_n FROM public.profiles WHERE id_verification_status = 'pending';
    v_metrics := v_metrics || jsonb_build_object('id_reviews', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('id_reviews', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('id_reviews', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.support_cases WHERE status <> 'resolved';
    v_metrics := v_metrics || jsonb_build_object('support_cases', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('support_cases', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('support_cases', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.trust_review_queue WHERE status <> 'resolved';
    v_metrics := v_metrics || jsonb_build_object('review_queue', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('review_queue', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('review_queue', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    v_metrics := v_metrics || public.fn_admin_reconciliation_metrics();
    v_sources := v_sources || jsonb_build_object('reconciliation', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('reconciliation', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.wallet_transactions
     WHERE type::text = 'withdrawal' AND status::text = 'pending';
    v_metrics := v_metrics || jsonb_build_object('pending_withdrawals', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('withdrawals', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('withdrawals', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT (SELECT count(*) FROM public.admin_suspicious_listings()),
           (SELECT count(*) FROM public.admin_suspicious_applications())
      INTO v_n, v_n2;
    v_metrics := v_metrics
      || jsonb_build_object('suspicious_listings', jsonb_build_object('value', v_n))
      || jsonb_build_object('suspicious_offers', jsonb_build_object('value', v_n2));
    v_sources := v_sources || jsonb_build_object('suspicious', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('suspicious', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  -- ── Failures in the window (all classes) ──────────────────────────────
  BEGIN
    SELECT count(*) INTO v_n FROM public.bounty_events
     WHERE event_type IN ('stripe.payment_intent.payment_failed', 'stripe.charge.failed')
       AND occurred_at >= v_from AND occurred_at < v_to;
    v_metrics := v_metrics || jsonb_build_object('payment_failures', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('payment_failures', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('payment_failures', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.bounty_events
     WHERE event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed')
       AND occurred_at >= v_from AND occurred_at < v_to;
    v_metrics := v_metrics || jsonb_build_object('payout_failures', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('payout_failures', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('payout_failures', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) INTO v_n FROM public.wallet_transactions
     WHERE type::text = 'withdrawal' AND status::text = 'failed'
       AND created_at >= v_from AND created_at < v_to;
    v_metrics := v_metrics || jsonb_build_object('failed_withdrawals', jsonb_build_object('value', v_n));
    v_sources := v_sources || jsonb_build_object('failed_withdrawals', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('failed_withdrawals', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  BEGIN
    SELECT count(*) FILTER (WHERE status = 'failed' AND created_at >= v_from AND created_at < v_to),
           count(*) FILTER (WHERE COALESCE(processed, false) = false AND created_at < now() - interval '1 hour')
      INTO v_n, v_n2
      FROM public.stripe_events;
    v_metrics := v_metrics
      || jsonb_build_object('webhook_failures', jsonb_build_object('value', v_n))
      || jsonb_build_object('webhook_backlog', jsonb_build_object('value', v_n2));
    v_sources := v_sources || jsonb_build_object('webhooks', jsonb_build_object('ok', true));
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('webhooks', jsonb_build_object('ok', false, 'error', SQLERRM));
  END;

  RETURN jsonb_build_object(
    'generated_at', now(),
    'window', jsonb_build_object('from', v_from, 'to', v_to),
    'class', v_class,
    'sources', v_sources,
    'metrics', v_metrics
  );
END;
$function$;

-- ── admin_marketplace_overview: verified_gmv* / unverified_completions ──
CREATE OR REPLACE FUNCTION public.admin_marketplace_overview(p_since timestamp with time zone DEFAULT (now() - '24:00:00'::interval))
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v jsonb;
  v_since timestamptz := COALESCE(p_since, now() - interval '24 hours');
BEGIN
  PERFORM public.admin_assert_role();

  SELECT jsonb_build_object(
    'since', v_since,
    'generated_at', now(),

    'new_bounties', (SELECT count(*) FROM public.bounties WHERE created_at >= v_since),
    'applications', (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'application.submitted' AND occurred_at >= v_since),
    'accepts',      (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'bounty.accepted' AND occurred_at >= v_since),
    'completions',  (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'bounty.completed' AND occurred_at >= v_since),

    'new_posters', (
      SELECT count(*) FROM (
        SELECT actor_id, min(occurred_at) AS first_at
        FROM public.bounty_events
        WHERE event_type = 'bounty.posted' AND actor_id IS NOT NULL
        GROUP BY actor_id
      ) f WHERE f.first_at >= v_since),
    'new_hunters', (
      SELECT count(*) FROM (
        SELECT actor_id, min(occurred_at) AS first_at
        FROM public.bounty_events
        WHERE event_type = 'application.submitted' AND actor_id IS NOT NULL
        GROUP BY actor_id
      ) f WHERE f.first_at >= v_since),
    'new_signups', (SELECT count(*) FROM public.profiles
                     WHERE created_at >= v_since AND deleted_at IS NULL),

    'completed_gmv', COALESCE((
      SELECT sum(f.amount) FROM public.admin_bounty_financial_state f
      JOIN public.bounties b ON b.id = f.bounty_id
      WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor
        AND COALESCE(b.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_since), 0),
    'verified_gmv', COALESCE((
      SELECT sum(f.amount) FROM public.admin_bounty_financial_state f
      JOIN public.bounties b ON b.id = f.bounty_id
      WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor AND f.release_verified
        AND COALESCE(b.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_since), 0),
    'completed_gmv_lifetime', COALESCE((
      SELECT sum(amount) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor), 0),
    'verified_gmv_lifetime', COALESCE((
      SELECT sum(amount) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor AND release_verified), 0),
    -- Was: sum(escrow_amount - LEAST(escrow_amount, release_amount + refund_amount))
    -- over admin_bounty_financial_state. See the header.
    'escrow_held', COALESCE((SELECT sum(h.held) FROM public.fn_admin_held_money() h), 0),

    'pending_financial_events', (
      (SELECT count(*) FROM public.wallet_transactions WHERE status::text = 'pending')
      + (SELECT count(*) FROM public.admin_bounty_financial_state
          WHERE marketplace_status = 'completed'
            AND financial_status IN ('released_unverified', 'release_pending', 'completed_unfunded'))),
    'unverified_completions', (
      SELECT count(*) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor AND NOT release_verified),

    'payout_failures', (
      SELECT count(*) FROM public.bounty_events
      WHERE occurred_at >= v_since
        AND event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed')),
    'payout_failures_lifetime', (
      SELECT count(*) FROM public.bounty_events
      WHERE event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed')),

    'suspicious_listings', (SELECT count(*) FROM public.admin_suspicious_listings()),
    'suspicious_applications', (SELECT count(*) FROM public.admin_suspicious_applications()),

    'open_disputes', (SELECT count(*) FROM public.bounty_disputes
                       WHERE status::text IN ('open', 'pending', 'under_review', 'escalated')),
    'pending_reports', (SELECT count(*) FROM public.reports WHERE status = 'pending'),
    'pending_withdrawals', (SELECT count(*) FROM public.wallet_transactions
                             WHERE type::text = 'withdrawal' AND status::text = 'pending'),
    'unprocessed_webhooks', (SELECT count(*) FROM public.stripe_events
                              WHERE COALESCE(processed, false) = false
                                AND created_at < now() - interval '1 hour'),
    'failed_webhooks', (SELECT count(*) FROM public.stripe_events WHERE status = 'failed'),
    'open_anomalies', (SELECT count(*) FROM public.admin_financial_anomalies())
  ) INTO v;

  RETURN v;
END;
$function$;

COMMIT;
