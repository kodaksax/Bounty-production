-- Rollback for 20261208042910_ops_alert_lifecycle.sql.
-- Restores fn_page_ops_alert / fn_check_job_health as of 20261021230000 and
-- admin_overview as of 20261208025854, then drops the helpers and columns.
-- Alerts auto-resolved while this was live stay resolved (their note says so).
-- The Dashboard reads ops_alerts_failing: roll the app back first, or it shows
-- "Couldn't check ops alerts".
BEGIN;

CREATE OR REPLACE FUNCTION public.fn_page_ops_alert(p_alert public.ops_alerts, p_reminder boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_title  text;
  v_body   text;
  v_result jsonb;
BEGIN
  IF p_reminder THEN
    v_title := '[Ops] Still open: ' || p_alert.alert_key;
    v_body  := p_alert.summary || format(' — open since %s, %s.',
                 to_char(p_alert.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'),
                 CASE WHEN p_alert.cleared_at IS NULL THEN 'still failing'
                      ELSE 'condition cleared ' || to_char(p_alert.cleared_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') END);
  ELSE
    v_title := '[Ops] Failing: ' || p_alert.alert_key;
    v_body  := p_alert.summary;
  END IF;
  v_body := v_body || ' Acknowledge or resolve it in Admin > Command Center.';

  v_result := public.fn_notify_admins(
    'reconciliation_alert', p_alert.severity, v_title, v_body,
    jsonb_build_object('ops_alert', true, 'alertKey', p_alert.alert_key,
                       'alertId', p_alert.id, 'reminder', p_reminder)
  );

  -- Stamped even when nobody was on the list, so an empty list costs one
  -- warning a day per alert rather than one every five minutes.
  UPDATE public.ops_alerts
     SET last_notified_at = now(),
         notify_count = notify_count + CASE WHEN COALESCE((v_result ->> 'recipients')::int, 0) > 0 THEN 1 ELSE 0 END
   WHERE id = p_alert.id;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_page_ops_alert(public.ops_alerts, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_check_job_health()
RETURNS TABLE (job_name text, last_ok timestamptz, max_silence interval, healthy boolean, probe_error text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  r         record;
  v_last    timestamptz;
  v_err     text;
  v_healthy boolean;
  v_alert   public.ops_alerts%ROWTYPE;
  v_summary text;
  v_cause   jsonb;
BEGIN
  FOR r IN SELECT * FROM public.job_health_expectations e WHERE e.enabled ORDER BY e.job_name LOOP
    v_last := NULL;
    v_err  := NULL;
    BEGIN
      IF r.probe_sql IS NULL THEN
        SELECT max(h.beat_at) INTO v_last FROM public.job_health h WHERE h.job_name = r.job_name;
      ELSE
        EXECUTE r.probe_sql INTO v_last;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;

    -- Never beaten: measure silence from registration instead of alerting at once.
    v_last    := COALESCE(v_last, CASE WHEN v_err IS NULL THEN r.registered_at END);
    v_healthy := v_err IS NULL AND v_last IS NOT NULL AND v_last > now() - r.max_silence;

    IF NOT v_healthy THEN
      v_summary := CASE
        WHEN v_err IS NOT NULL THEN format('%s: health probe errored: %s', r.job_name, v_err)
        ELSE format('%s: no successful run observed since %s (limit %s)',
                    r.job_name, to_char(v_last AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'), r.max_silence)
      END;

      v_cause := NULL;
      IF r.detail_sql IS NOT NULL THEN
        BEGIN
          EXECUTE r.detail_sql INTO v_cause;
        EXCEPTION WHEN OTHERS THEN
          v_cause := jsonb_build_object('detail_error', SQLERRM);
        END;
        IF v_cause ->> 'headline' IS NOT NULL THEN
          v_summary := v_summary || ' | cause: ' || (v_cause ->> 'headline');
        END IF;
      END IF;

      INSERT INTO public.ops_alerts (alert_key, summary, detail)
      VALUES (r.job_name, v_summary,
              jsonb_strip_nulls(jsonb_build_object(
                'last_ok', v_last, 'max_silence', r.max_silence::text,
                'probe_error', v_err, 'description', r.description, 'cause', v_cause)))
      ON CONFLICT (alert_key) WHERE resolved_at IS NULL
      DO UPDATE SET last_seen_at = now(),
                    summary      = EXCLUDED.summary,
                    detail       = EXCLUDED.detail,
                    occurrences  = ops_alerts.occurrences
                                   + CASE WHEN ops_alerts.cleared_at IS NOT NULL THEN 1 ELSE 0 END,
                    cleared_at   = NULL
      RETURNING * INTO v_alert;

      -- Page once when the alert opens. Repeats come from the reminder pass.
      IF v_alert.last_notified_at IS NULL THEN
        PERFORM public.fn_page_ops_alert(v_alert, false);
      END IF;
    ELSE
      -- Healthy again: note it, page nobody, leave it for a person to resolve.
      UPDATE public.ops_alerts a SET cleared_at = now()
       WHERE a.alert_key = r.job_name AND a.resolved_at IS NULL AND a.cleared_at IS NULL;
    END IF;

    job_name    := r.job_name;
    last_ok     := v_last;
    max_silence := r.max_silence;
    healthy     := v_healthy;
    probe_error := v_err;
    RETURN NEXT;
  END LOOP;

  -- Every open alert re-notifies 24h after the last page, unless someone
  -- acknowledged it within the last 24h.
  FOR v_alert IN
    SELECT * FROM public.ops_alerts a
     WHERE a.resolved_at IS NULL
       AND a.last_notified_at < now() - interval '24 hours'
       AND (a.acknowledged_at IS NULL OR a.acknowledged_at < now() - interval '24 hours')
     ORDER BY a.opened_at
  LOOP
    PERFORM public.fn_page_ops_alert(v_alert, true);
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_check_job_health() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_check_job_health() FROM anon, authenticated;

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

REVOKE ALL ON FUNCTION public.admin_overview(timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_overview(timestamptz, timestamptz, text) TO authenticated;

DROP FUNCTION IF EXISTS public.fn_admin_ops_alert_metrics();
DROP FUNCTION IF EXISTS public.fn_admin_reconciliation_metrics();
DROP INDEX IF EXISTS public.ops_alerts_key_auto_resolved_idx;
ALTER TABLE public.ops_alerts
  DROP COLUMN IF EXISTS auto_resolve,
  DROP COLUMN IF EXISTS auto_resolved_at,
  DROP COLUMN IF EXISTS reopened_at,
  DROP COLUMN IF EXISTS reopen_count;

COMMIT;
