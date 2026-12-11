-- Independent check of admin_overview() and admin_completion_funnel().
--
-- Recomputes every number from the raw tables, without the fn_admin_*
-- helpers, and compares it with what the RPCs return. Every row should say
-- ok = true. Read-only.
--
-- Run as a service-level SQL session (SQL editor / MCP execute_sql). The RPCs
-- are admin-gated, so set the JWT claims to a real admin first; is_admin()
-- checks the claim AND auth.users, so pick an id that is an admin there:
--
--   select set_config('request.jwt.claims',
--     '{"sub":"<admin uuid>","role":"authenticated","app_metadata":{"role":"admin"}}', false);
--
-- Edit the window and class in `params` below.
WITH params AS (
  SELECT '2026-11-08T00:00:00Z'::timestamptz AS f,
         '2026-12-08T00:00:00Z'::timestamptz AS t,
         'external'::text AS cls
),
rpc AS (SELECT public.admin_overview(p.f, p.t, p.cls) AS o,
               public.admin_completion_funnel(p.f, p.t, p.cls) AS fu
          FROM params p),
-- class per bounty, spelled out again rather than calling fn_admin_bounty_classes()
b AS (
  SELECT bb.*,
         CASE WHEN bb.poster_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles x WHERE x.id = bb.poster_id) THEN 'unknown'
              WHEN EXISTS (SELECT 1 FROM public.profiles x WHERE x.id = bb.poster_id AND x.is_internal IS TRUE)
                   OR bb.is_test IS TRUE THEN 'internal'
              ELSE 'external' END AS k,
         bb.id IN (SELECT m.bounty_id FROM public.bounty_moderation m
                    WHERE m.state IN ('removed', 'hidden') OR m.resolution = 'suspicious_confirmed') AS rem
    FROM public.bounties bb
),
hire AS (
  SELECT b.id,
         (b.accepted_by IS NOT NULL AND b.accepted_by <> COALESCE(b.poster_id, '00000000-0000-0000-0000-000000000000'::uuid)) AS hired,
         (SELECT min(r.accepted_at) AT TIME ZONE 'UTC' FROM public.bounty_requests r
           WHERE r.bounty_id = b.id AND r.status::text = 'accepted') AS req_ts,
         (SELECT min(e.occurred_at) FROM public.bounty_events e WHERE e.bounty_id = b.id AND e.event_type = 'bounty.accepted') AS ev_ts
    FROM b
),
appr AS (
  SELECT b.id,
         (b.id IN (SELECT cs.bounty_id FROM public.completion_submissions cs WHERE cs.status = 'approved')
          OR b.id IN (SELECT e.bounty_id FROM public.bounty_events e WHERE e.event_type = 'completion.approved' AND e.source <> 'inferred')) AS approved,
         (SELECT min(cs.reviewed_at) FROM public.completion_submissions cs WHERE cs.bounty_id = b.id AND cs.status = 'approved') AS cs_ts,
         (SELECT min(e.occurred_at) FROM public.bounty_events e WHERE e.bounty_id = b.id AND e.event_type = 'completion.approved' AND e.source <> 'inferred') AS ev_ts,
         b.completed_at AT TIME ZONE 'UTC' AS done_ts,
         -- FIN-05 (20261211200000): v2 rows that took money decide by a confirmed
         -- transfer (status released); v3 by state released; else a v1 release row.
         CASE WHEN b.id IN (SELECT bp.bounty_id FROM public.bounty_payments bp
                             WHERE bp.status NOT IN ('pending_payment', 'canceled', 'failed')
                                OR bp.stripe_charge_id IS NOT NULL OR bp.stripe_transfer_id IS NOT NULL)
                THEN b.id IN (SELECT bp.bounty_id FROM public.bounty_payments bp
                               WHERE bp.status = 'released' AND bp.stripe_transfer_id IS NOT NULL)
              WHEN b.id IN (SELECT f.bounty_id FROM public.bounty_v3_funding f)
                THEN b.id IN (SELECT f.bounty_id FROM public.bounty_v3_funding f
                               WHERE f.state = 'released' AND f.stripe_transfer_id IS NOT NULL)
              ELSE b.id IN (SELECT w.bounty_id FROM public.wallet_transactions w
                             WHERE w.type::text = 'release' AND w.status::text = 'completed')
         END AS paid,
         (b.is_for_honor IS TRUE OR COALESCE(b.amount, 0) = 0) AS honor
    FROM b
),
facts AS (
  SELECT b.id, b.k, b.rem, b.created_at, b.status::text AS st,
         h.hired, CASE WHEN h.hired THEN COALESCE(h.req_ts, h.ev_ts) END AS hired_at,
         a.approved, CASE WHEN a.approved THEN COALESCE(a.cs_ts, a.ev_ts, a.done_ts) END AS approved_at,
         (h.hired AND a.approved AND (a.paid OR a.honor)) AS verified,
         (b.id IN (SELECT r.bounty_id FROM public.bounty_requests r)
          OR b.id IN (SELECT e.bounty_id FROM public.bounty_events e WHERE e.event_type = 'application.submitted')) AS has_offer,
         (b.id IN (SELECT cs.bounty_id FROM public.completion_submissions cs)
          OR b.id IN (SELECT e.bounty_id FROM public.bounty_events e WHERE e.event_type = 'completion.submitted')) AS submitted
    FROM b JOIN hire h ON h.id = b.id JOIN appr a ON a.id = b.id
),
-- held money, written from the audit's description
held AS (
  SELECT b.id, b.k, public.fn_bounty_unsettled_escrow_reason(b.id) AS reason
    FROM b
),
held_amt AS (
  SELECT h.k,
         CASE WHEN h.reason = 'wallet_escrow_held' THEN
           (SELECT COALESCE(sum(abs(w.amount)), 0) FROM public.wallet_transactions w
             WHERE w.bounty_id = h.id AND w.status::text = 'completed' AND w.type::text = 'escrow')
         ELSE 0 END AS v1,
         (SELECT COALESCE(sum(bp.amount), 0) FROM public.bounty_payments bp
           WHERE bp.bounty_id = h.id AND bp.status IN ('captured', 'authorized')
             AND bp.stripe_refund_id IS NULL AND bp.stripe_transfer_id IS NULL) AS v2,
         (SELECT COALESCE(sum(v.amount_cents), 0) / 100.0 FROM public.bounty_v3_funding v
           WHERE v.bounty_id = h.id AND h.reason = 'v3_funding_held'
             AND (v.state IN ('authorizing', 'authorized', 'awaiting_hunter_onboarding', 'capturing')
                  OR (v.state = 'capture_failed' AND (v.last_error_code IS DISTINCT FROM 'capture_failed_expired'
                      OR v.captured_at IS NOT NULL OR v.stripe_charge_id IS NOT NULL)))) AS v3
    FROM held h WHERE h.reason IS NOT NULL
),
expected AS (
  SELECT 'published' AS metric, k, count(*)::numeric AS n FROM facts, params p WHERE created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'removed_by_moderation', k, count(*) FROM facts, params p WHERE rem AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'open_now', k, count(*) FROM facts WHERE st = 'open' AND NOT rem GROUP BY k
  UNION ALL SELECT 'in_progress_now', k, count(*) FROM facts WHERE st = 'in_progress' AND NOT rem GROUP BY k
  UNION ALL SELECT 'offers', fa.k, count(*) FROM public.bounty_requests r JOIN facts fa ON fa.id = r.bounty_id, params p
             WHERE r.created_at >= p.f AND r.created_at < p.t GROUP BY fa.k
  UNION ALL SELECT 'offers_waiting', fa.k, count(*) FROM public.bounty_requests r JOIN facts fa ON fa.id = r.bounty_id
             WHERE r.status::text = 'pending' AND fa.st = 'open' AND NOT fa.rem GROUP BY fa.k
  UNION ALL SELECT 'offers_unopened_24h', fa.k, count(*) FROM public.bounty_requests r JOIN facts fa ON fa.id = r.bounty_id
             WHERE r.status::text = 'pending' AND fa.st = 'open' AND NOT fa.rem AND r.poster_interacted_at IS NULL
               AND r.created_at < now() - interval '24 hours' GROUP BY fa.k
  UNION ALL SELECT 'hires', k, count(*) FROM facts, params p WHERE hired_at >= p.f AND hired_at < p.t GROUP BY k
  UNION ALL SELECT 'verified_completions', k, count(*) FROM facts, params p WHERE verified AND approved_at >= p.f AND approved_at < p.t GROUP BY k
  UNION ALL SELECT 'completed_not_verified', k, count(*) FROM facts WHERE st = 'completed' AND NOT verified GROUP BY k
  UNION ALL SELECT 'held', k, sum(v1 + v2 + v3) FROM held_amt GROUP BY k
  UNION ALL SELECT 'gmv_marked_completed', b.k, sum(fs.amount) FROM public.admin_bounty_financial_state fs JOIN b ON b.id = fs.bounty_id, params p
             WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor
               AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) >= p.f
               AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) < p.t GROUP BY b.k
  UNION ALL SELECT 'gmv_stripe_confirmed', b.k, sum(fs.amount) FROM public.admin_bounty_financial_state fs JOIN b ON b.id = fs.bounty_id, params p
             WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor AND fs.release_verified
               AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) >= p.f
               AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) < p.t GROUP BY b.k
  UNION ALL SELECT 'unconfirmed_completions', b.k, count(*) FROM public.admin_bounty_financial_state fs JOIN b ON b.id = fs.bounty_id
             WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor AND NOT fs.release_verified GROUP BY b.k
  UNION ALL SELECT CASE WHEN fe.event_type = 'bounty.posted' THEN 'new_posters' ELSE 'new_helpers' END,
                   CASE WHEN pr.id IS NULL THEN 'unknown' WHEN pr.is_internal IS TRUE THEN 'internal' ELSE 'external' END,
                   count(*)
              FROM (SELECT DISTINCT ON (e.actor_id, e.event_type) e.actor_id, e.event_type, e.occurred_at
                      FROM public.bounty_events e
                     WHERE e.event_type IN ('bounty.posted', 'application.submitted') AND e.actor_id IS NOT NULL
                     ORDER BY e.actor_id, e.event_type, e.occurred_at) fe
              LEFT JOIN public.profiles pr ON pr.id = fe.actor_id, params p
             WHERE fe.occurred_at >= p.f AND fe.occurred_at < p.t GROUP BY 1, 2
  -- funnel (cohort = created in window)
  UNION ALL SELECT 'funnel.published', k, count(*) FROM facts, params p WHERE created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.removed', k, count(*) FROM facts, params p WHERE rem AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.legit', k, count(*) FROM facts, params p WHERE NOT rem AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.got_offer', k, count(*) FROM facts, params p WHERE NOT rem AND has_offer AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.hired', k, count(*) FROM facts, params p WHERE NOT rem AND hired AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.submitted', k, count(*) FROM facts, params p WHERE NOT rem AND submitted AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.approved', k, count(*) FROM facts, params p WHERE NOT rem AND approved AND created_at >= p.f AND created_at < p.t GROUP BY k
  UNION ALL SELECT 'funnel.paid', k, count(*) FROM facts, params p WHERE NOT rem AND verified AND created_at >= p.f AND created_at < p.t GROUP BY k
  -- unclassed queues and failures: one row each under k = 'value'
  UNION ALL SELECT 'open_disputes', 'value', count(*) FROM public.bounty_disputes WHERE status::text IN ('open', 'pending', 'under_review', 'escalated')
  UNION ALL SELECT 'pending_reports', 'value', count(*) FROM public.reports WHERE status = 'pending'
  UNION ALL SELECT 'moderation_queue', 'value', count(*) FROM public.bounty_moderation WHERE state IN ('flagged', 'under_review')
  UNION ALL SELECT 'moderation_alerts', 'value', count(*) FROM public.moderation_alerts WHERE acknowledged_at IS NULL
  UNION ALL SELECT 'ops_alerts', 'value', count(*) FROM public.ops_alerts WHERE resolved_at IS NULL
  UNION ALL SELECT 'ops_alerts_failing', 'value', count(*) FROM public.ops_alerts WHERE resolved_at IS NULL AND cleared_at IS NULL
  UNION ALL SELECT 'ops_alerts_cleared', 'value', count(*) FROM public.ops_alerts WHERE resolved_at IS NULL AND cleared_at IS NOT NULL
  UNION ALL SELECT 'id_reviews', 'value', count(*) FROM public.profiles WHERE id_verification_status = 'pending'
  UNION ALL SELECT 'support_cases', 'value', count(*) FROM public.support_cases WHERE status IN ('open', 'contacted')
  UNION ALL SELECT 'review_queue', 'value', count(*) FROM public.trust_review_queue WHERE status IN ('open', 'in_progress')
  -- FIN-09: money findings only; the band is open, unacknowledged, non-info.
  UNION ALL SELECT 'reconciliation_findings', 'value', count(*) FROM public.reconciliation_findings WHERE resolved_at IS NULL AND finding_type NOT IN ('bounty_location_not_geocoded', 'bounty_liquidity_no_candidates', 'bounty_geocode_result') AND acknowledged_at IS NULL AND severity <> 'info'
  UNION ALL SELECT 'reconciliation_critical', 'value', count(*) FROM public.reconciliation_findings WHERE resolved_at IS NULL AND finding_type NOT IN ('bounty_location_not_geocoded', 'bounty_liquidity_no_candidates', 'bounty_geocode_result') AND severity = 'critical'
  UNION ALL SELECT 'reconciliation_open_total', 'value', count(*) FROM public.reconciliation_findings WHERE resolved_at IS NULL AND finding_type NOT IN ('bounty_location_not_geocoded', 'bounty_liquidity_no_candidates', 'bounty_geocode_result')
  UNION ALL SELECT 'listing_findings', 'value', count(*) FROM public.reconciliation_findings WHERE resolved_at IS NULL AND finding_type IN ('bounty_location_not_geocoded', 'bounty_liquidity_no_candidates', 'bounty_geocode_result')
  UNION ALL SELECT 'suspicious_listings', 'value', count(*) FROM public.admin_suspicious_listings()
  UNION ALL SELECT 'suspicious_offers', 'value', count(*) FROM public.admin_suspicious_applications()
  UNION ALL SELECT 'pending_withdrawals', 'value', count(*) FROM public.wallet_transactions WHERE type::text = 'withdrawal' AND status::text = 'pending'
  UNION ALL SELECT 'payment_failures', 'value', count(*) FROM public.bounty_events, params p
             WHERE event_type IN ('stripe.payment_intent.payment_failed', 'stripe.charge.failed') AND occurred_at >= p.f AND occurred_at < p.t
  UNION ALL SELECT 'payout_failures', 'value', count(*) FROM public.bounty_events, params p
             WHERE event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed') AND occurred_at >= p.f AND occurred_at < p.t
  UNION ALL SELECT 'failed_withdrawals', 'value', count(*) FROM public.wallet_transactions, params p
             WHERE type::text = 'withdrawal' AND status::text = 'failed' AND created_at >= p.f AND created_at < p.t
  UNION ALL SELECT 'webhook_failures', 'value', count(*) FROM public.stripe_events, params p
             WHERE status = 'failed' AND created_at >= p.f AND created_at < p.t
  UNION ALL SELECT 'webhook_backlog', 'value', count(*) FROM public.stripe_events
             WHERE processed IS NOT TRUE AND created_at < now() - interval '1 hour'
),
classed AS (
  SELECT m.metric, c.k, COALESCE(e.n, 0) AS n
    FROM (SELECT DISTINCT metric FROM expected WHERE k <> 'value') m
   CROSS JOIN (VALUES ('external'), ('internal'), ('unknown')) c(k)
    LEFT JOIN expected e ON e.metric = m.metric AND e.k = c.k
),
checks AS (
  -- classed overview metrics: each class's number, and the selected value
  SELECT c.metric || '.' || c.k AS check_name,
         (CASE WHEN c.metric LIKE 'funnel.%'
               THEN (SELECT fu FROM rpc) -> 'stages' -> substr(c.metric, 8) ->> c.k
               ELSE (SELECT o FROM rpc) -> 'metrics' -> c.metric ->> c.k END)::numeric AS rpc_value,
         c.n AS sql_value
    FROM classed c
  UNION ALL
  -- the headline value is the selected class's number
  SELECT c.metric || '.value',
         (CASE WHEN c.metric LIKE 'funnel.%'
               THEN (SELECT fu FROM rpc) -> 'stages' -> substr(c.metric, 8) ->> 'value'
               ELSE (SELECT o FROM rpc) -> 'metrics' -> c.metric ->> 'value' END)::numeric,
         c.n
    FROM classed c, params p WHERE c.k = p.cls
  UNION ALL
  SELECT e.metric || '.value', ((SELECT o FROM rpc) -> 'metrics' -> e.metric ->> 'value')::numeric, e.n
    FROM expected e WHERE e.k = 'value'
  UNION ALL
  SELECT 'sources.all_ok', (SELECT count(*) FROM jsonb_each((SELECT o FROM rpc) -> 'sources') s WHERE (s.value ->> 'ok')::boolean)::numeric,
         (SELECT count(*) FROM jsonb_each((SELECT o FROM rpc) -> 'sources'))::numeric
)
SELECT check_name, rpc_value, sql_value, rpc_value IS NOT DISTINCT FROM sql_value AS ok
  FROM checks
 ORDER BY ok, check_name;
