-- Money section reads (Admin Operations Audit 2026-12-01, FIN-12, FIN-14, FIN-15, FIN-08).
--
-- What was wrong:
--   FIN-12 Transactions hid settlement_state, transfer and payout ids,
--          stripe_payout_status, fee and failure code. There was no list of
--          v2/v3 card payments.
--   FIN-14 Withdrawal recovery took hand-typed UUIDs; nothing listed the
--          withdrawals that need it.
--   FIN-15 The platform's Stripe balance against what people hold in their
--          wallets was invisible.
--
-- What this adds: read-only SECURITY DEFINER RPCs, each gated by
-- admin_assert_role() first, search_path pinned, EXECUTE for authenticated
-- only (the gate refuses non-admins; anon has no EXECUTE). Nothing here moves
-- or writes money.
--
--   admin_money_held(p_class)          one row per bounty where
--                                      fn_bounty_unsettled_escrow_reason() is set,
--                                      amounts from fn_admin_held_money() (the
--                                      same rows admin_overview sums, so the
--                                      totals match by construction), days held,
--                                      and a "needs refund decision" label.
--   admin_money_releases(p_class, n)   v1 release rows, v2 card payments with a
--                                      transfer, v3 funding with a transfer:
--                                      gross, fee, net, fee rate, status,
--                                      settlement_state, transfer id, failure
--                                      code, release proof (FIN-05).
--   admin_money_payouts(p_class, n)    withdrawals: transfer / payout ids,
--                                      stripe_payout_status, failure code,
--                                      retry count, the person's balance now,
--                                      open reconciliation findings, and which
--                                      recovery actions the server would accept.
--   admin_money_funding(p_class, n)    wallet deposits and card payments with
--                                      Radar risk, and "refunded in Stripe, not
--                                      in our ledger".
--   admin_money_disputes(p_class, n)   bounty disputes (amount held, age) and
--                                      card chargebacks.
--   admin_money_summary(p_class, n)    liquidity (latest platform
--                                      stripe_balance_snapshots row vs wallet
--                                      balances by class), fee rate on the last
--                                      n releases, held total. Each part reports
--                                      ok=false with the error instead of 0.
--
-- Classes: external / internal / unknown / all (default external). A bounty's
-- class is fn_admin_bounty_classes(); a person's is internal when
-- profiles.is_internal, unknown when the profile is gone, else external.
-- Unknown is never folded into external.
--
-- Fee rule (FIN-08): 8% of the poster's price for releases since 2026-07-13
-- (same as fn_check_release_fee_rates), one-cent tolerance.
--
-- Down: supabase/rollbacks/{staging,production}/20261211200200_admin_money_reads.down.sql

BEGIN;

