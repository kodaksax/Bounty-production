-- admin_overview() and admin_completion_funnel(): every Dashboard and
-- Command Center headline number, computed server-side.
--
-- Admin Operations Audit 2026-12-01: DATA-01, DATA-02, DATA-03, UX-06,
-- DATA-12, DATA-14 (with 20261208025750_admin_metric_definitions.sql).
--
-- Why: the Dashboard counted profiles, bounties and wallet rows from the
-- client. RLS limits profiles to the admin's own row, so "Users" was 1; no
-- count separated internal/test accounts ("Completed 79" against 4 genuine);
-- held money was client arithmetic that counted platform fees and missed v2
-- Stripe money; and a failed read became 0 and an "all clear".
--
-- admin_overview(p_from, p_to, p_class)
--   SECURITY DEFINER, admin_assert_role() first, search_path pinned,
--   authenticated EXECUTE only (anon none).
--   Window [p_from, p_to) in UTC timestamps; default the last 30 days.
--   p_class: 'external' (default) | 'internal' | 'unknown' | 'all'.
--   Returns jsonb:
--     { generated_at, window: {from, to}, class,
--       sources: { <source>: {ok: true} | {ok: false, error: text} },
--       metrics: { <metric>: {value, external, internal, unknown}   -- split by class
--                | {value}                                          -- queues, failures
--                  ... } }
--   Each source is read inside its own exception block. A source that fails
--   reports ok=false with the error and its metrics are absent, never 0; the
--   other sources still return.
--   Queues and failures are not split by class: each item is work for an
--   operator whoever raised it.
--
-- admin_completion_funnel(p_from, p_to, p_class)
--   The central metric (DATA-14): bounties published in [p_from, p_to), then
--   removed by moderation (its own line), legit (= published - removed), and
--   among legit: got an offer, hired, submitted, approved, paid. "paid" is a
--   verified completion as defined in fn_admin_bounty_facts(). Stages are
--   counted independently (the audit's method), so a data problem such as a
--   submission with no hire shows up instead of being hidden by a cumulative
--   filter. On prod's external class the two methods agree.
--
-- Rollback: supabase/rollbacks/{staging,production}/20261208025854_admin_overview.down.sql
-- (drop the three functions added here; nothing else changes).

BEGIN;

-- Internal: turn {"external": {k: n}, "internal": {...}, "unknown": {...}}
-- into {k: {value, external, internal, unknown}} for each key.
CREATE OR REPLACE FUNCTION public.fn_admin_pivot_by_class(p_by jsonb, p_class text, p_keys text[])
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(jsonb_object_agg(k, jsonb_build_object(
           'value', CASE p_class
                      WHEN 'all' THEN e + i + u
                      WHEN 'internal' THEN i
                      WHEN 'unknown' THEN u
                      ELSE e
                    END,
           'external', e, 'internal', i, 'unknown', u)), '{}'::jsonb)
    FROM (
      SELECT k,
             COALESCE((p_by -> 'external' ->> k)::numeric, 0) AS e,
             COALESCE((p_by -> 'internal' ->> k)::numeric, 0) AS i,
             COALESCE((p_by -> 'unknown'  ->> k)::numeric, 0) AS u
        FROM unnest(p_keys) AS k
    ) s;
$function$;

REVOKE ALL ON FUNCTION public.fn_admin_pivot_by_class(jsonb, text, text[]) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_overview(
  p_from  timestamptz DEFAULT NULL,
  p_to    timestamptz DEFAULT NULL,
  p_class text        DEFAULT 'external'
)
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
                 WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor AND fs.stripe_confirmed
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_from
                   AND COALESCE(fs.completed_at AT TIME ZONE 'UTC', b.updated_at) <  v_to), 0) AS gmv_stripe_confirmed,
               count(*) FILTER (WHERE fs.marketplace_status = 'completed' AND NOT fs.is_for_honor
                                  AND NOT fs.stripe_confirmed) AS unconfirmed_completions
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
    SELECT count(*) INTO v_n FROM public.ops_alerts WHERE resolved_at IS NULL;
    v_metrics := v_metrics || jsonb_build_object('ops_alerts', jsonb_build_object('value', v_n));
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
    SELECT count(*), count(*) FILTER (WHERE severity = 'critical') INTO v_n, v_n2
      FROM public.reconciliation_findings WHERE resolved_at IS NULL;
    v_metrics := v_metrics
      || jsonb_build_object('reconciliation_findings', jsonb_build_object('value', v_n))
      || jsonb_build_object('reconciliation_critical', jsonb_build_object('value', v_n2));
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

CREATE OR REPLACE FUNCTION public.admin_completion_funnel(
  p_from  timestamptz DEFAULT NULL,
  p_to    timestamptz DEFAULT NULL,
  p_class text        DEFAULT 'external'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_to    timestamptz := COALESCE(p_to, now());
  v_from  timestamptz := COALESCE(p_from, date_trunc('year', COALESCE(p_to, now()) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
  v_class text        := COALESCE(p_class, 'external');
  v_by    jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  IF v_class NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'p_class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;
  IF v_from >= v_to THEN
    RAISE EXCEPTION 'p_from must be before p_to' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(jsonb_object_agg(cls, to_jsonb(s) - 'cls'), '{}'::jsonb) INTO v_by
    FROM (
      SELECT f.cls,
             count(*) AS published,
             count(*) FILTER (WHERE f.removed) AS removed,
             count(*) FILTER (WHERE NOT f.removed) AS legit,
             count(*) FILTER (WHERE NOT f.removed AND f.has_offer) AS got_offer,
             count(*) FILTER (WHERE NOT f.removed AND f.hired) AS hired,
             count(*) FILTER (WHERE NOT f.removed AND f.submitted) AS submitted,
             count(*) FILTER (WHERE NOT f.removed AND f.approved) AS approved,
             count(*) FILTER (WHERE NOT f.removed AND f.verified) AS paid
        FROM public.fn_admin_bounty_facts() f
       WHERE f.created_at >= v_from AND f.created_at < v_to
       GROUP BY f.cls
    ) s;

  RETURN jsonb_build_object(
    'generated_at', now(),
    'window', jsonb_build_object('from', v_from, 'to', v_to),
    'class', v_class,
    'stages', public.fn_admin_pivot_by_class(v_by, v_class,
      ARRAY['published', 'removed', 'legit', 'got_offer', 'hired', 'submitted', 'approved', 'paid'])
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_overview(timestamptz, timestamptz, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_completion_funnel(timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_overview(timestamptz, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_completion_funnel(timestamptz, timestamptz, text) TO authenticated;

COMMENT ON FUNCTION public.admin_overview(timestamptz, timestamptz, text) IS
  'Admin only. Dashboard/Command Center numbers for [p_from, p_to) by class, with a per-source ok/error flag. See 20261208025854.';
COMMENT ON FUNCTION public.admin_completion_funnel(timestamptz, timestamptz, text) IS
  'Admin only. Verified-completion funnel for bounties published in [p_from, p_to), by class. See 20261208025854.';

COMMIT;
