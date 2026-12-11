-- Admin metric definitions: bounty class, bounty facts, held money.
--
-- Admin Operations Audit 2026-12-01: DATA-02, DATA-03, DATA-14.
--
-- One SQL definition for each of the three ideas every admin number depends
-- on. admin_overview(), admin_completion_funnel() and
-- admin_marketplace_overview() read these; no screen does this arithmetic on
-- the client any more.
--
--   fn_admin_bounty_classes()  bounty -> external | internal | unknown
--     external: the poster's profile exists, profiles.is_internal is not set
--               and bounties.is_test is not set
--     internal: the poster's profile exists and is_internal or is_test is set
--     unknown:  the poster account is gone (poster_id NULL after
--               ON DELETE SET NULL, or no profile row). Never folded into
--               external: doing so turned 4 genuine 2026 completions into 20.
--
--   fn_admin_bounty_facts()    per bounty: class, removed by moderation,
--     got an offer, hired, submitted, approved, paid, verified completion,
--     plus hired_at / approved_at for windowed counts.
--     verified = a helper other than the poster was hired AND the poster
--     approved AND money was released (completed v1 release row, or a v2
--     bounty_payments.stripe_transfer_id) or it is an honor / $0 bounty.
--     status = 'completed' alone does not count.
--
--   fn_admin_held_money()      per bounty where
--     fn_bounty_unsettled_escrow_reason() is set:
--       v1 = completed escrow - completed release - completed refund, counted
--            only when the reason is 'wallet_escrow_held'. That reason means
--            no release or refund exists yet, so no platform fee has been
--            taken: fee residue on settled bounties (escrow - release on a
--            completed job) is platform revenue and is never "held".
--       v2 = bounty_payments captured or authorized with no stripe_refund_id
--            and no stripe_transfer_id. SQL cannot see a Stripe refund the
--            webhook never recorded (FIN-06), so a stale "captured" row still
--            counts here until it is reconciled.
--       v3 = bounty_v3_funding amount in the same held states that
--            fn_bounty_unsettled_escrow_reason() treats as held. Not in the
--            audit's formula; $0 on prod today. Without it a v3 hold would
--            make the reason non-null and contribute nothing.
--
-- All three are internal: no EXECUTE for PUBLIC, anon or authenticated. They
-- are SECURITY INVOKER and are only called from SECURITY DEFINER admin RPCs
-- that run admin_assert_role() first.
--
-- Rollback: supabase/rollbacks/{staging,production}/20261208025750_admin_metric_definitions.down.sql
-- (drop the three functions; run it after the two later migrations' rollbacks).

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_admin_bounty_classes()
RETURNS TABLE (bounty_id uuid, cls text)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT b.id,
         CASE
           WHEN b.poster_id IS NULL OR p.id IS NULL THEN 'unknown'
           WHEN COALESCE(p.is_internal, false) OR COALESCE(b.is_test, false) THEN 'internal'
           ELSE 'external'
         END
    FROM public.bounties b
    LEFT JOIN public.profiles p ON p.id = b.poster_id;
$function$;

CREATE OR REPLACE FUNCTION public.fn_admin_bounty_facts()
RETURNS TABLE (
  bounty_id   uuid,
  created_at  timestamptz,
  status      text,
  cls         text,
  removed     boolean,
  honor       boolean,
  has_offer   boolean,
  hired       boolean,
  hired_at    timestamptz,
  submitted   boolean,
  approved    boolean,
  approved_at timestamptz,
  paid        boolean,
  verified    boolean
)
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
      -- reviewed_at is null on older approvals (DATA-19), so fall back to the
      -- approval event, then completed_at (stored without a zone, in UTC).
      COALESCE(
        (SELECT min(cs.reviewed_at) FROM public.completion_submissions cs
          WHERE cs.bounty_id = b.id AND cs.status = 'approved'),
        (SELECT min(e.occurred_at) FROM public.bounty_events e
          WHERE e.bounty_id = b.id AND e.event_type = 'completion.approved' AND e.source <> 'inferred'),
        b.completed_at AT TIME ZONE 'UTC'
      ) AS approved_ts,
      (EXISTS (SELECT 1 FROM public.wallet_transactions w
                WHERE w.bounty_id = b.id AND w.type::text = 'release' AND w.status::text = 'completed')
        OR EXISTS (SELECT 1 FROM public.bounty_payments bp
                    WHERE bp.bounty_id = b.id AND bp.stripe_transfer_id IS NOT NULL)) AS paid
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

CREATE OR REPLACE FUNCTION public.fn_admin_held_money()
RETURNS TABLE (
  bounty_id uuid,
  cls       text,
  reason    text,
  v1        numeric,
  v2        numeric,
  v3        numeric,
  held      numeric
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH r AS (
    SELECT c.bounty_id, c.cls, public.fn_bounty_unsettled_escrow_reason(c.bounty_id) AS reason
      FROM public.fn_admin_bounty_classes() c
  ),
  parts AS (
    SELECT
      r.bounty_id,
      r.cls,
      r.reason,
      CASE WHEN r.reason = 'wallet_escrow_held' THEN
        GREATEST(0, COALESCE((
          SELECT sum(abs(w.amount)) FILTER (WHERE w.type::text = 'escrow')
               - COALESCE(sum(abs(w.amount)) FILTER (WHERE w.type::text IN ('release', 'refund')), 0)
            FROM public.wallet_transactions w
           WHERE w.bounty_id = r.bounty_id AND w.status::text = 'completed'), 0))
      ELSE 0 END AS v1,
      COALESCE((
        SELECT sum(bp.amount) FROM public.bounty_payments bp
         WHERE bp.bounty_id = r.bounty_id
           AND bp.status IN ('captured', 'authorized')
           AND bp.stripe_refund_id IS NULL
           AND bp.stripe_transfer_id IS NULL), 0) AS v2,
      COALESCE((
        SELECT sum(f.amount_cents) / 100.0 FROM public.bounty_v3_funding f
         WHERE f.bounty_id = r.bounty_id
           AND (f.state IN ('authorizing', 'authorized', 'awaiting_hunter_onboarding', 'capturing')
                OR (f.state = 'capture_failed'
                    AND (f.last_error_code IS DISTINCT FROM 'capture_failed_expired'
                         OR f.captured_at IS NOT NULL
                         OR f.stripe_charge_id IS NOT NULL)))), 0) AS v3
    FROM r
    WHERE r.reason IS NOT NULL
  )
  SELECT p.bounty_id, p.cls, p.reason, p.v1, p.v2, p.v3, p.v1 + p.v2 + p.v3
    FROM parts p;
$function$;

REVOKE ALL ON FUNCTION public.fn_admin_bounty_classes() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_admin_bounty_facts()   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_admin_held_money()     FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.fn_admin_bounty_classes() IS
  'Internal. Bounty class for admin metrics: external | internal | unknown (poster gone). See 20261208025750.';
COMMENT ON FUNCTION public.fn_admin_bounty_facts() IS
  'Internal. Per-bounty funnel facts; verified = hired AND approved AND (released OR honor). See 20261208025750.';
COMMENT ON FUNCTION public.fn_admin_held_money() IS
  'Internal. The one definition of held money, per bounty with an unsettled escrow reason. See 20261208025750.';

COMMIT;