-- ── helpers (internal) ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_admin_money_class(p_class text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF COALESCE(p_class, 'external') NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE(p_class, 'external');
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_admin_user_class(p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT CASE
           WHEN p.id IS NULL THEN 'unknown'
           WHEN COALESCE(p.is_internal, false) THEN 'internal'
           ELSE 'external'
         END
    FROM (SELECT p_user_id AS uid) x
    LEFT JOIN public.profiles p ON p.id = x.uid;
$function$;

-- metadata numbers are written by several producers; never fail on a bad one.
CREATE OR REPLACE FUNCTION public.fn_admin_num(p_text text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $function$
  SELECT CASE WHEN p_text ~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$' THEN p_text::numeric END;
$function$;

REVOKE ALL ON FUNCTION public.fn_admin_money_class(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_admin_user_class(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_admin_num(text) FROM PUBLIC, anon, authenticated;

-- ── Held ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_held(p_class text DEFAULT 'external')
RETURNS TABLE(
  bounty_id uuid, title text, cls text, bounty_status text,
  poster_id uuid, poster_name text, helper_id uuid, helper_name text,
  reason text, architecture text, v1 numeric, v2 numeric, v3 numeric, held numeric,
  held_since timestamptz, days_held integer,
  needs_refund_decision boolean, refund_decision_reason text,
  stripe_payment_intent_id text, stripe_charge_id text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  RETURN QUERY
  SELECT h.bounty_id, b.title, h.cls, b.status::text,
         b.poster_id, COALESCE(pp.username, pp.display_name), b.accepted_by, COALESCE(hp.username, hp.display_name),
         h.reason,
         CASE WHEN h.reason = 'wallet_escrow_held' THEN 'v1'
              WHEN h.reason LIKE 'stripe_payment_%' THEN 'v2'
              ELSE 'v3' END,
         h.v1, h.v2, h.v3, h.held,
         s.since,
         CASE WHEN s.since IS NULL THEN NULL
              ELSE floor(extract(epoch FROM now() - s.since) / 86400)::integer END,
         (r.why IS NOT NULL), r.why,
         ids.pi, ids.ch
    FROM public.fn_admin_held_money() h
    JOIN public.bounties b ON b.id = h.bounty_id
    LEFT JOIN public.profiles pp ON pp.id = b.poster_id
    LEFT JOIN public.profiles hp ON hp.id = b.accepted_by
    LEFT JOIN LATERAL (
      SELECT CASE
               WHEN h.reason = 'wallet_escrow_held' THEN
                 (SELECT min(w.created_at) FROM public.wallet_transactions w
                   WHERE w.bounty_id = h.bounty_id AND w.type::text = 'escrow' AND w.status::text = 'completed')
               WHEN h.reason LIKE 'stripe_payment_%' THEN
                 (SELECT max(bp.created_at) FROM public.bounty_payments bp WHERE bp.bounty_id = h.bounty_id)
               ELSE
                 (SELECT COALESCE(f.authorized_at, f.created_at) FROM public.bounty_v3_funding f WHERE f.bounty_id = h.bounty_id)
             END AS since
    ) s ON true
    LEFT JOIN LATERAL (
      SELECT CASE
               WHEN b.status::text IN ('cancelled', 'archived', 'deleted')
                 THEN 'Job ended (' || b.status::text || ') with money still held'
               WHEN h.reason = 'stripe_payment_refund_pending'
                 THEN 'Refund started, Stripe has not confirmed it'
               WHEN h.reason = 'stripe_payment_failed'
                 THEN 'Transfer to the helper failed or was reversed; the money is back with the platform'
               WHEN h.reason = 'v3_funding_held' AND EXISTS (
                      SELECT 1 FROM public.bounty_v3_funding f
                       WHERE f.bounty_id = h.bounty_id AND f.last_error_code = 'transfer_reversed')
                 THEN 'Transfer to the helper was reversed'
             END AS why
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(
               (SELECT bp.stripe_payment_intent_id FROM public.bounty_payments bp
                 WHERE bp.bounty_id = h.bounty_id ORDER BY bp.created_at DESC LIMIT 1),
               (SELECT f.stripe_payment_intent_id FROM public.bounty_v3_funding f WHERE f.bounty_id = h.bounty_id)) AS pi,
             COALESCE(
               (SELECT bp.stripe_charge_id FROM public.bounty_payments bp
                 WHERE bp.bounty_id = h.bounty_id ORDER BY bp.created_at DESC LIMIT 1),
               (SELECT f.stripe_charge_id FROM public.bounty_v3_funding f WHERE f.bounty_id = h.bounty_id)) AS ch
    ) ids ON true
   WHERE v_class = 'all' OR h.cls = v_class
   ORDER BY h.held DESC, s.since NULLS LAST;
END;
$function$;

-- ── Releases ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_releases(p_class text DEFAULT 'external', p_limit integer DEFAULT 200)
RETURNS TABLE(
  architecture text, row_id text, bounty_id uuid, title text, cls text,
  helper_id uuid, helper_name text,
  gross numeric, fee numeric, net numeric, fee_rate numeric, fee_expected boolean,
  status text, settlement_state text, stripe_transfer_id text, stripe_charge_id text,
  failure_code text, release_proof text, release_verified boolean, helper_cashed_out boolean,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  RETURN QUERY
  WITH cls AS (SELECT c.bounty_id, c.cls FROM public.fn_admin_bounty_classes() c),
  rows_ AS (
    -- v1: the wallet release row (amount is the helper's net; fee in metadata)
    SELECT 'v1'::text AS arch, w.id::text AS rid, w.bounty_id AS bid,
           w.user_id AS hid,
           abs(w.amount) + COALESCE(public.fn_admin_num(w.metadata ->> 'platform_fee'), 0) AS g,
           public.fn_admin_num(w.metadata ->> 'platform_fee') AS f,
           abs(w.amount) AS n,
           w.status::text AS st, w.settlement_state::text AS ss,
           w.stripe_transfer_id AS tr, w.stripe_charge_id AS ch,
           COALESCE(w.metadata ->> 'failure_code', w.metadata ->> 'error_code') AS fc,
           w.created_at AS at
      FROM public.wallet_transactions w
     WHERE w.type::text = 'release'
    UNION ALL
    -- v2: card payment that reached a transfer request
    SELECT 'v2', bp.id::text, bp.bounty_id, bp.hunter_id,
           bp.amount, bp.platform_fee_amount, bp.amount - COALESCE(bp.platform_fee_amount, 0),
           bp.status, bp.settlement_state::text, bp.stripe_transfer_id, bp.stripe_charge_id,
           COALESCE(bp.metadata ->> 'failure_code', bp.metadata ->> 'last_error_code'),
           bp.updated_at
      FROM public.bounty_payments bp
     WHERE bp.stripe_transfer_id IS NOT NULL OR bp.status IN ('release_pending', 'released')
    UNION ALL
    -- v3
    SELECT 'v3', f.bounty_id::text, f.bounty_id, f.hunter_id,
           f.amount_cents / 100.0, f.platform_fee_cents / 100.0, f.hunter_amount_cents / 100.0,
           f.state, NULL::text, f.stripe_transfer_id, f.stripe_charge_id,
           f.last_error_code, COALESCE(f.released_at, f.updated_at)
      FROM public.bounty_v3_funding f
     WHERE f.stripe_transfer_id IS NOT NULL
  )
  SELECT r.arch, r.rid, r.bid, b.title, COALESCE(c.cls, 'unknown'),
         r.hid, COALESCE(hp.username, hp.display_name),
         r.g, r.f, r.n,
         CASE WHEN r.g > 0 AND r.f IS NOT NULL THEN round(r.f / r.g, 4) END,
         CASE WHEN r.at < '2026-07-13T00:00:00Z' THEN NULL
              WHEN r.f IS NULL OR r.g IS NULL THEN false
              ELSE abs(r.f - round(r.g * 0.08, 2)) <= 0.01 END,
         r.st, r.ss, r.tr, r.ch, r.fc,
         CASE WHEN r.bid IS NULL THEN NULL ELSE public.fn_bounty_release_proof(r.bid) END,
         CASE WHEN r.bid IS NULL THEN false ELSE public.fn_bounty_release_proof(r.bid) IS NOT NULL END,
         CASE WHEN r.arch = 'v1' AND r.st = 'completed' AND r.hid IS NOT NULL THEN
           EXISTS (SELECT 1 FROM public.wallet_transactions wd
                    WHERE wd.user_id = r.hid AND wd.type::text = 'withdrawal'
                      AND wd.stripe_payout_status = 'paid' AND wd.created_at >= r.at)
         END,
         r.at
    FROM rows_ r
    LEFT JOIN cls c ON c.bounty_id = r.bid
    LEFT JOIN public.bounties b ON b.id = r.bid
    LEFT JOIN public.profiles hp ON hp.id = r.hid
   WHERE v_class = 'all' OR COALESCE(c.cls, 'unknown') = v_class
   ORDER BY r.at DESC
   LIMIT v_limit;
END;
$function$;

-- ── Payouts (withdrawals) ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_payouts(p_class text DEFAULT 'external', p_limit integer DEFAULT 200)
RETURNS TABLE(
  transaction_id uuid, user_id uuid, user_name text, cls text,
  amount numeric, status text, settlement_state text,
  stripe_transfer_id text, stripe_payout_id text, stripe_payout_status text,
  stripe_connect_account_id text, payout_method text,
  failure_code text, transfer_status text, retry_count integer,
  balance_now numeric, withdrawable_now numeric, account_status text, balance_frozen boolean,
  open_findings integer, created_at timestamptz,
  can_force_retry boolean, can_mark_settled boolean, can_reverse_transfer boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  RETURN QUERY
  SELECT w.id, w.user_id, COALESCE(p.username, p.display_name), public.fn_admin_user_class(w.user_id),
         abs(w.amount), w.status::text, w.settlement_state::text,
         w.stripe_transfer_id, w.stripe_payout_id, w.stripe_payout_status,
         w.stripe_connect_account_id, w.payout_method,
         COALESCE(w.metadata ->> 'failure_code', w.metadata ->> 'error_code', w.metadata ->> 'error'),
         w.metadata ->> 'transfer_status',
         public.fn_admin_num(w.metadata ->> 'retry_count')::integer,
         p.balance, p.withdrawable_balance, p.account_status::text, p.balance_frozen,
         (SELECT count(*)::integer FROM public.reconciliation_findings rf
           WHERE rf.resolved_at IS NULL
             AND w.id::text IN (rf.details ->> 'transaction_id', rf.details ->> 'transactionId',
                                rf.details ->> 'wallet_transaction_id', rf.details ->> 'tx_id')),
         w.created_at,
         -- the states admin-withdrawals accepts for each action (checked 2026-12-11)
         w.status::text = 'failed',
         w.status::text IN ('pending', 'failed'),
         w.status::text = 'manually_paid' AND w.stripe_transfer_id IS NOT NULL
    FROM public.wallet_transactions w
    LEFT JOIN public.profiles p ON p.id = w.user_id
   WHERE w.type::text = 'withdrawal'
     AND (v_class = 'all' OR public.fn_admin_user_class(w.user_id) = v_class)
   ORDER BY CASE WHEN w.status::text IN ('failed', 'pending') THEN 0 ELSE 1 END, w.created_at DESC
   LIMIT v_limit;
END;
$function$;

-- ── Funding ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_funding(p_class text DEFAULT 'external', p_limit integer DEFAULT 200)
RETURNS TABLE(
  source text, row_id text, user_id uuid, user_name text, bounty_id uuid, cls text,
  amount numeric, status text, settlement_state text,
  stripe_payment_intent_id text, stripe_charge_id text, stripe_refund_id text,
  refunded_in_stripe boolean, refunded_in_ledger boolean,
  radar_risk_level text, radar_risk_score integer, radar_outcome text,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  RETURN QUERY
  WITH cls AS (SELECT c.bounty_id, c.cls FROM public.fn_admin_bounty_classes() c),
  rows_ AS (
    SELECT 'wallet_deposit'::text AS src, w.id::text AS rid, w.user_id AS uid, NULL::uuid AS bid,
           public.fn_admin_user_class(w.user_id) AS k,
           abs(w.amount) AS amt, w.status::text AS st, w.settlement_state::text AS ss,
           w.stripe_payment_intent_id AS pi, w.stripe_charge_id AS ch, w.stripe_refund_id AS rf,
           w.created_at AS at
      FROM public.wallet_transactions w
     WHERE w.type::text = 'deposit'
    UNION ALL
    SELECT 'card_payment_v2', bp.id::text, bp.poster_id, bp.bounty_id, COALESCE(c.cls, 'unknown'),
           bp.amount, bp.status, bp.settlement_state::text,
           bp.stripe_payment_intent_id, bp.stripe_charge_id, bp.stripe_refund_id, bp.created_at
      FROM public.bounty_payments bp
      LEFT JOIN cls c ON c.bounty_id = bp.bounty_id
    UNION ALL
    SELECT 'card_payment_v3', f.bounty_id::text, b.poster_id, f.bounty_id, COALESCE(c.cls, 'unknown'),
           f.amount_cents / 100.0, f.state, NULL::text,
           f.stripe_payment_intent_id, f.stripe_charge_id, NULL::text, f.created_at
      FROM public.bounty_v3_funding f
      LEFT JOIN public.bounties b ON b.id = f.bounty_id
      LEFT JOIN cls c ON c.bounty_id = f.bounty_id
  )
  SELECT r.src, r.rid, r.uid, COALESCE(p.username, p.display_name), r.bid, r.k,
         r.amt, r.st, r.ss, r.pi, r.ch, r.rf,
         -- Stripe told us (webhook) that this charge was refunded
         (r.rf IS NOT NULL OR r.st IN ('refunded') OR EXISTS (
            SELECT 1 FROM public.bounty_events e
             WHERE e.source = 'webhook' AND e.event_type = 'stripe.charge.refunded'
               AND e.correlation_id IS NOT NULL AND e.correlation_id IN (r.pi, r.ch))),
         -- our ledger booked a refund against it
         EXISTS (SELECT 1 FROM public.wallet_transactions wr
                  WHERE wr.type::text = 'refund' AND wr.status::text = 'completed'
                    AND ((r.pi IS NOT NULL AND wr.stripe_payment_intent_id = r.pi)
                         OR (r.ch IS NOT NULL AND wr.stripe_charge_id = r.ch))),
         ro.risk_level, ro.risk_score, ro.outcome_type,
         r.at
    FROM rows_ r
    LEFT JOIN public.profiles p ON p.id = r.uid
    LEFT JOIN LATERAL (
      SELECT o.risk_level, o.risk_score, o.outcome_type
        FROM public.payment_radar_outcomes o
       WHERE (r.pi IS NOT NULL AND o.stripe_payment_intent_id = r.pi)
          OR (r.ch IS NOT NULL AND o.stripe_charge_id = r.ch)
       ORDER BY o.created_at DESC LIMIT 1
    ) ro ON true
   WHERE v_class = 'all' OR r.k = v_class
   ORDER BY r.at DESC
   LIMIT v_limit;
END;
$function$;

-- ── Disputes ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_disputes(p_class text DEFAULT 'external', p_limit integer DEFAULT 200)
RETURNS TABLE(
  source text, dispute_id text, bounty_id uuid, title text, cls text,
  status text, stage text, amount numeric, opened_at timestamptz, age_days integer,
  is_open boolean, escalated boolean, stripe_dispute_id text, stripe_payment_intent_id text,
  resolved_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  RETURN QUERY
  WITH cls AS (SELECT c.bounty_id, c.cls FROM public.fn_admin_bounty_classes() c),
  rows_ AS (
    -- bounty_disputes.created_at / resolved_at are stored without a zone, in UTC.
    SELECT 'job_dispute'::text AS src, d.id::text AS did, d.bounty_id AS bid,
           d.status::text AS st, d.dispute_stage AS stg,
           COALESCE(d.hold_amount, b.amount) AS amt,
           d.created_at AT TIME ZONE 'UTC' AS opened,
           d.resolved_at IS NULL AND d.status::text NOT IN ('resolved', 'closed', 'cancelled') AS is_open,
           COALESCE(d.escalated, false) AS esc,
           d.stripe_dispute_id AS sd, COALESCE(d.stripe_payment_intent_id, d.payment_intent_id) AS pi,
           d.resolved_at AT TIME ZONE 'UTC' AS resolved
      FROM public.bounty_disputes d
      LEFT JOIN public.bounties b ON b.id = d.bounty_id
    UNION ALL
    -- card chargebacks recorded on the wallet ledger
    SELECT 'chargeback', w.id::text, w.bounty_id, w.dispute_status::text, NULL,
           abs(w.amount), w.created_at,
           w.dispute_status::text NOT IN ('won', 'lost', 'closed', 'warning_closed'),
           false, NULL, w.stripe_payment_intent_id, NULL
      FROM public.wallet_transactions w
     WHERE w.dispute_status IS NOT NULL
    UNION ALL
    SELECT 'chargeback_v2', bp.id::text, bp.bounty_id, bp.status, NULL,
           bp.amount, bp.updated_at, true, false, NULL, bp.stripe_payment_intent_id, NULL
      FROM public.bounty_payments bp
     WHERE bp.status = 'disputed'
  )
  SELECT r.src, r.did, r.bid, b.title, COALESCE(c.cls, 'unknown'),
         r.st, r.stg, r.amt, r.opened,
         floor(extract(epoch FROM COALESCE(r.resolved, now()) - r.opened) / 86400)::integer,
         r.is_open, r.esc, r.sd, r.pi, r.resolved
    FROM rows_ r
    LEFT JOIN cls c ON c.bounty_id = r.bid
    LEFT JOIN public.bounties b ON b.id = r.bid
   WHERE v_class = 'all' OR COALESCE(c.cls, 'unknown') = v_class
   ORDER BY r.is_open DESC, r.opened DESC
   LIMIT v_limit;
END;
$function$;

-- ── Summary: liquidity, fee check, held total ────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_money_summary(p_class text DEFAULT 'external', p_fee_n integer DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_class text;
  v_n integer := LEAST(GREATEST(COALESCE(p_fee_n, 20), 1), 200);
  v_liq jsonb;
  v_fee jsonb;
  v_held jsonb;
  v_snap record;
BEGIN
  PERFORM public.admin_assert_role();
  v_class := public.fn_admin_money_class(p_class);

  -- Liquidity: Stripe platform balance (latest snapshot written by the hourly
  -- balance sync) against what people hold in their wallets, by class.
  BEGIN
    SELECT s.stripe_available_cents, s.stripe_pending_cents, s.captured_at, s.ledger_reference_cents
      INTO v_snap
      FROM public.stripe_balance_snapshots s
     WHERE s.scope = 'platform'
     ORDER BY s.captured_at DESC
     LIMIT 1;
    v_liq := jsonb_build_object(
      'ok', true,
      'stripe', CASE WHEN v_snap.captured_at IS NULL THEN NULL ELSE jsonb_build_object(
                  'available', v_snap.stripe_available_cents / 100.0,
                  'pending', v_snap.stripe_pending_cents / 100.0,
                  'captured_at', v_snap.captured_at,
                  'age_minutes', floor(extract(epoch FROM now() - v_snap.captured_at) / 60)::integer) END,
      'stripe_error', CASE WHEN v_snap.captured_at IS NULL THEN 'no platform balance snapshot' END,
      'wallets', (
        SELECT jsonb_object_agg(k, jsonb_build_object('balance', bal, 'withdrawable', wd, 'accounts', n))
          FROM (
            SELECT CASE
                     WHEN COALESCE(p.is_internal, false) THEN 'internal'
                     WHEN COALESCE(p.balance_frozen, false)
                          OR COALESCE(p.account_status::text, 'active') <> 'active' THEN 'external_restricted'
                     ELSE 'external'
                   END AS k,
                   sum(p.balance) AS bal,
                   sum(GREATEST(COALESCE(p.withdrawable_balance, 0), 0)) AS wd,
                   count(*) AS n
              FROM public.profiles p
             WHERE COALESCE(p.balance, 0) > 0
             GROUP BY 1) x));
  EXCEPTION WHEN OTHERS THEN
    v_liq := jsonb_build_object('ok', false, 'error', SQLERRM);
  END;

  -- Fee rate on the last n releases, every class (the fee is platform-wide).
  BEGIN
    WITH r AS (
      SELECT x.arch, x.rid, x.g, x.f, x.at
        FROM (
          SELECT 'v1'::text AS arch, w.id::text AS rid,
                 abs(w.amount) + COALESCE(public.fn_admin_num(w.metadata ->> 'platform_fee'), 0) AS g,
                 public.fn_admin_num(w.metadata ->> 'platform_fee') AS f, w.created_at AS at
            FROM public.wallet_transactions w
           WHERE w.type::text = 'release' AND w.status::text = 'completed'
          UNION ALL
          SELECT 'v2', bp.id::text, bp.amount, bp.platform_fee_amount, bp.updated_at
            FROM public.bounty_payments bp WHERE bp.status = 'released'
          UNION ALL
          SELECT 'v3', f.bounty_id::text, f.amount_cents / 100.0, f.platform_fee_cents / 100.0, f.released_at
            FROM public.bounty_v3_funding f WHERE f.state = 'released'
        ) x
       ORDER BY x.at DESC
       LIMIT v_n
    ),
    j AS (
      SELECT r.*, CASE WHEN r.g > 0 AND r.f IS NOT NULL THEN round(r.f / r.g, 4) END AS rate,
             CASE WHEN r.f IS NULL THEN 'missing'
                  WHEN abs(r.f - round(r.g * 0.08, 2)) <= 0.01 THEN 'expected'
                  WHEN r.f < round(r.g * 0.08, 2) THEN 'below'
                  ELSE 'above' END AS verdict
        FROM r
    )
    SELECT jsonb_build_object(
             'ok', true,
             'expected_rate', 0.08,
             'checked', count(*),
             'at_expected', count(*) FILTER (WHERE verdict = 'expected'),
             'below', count(*) FILTER (WHERE verdict = 'below'),
             'above', count(*) FILTER (WHERE verdict = 'above'),
             'missing', count(*) FILTER (WHERE verdict = 'missing'),
             'min_rate', min(rate), 'max_rate', max(rate),
             'gross', sum(g), 'fee', sum(f),
             'latest_at', max(at),
             'releases', COALESCE(jsonb_agg(jsonb_build_object(
                 'architecture', arch, 'row_id', rid, 'gross', g, 'fee', f, 'rate', rate,
                 'verdict', verdict, 'created_at', at) ORDER BY at DESC), '[]'::jsonb))
      INTO v_fee
      FROM j;
  EXCEPTION WHEN OTHERS THEN
    v_fee := jsonb_build_object('ok', false, 'error', SQLERRM);
  END;

  -- Held: the same function admin_overview uses.
  BEGIN
    SELECT jsonb_build_object('ok', true, 'total', COALESCE(sum(h.held), 0),
                              'bounties', count(*),
                              'bounties_with_money', count(*) FILTER (WHERE h.held > 0))
      INTO v_held
      FROM public.fn_admin_held_money() h
     WHERE v_class = 'all' OR h.cls = v_class;
  EXCEPTION WHEN OTHERS THEN
    v_held := jsonb_build_object('ok', false, 'error', SQLERRM);
  END;

  RETURN jsonb_build_object('class', v_class, 'generated_at', now(),
                            'liquidity', v_liq, 'fee', v_fee, 'held', v_held);
END;
$function$;

-- ── grants: authenticated may call (admin_assert_role refuses non-admins);
--    anon may not.
DO $do$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.admin_money_held(text)',
    'public.admin_money_releases(text,integer)',
    'public.admin_money_payouts(text,integer)',
    'public.admin_money_funding(text,integer)',
    'public.admin_money_disputes(text,integer)',
    'public.admin_money_summary(text,integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f);
  END LOOP;
END
$do$;

COMMENT ON FUNCTION public.admin_money_held(text) IS
  'Admin only. Held money per bounty (fn_admin_held_money), days held, needs-refund-decision label. FIN-12, 20261211200200.';
COMMENT ON FUNCTION public.admin_money_releases(text, integer) IS
  'Admin only. Releases (v1/v2/v3) with fee, settlement and transfer ids, release proof. FIN-12, 20261211200200.';
COMMENT ON FUNCTION public.admin_money_payouts(text, integer) IS
  'Admin only. Withdrawals with payout ids/status, failure, balance now, eligible recovery actions. FIN-12/FIN-14, 20261211200200.';
COMMENT ON FUNCTION public.admin_money_funding(text, integer) IS
  'Admin only. Deposits and card payments with Radar risk and refund-in-Stripe vs ledger. FIN-12, 20261211200200.';
COMMENT ON FUNCTION public.admin_money_disputes(text, integer) IS
  'Admin only. Job disputes and chargebacks with amount and age. FIN-12, 20261211200200.';
COMMENT ON FUNCTION public.admin_money_summary(text, integer) IS
  'Admin only. Liquidity (Stripe snapshot vs wallets), fee rate on last n releases, held total. FIN-15/FIN-08, 20261211200200.';

COMMIT;
