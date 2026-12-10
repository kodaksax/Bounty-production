-- Reconciliation findings mean something again (Admin Operations Audit
-- 2026-12-01, FIN-09).
--
-- What was wrong (prod, read 2026-12-08):
--   * Open critical findings from Jul-Aug never cleared although their
--     withdrawals settled: 7 of the 9 open stuck_pending_withdrawal rows point
--     at a withdrawal that is completed with its Stripe payout paid.
--   * payout_pending_too_long had no finding key, so every 15-minute run
--     inserted a new row: 65 open rows for one payout in 16 hours, all for a
--     withdrawal that has since been paid.
--   * Geocode failures (bounty_location_not_geocoded) are filed as critical
--     and page as "Critical reconciliation finding"; they are listing
--     problems, not money.
--   * "Acknowledge" (admin-withdrawals acknowledge_finding) also resolved.
--   * The daily digest counted resolved rows that were never acknowledged.
--   * The 15-minute report said GREEN while comparing nothing; how much it
--     compared was not stored.
--
-- What changes:
--   1. category ('money' | 'listing') on every finding, set by a BEFORE INSERT
--      trigger from the finding type. A listing finding is never critical: it
--      is filed as warning with details.filed_severity = 'critical', so it no
--      longer pages through trg_reconciliation_findings_critical_alert.
--      Existing rows get their category; their severity is left as recorded.
--   2. payout_pending_too_long is keyed on its payout (one open row per payout).
--   3. fn_resolve_settled_findings(): closes a withdrawal finding once its
--      withdrawal is completed and its Stripe payout is paid (and, where the
--      finding names a payout, it is that payout). manually_paid is NOT
--      settled for this purpose: a person recorded it, a person resolves it.
--      Runs every 15 minutes (cron reconciliation-findings-auto-resolve, with
--      a job-health expectation so a stopped job raises an ops alert).
--   4. Acknowledge and resolve are separate admin RPCs:
--      admin_ack_reconciliation_finding(id, note) marks it seen and keeps it
--      open; admin_resolve_reconciliation_finding(id, note) closes it and
--      needs a note. Both log to admin_action_log (resolve under the existing
--      acknowledge_reconciliation_finding type with metadata.action =
--      'resolve': PR #1088 rewrites that CHECK constraint, so it is not
--      touched here).
--   5. admin_reconciliation_status() / admin_list_reconciliation_findings():
--      admin reads for the Reconciliation screen, including the latest
--      15-minute report with compared_items ("GREEN over 0 items" is shown as
--      not checked).
--   6. reconciliation_reports.compared_items / accounts_checked, written by
--      the reconciliation edge function from this release on (NULL before).
--   7. Digest: open, unacknowledged money findings only.
--   8. fn_admin_reconciliation_metrics() (dashboard): money findings only; the
--      band counts open, unacknowledged, non-info money findings. Listing
--      findings are reported separately.
--
-- Down: supabase/rollbacks/{staging,production}/20261208043834_reconciliation_findings_lifecycle.down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Category
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_reconciliation_finding_category(p_finding_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    -- A bounty that cannot be matched to nearby helpers: an operations
    -- problem with the listing. No money is wrong.
    WHEN p_finding_type IN ('bounty_location_not_geocoded', 'bounty_liquidity_no_candidates', 'bounty_geocode_result')
      THEN 'listing'
    ELSE 'money'
  END;
$function$;

ALTER TABLE public.reconciliation_findings
  ADD COLUMN IF NOT EXISTS category         text,
  ADD COLUMN IF NOT EXISTS auto_resolved_at timestamptz,
  ADD COLUMN IF NOT EXISTS acknowledge_note text;

UPDATE public.reconciliation_findings
   SET category = public.fn_reconciliation_finding_category(finding_type)
 WHERE category IS NULL;

ALTER TABLE public.reconciliation_findings
  ALTER COLUMN category SET DEFAULT 'money',
  ALTER COLUMN category SET NOT NULL;
ALTER TABLE public.reconciliation_findings
  DROP CONSTRAINT IF EXISTS reconciliation_findings_category_check;
ALTER TABLE public.reconciliation_findings
  ADD CONSTRAINT reconciliation_findings_category_check CHECK (category IN ('money', 'listing'));

COMMENT ON COLUMN public.reconciliation_findings.category IS
  'money: the ledger or Stripe may be wrong. listing: a bounty cannot be matched (geocode, no candidates); never critical. Set from finding_type on insert.';
COMMENT ON COLUMN public.reconciliation_findings.auto_resolved_at IS
  'Set when fn_resolve_settled_findings() closed it because its withdrawal settled in Stripe.';
COMMENT ON COLUMN public.reconciliation_findings.acknowledge_note IS
  'Optional note left when acknowledging. Acknowledging does not resolve.';

CREATE INDEX IF NOT EXISTS idx_reconciliation_findings_open_category
  ON public.reconciliation_findings (category, severity)
  WHERE resolved_at IS NULL;

CREATE OR REPLACE FUNCTION public.fn_reconciliation_finding_classify()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.category := public.fn_reconciliation_finding_category(NEW.finding_type);
  IF NEW.category <> 'money' AND NEW.severity = 'critical' THEN
    NEW.severity := 'warning';
    NEW.details  := COALESCE(NEW.details, '{}'::jsonb) || jsonb_build_object('filed_severity', 'critical');
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_reconciliation_finding_classify() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reconciliation_findings_classify ON public.reconciliation_findings;
CREATE TRIGGER trg_reconciliation_findings_classify
  BEFORE INSERT ON public.reconciliation_findings
  FOR EACH ROW EXECUTE FUNCTION public.fn_reconciliation_finding_classify();

-- ---------------------------------------------------------------------------
-- 2. One open payout_pending_too_long per payout
-- ---------------------------------------------------------------------------
-- Same function as 20260901140000 + later additions, with one new type.
CREATE OR REPLACE FUNCTION public.fn_reconciliation_finding_key(p_finding_type text, p_details jsonb, p_user_id uuid DEFAULT NULL::uuid)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  -- Detail key casing is NOT uniform across producers: the `reconciliation`
  -- Edge Function writes camelCase (transactionId, payoutId, accountId) while
  -- the DB-side run_withdrawal_reconciliation() writes snake_case
  -- (transaction_id, stripe_account_id). Both are accepted here rather than
  -- normalised at the source, because rewriting historical details would edit
  -- the audit record.
  SELECT CASE
    WHEN subject IS NULL OR btrim(subject) = '' THEN NULL
    ELSE p_finding_type || ':' || btrim(subject)
  END
  FROM (
    SELECT CASE p_finding_type
      WHEN 'orphan_stripe_payout'        THEN p_details->>'payoutId'
      WHEN 'orphan_ledger_withdrawal'    THEN p_details->>'payoutId'
      WHEN 'payout_id_never_recorded'    THEN p_details->>'payoutId'
      WHEN 'completed_withdrawal_without_payout'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stale_pending_withdrawal'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'withdrawal_missing_transfer_id'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stuck_pending_withdrawal'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'connect_account_mismatch'
        THEN COALESCE(p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'stripe_account_unreadable'
        THEN COALESCE(p_details->>'accountId', p_details->>'stripe_account_id')
      WHEN 'connect_account_balance_drift'
        THEN COALESCE(p_details->>'stripe_account_id', p_details->>'accountId', p_user_id::text)
      -- balance_drift is per user and its details carry only the amounts.
      WHEN 'balance_drift'
        THEN COALESCE(p_details->>'transaction_id', p_details->>'user_id', p_user_id::text)
      WHEN 'amount_mismatch'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'status_mismatch'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      -- 20261208043834 (FIN-09): one open row per slow payout, not one per run.
      WHEN 'payout_pending_too_long'
        THEN COALESCE(p_details->>'payoutId', p_details->>'transactionId', p_details->>'transaction_id')
      WHEN 'bounty_liquidity_no_candidates'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      WHEN 'bounty_location_not_geocoded'
        THEN COALESCE(p_details->>'bountyId', p_details->>'bounty_id')
      -- Rollups describe a set, not a row: one open rollup per type is correct.
      WHEN 'completed_withdrawal_without_payout_total' THEN p_finding_type
      WHEN 'completed_withdrawal_without_payout_grandfathered' THEN p_finding_type
      WHEN 'invariant_sweep_failed'      THEN p_finding_type
      WHEN 'platform_balance_drift'      THEN p_finding_type
      ELSE NULL
    END AS subject
  ) s;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Close a withdrawal finding once its withdrawal settles
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_resolve_settled_findings()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_n integer;
BEGIN
  WITH settled AS (
    SELECT f.id, wt.id AS tx_id, wt.stripe_payout_id
      FROM public.reconciliation_findings f
      JOIN public.wallet_transactions wt
        ON wt.id::text = COALESCE(f.details ->> 'transactionId', f.details ->> 'transaction_id')
     WHERE f.resolved_at IS NULL
       AND f.category = 'money'
       AND f.finding_type IN ('stuck_pending_withdrawal', 'stale_pending_withdrawal',
                              'withdrawal_missing_transfer_id', 'completed_withdrawal_without_payout',
                              'payout_pending_too_long', 'payout_id_never_recorded')
       AND wt.type::text = 'withdrawal'
       AND wt.status::text = 'completed'
       AND wt.stripe_payout_status = 'paid'
       AND wt.stripe_payout_id IS NOT NULL
       -- A finding about a specific payout closes only on THAT payout.
       AND (NOT (f.details ? 'payoutId') OR f.details ->> 'payoutId' = wt.stripe_payout_id)
  )
  UPDATE public.reconciliation_findings f
     SET resolved_at      = now(),
         auto_resolved_at = now(),
         resolved_by      = NULL,
         resolution       = format('Closed automatically: withdrawal %s settled in Stripe (payout %s paid).',
                                   s.tx_id, s.stripe_payout_id)
    FROM settled s
   WHERE f.id = s.id
     AND f.resolved_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_resolve_settled_findings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_resolve_settled_findings() TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, description)
VALUES ('reconciliation-findings-auto-resolve', interval '1 hour',
        'closes withdrawal findings whose withdrawal settled in Stripe (fn_resolve_settled_findings, every 15 min)')
ON CONFLICT (job_name) DO NOTHING;

DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'reconciliation-findings-auto-resolve';
  PERFORM cron.schedule('reconciliation-findings-auto-resolve', '7,22,37,52 * * * *',
    $$SELECT public.fn_resolve_settled_findings(); SELECT public.record_job_heartbeat('reconciliation-findings-auto-resolve');$$);
END
$do$;

-- ---------------------------------------------------------------------------
-- 4. Acknowledge and resolve are different things
-- ---------------------------------------------------------------------------
-- Acknowledge = "I have seen it". The finding stays open and keeps counting
-- as money at risk; it drops out of the "needs someone" band and the digest.
-- Idempotent: a second acknowledge keeps the first time and person.
CREATE OR REPLACE FUNCTION public.admin_ack_reconciliation_finding(p_id uuid, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v public.reconciliation_findings%ROWTYPE;
  v_first boolean;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO v FROM public.reconciliation_findings WHERE id = p_id FOR UPDATE;
  IF v.id IS NULL THEN
    RAISE EXCEPTION 'finding % not found', p_id USING ERRCODE = 'P0002';
  END IF;
  v_first := v.acknowledged_at IS NULL;

  IF v_first THEN
    UPDATE public.reconciliation_findings
       SET acknowledged_at  = now(),
           acknowledged_by  = auth.uid(),
           acknowledge_note = NULLIF(btrim(COALESCE(p_note, '')), '')
     WHERE id = p_id
    RETURNING * INTO v;

    INSERT INTO public.admin_action_log
      (admin_user_id, action_type, target_user_id, reason, result, metadata)
    VALUES (auth.uid(), 'acknowledge_reconciliation_finding', COALESCE(v.user_id, auth.uid()),
            COALESCE(v.acknowledge_note, 'Acknowledged (still open)'), 'success',
            jsonb_build_object('action', 'acknowledge', 'findingId', v.id, 'findingType', v.finding_type,
                               'category', v.category));
  END IF;

  RETURN to_jsonb(v);
END;
$function$;

-- Resolve = "dealt with". Needs a note. Resolving a resolved finding returns
-- it unchanged (idempotent).
CREATE OR REPLACE FUNCTION public.admin_resolve_reconciliation_finding(p_id uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v public.reconciliation_findings%ROWTYPE;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  PERFORM public.admin_assert_role();
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'a resolution note is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v FROM public.reconciliation_findings WHERE id = p_id FOR UPDATE;
  IF v.id IS NULL THEN
    RAISE EXCEPTION 'finding % not found', p_id USING ERRCODE = 'P0002';
  END IF;
  IF v.resolved_at IS NOT NULL THEN
    RETURN to_jsonb(v);
  END IF;

  UPDATE public.reconciliation_findings
     SET resolved_at     = now(),
         resolved_by     = auth.uid(),
         resolution      = v_note,
         acknowledged_at = COALESCE(acknowledged_at, now()),
         acknowledged_by = COALESCE(acknowledged_by, auth.uid())
   WHERE id = p_id
  RETURNING * INTO v;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, reason, result, metadata)
  VALUES (auth.uid(), 'acknowledge_reconciliation_finding', COALESCE(v.user_id, auth.uid()),
          'Resolved: ' || v_note, 'success',
          jsonb_build_object('action', 'resolve', 'findingId', v.id, 'findingType', v.finding_type,
                             'category', v.category));

  RETURN to_jsonb(v);
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5. Admin reads
-- ---------------------------------------------------------------------------
-- The latest 15-minute report (with what it compared) and open counts.
CREATE OR REPLACE FUNCTION public.admin_reconciliation_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_report jsonb;
  v_counts jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT jsonb_build_object(
           'run_at', r.run_at,
           'health', r.health,
           'compared_items', r.compared_items,
           'accounts_checked', r.accounts_checked,
           'error', r.error,
           'duration_ms', r.duration_ms,
           'minutes_since', round(extract(epoch FROM now() - r.run_at) / 60),
           'stale', r.run_at < now() - interval '45 minutes',
           -- GREEN over nothing is not a pass.
           'not_checked', r.health = 'GREEN' AND r.compared_items = 0)
    INTO v_report
    FROM public.reconciliation_reports r
   ORDER BY r.run_at DESC
   LIMIT 1;

  SELECT jsonb_build_object(
           'money_open',            count(*) FILTER (WHERE category = 'money'),
           'money_critical',        count(*) FILTER (WHERE category = 'money' AND severity = 'critical'),
           'money_warning',         count(*) FILTER (WHERE category = 'money' AND severity = 'warning'),
           'money_info',            count(*) FILTER (WHERE category = 'money' AND severity = 'info'),
           'money_acknowledged',    count(*) FILTER (WHERE category = 'money' AND acknowledged_at IS NOT NULL),
           'money_needs_someone',   count(*) FILTER (WHERE category = 'money' AND acknowledged_at IS NULL AND severity <> 'info'),
           'listing_open',          count(*) FILTER (WHERE category = 'listing'))
    INTO v_counts
    FROM public.reconciliation_findings
   WHERE resolved_at IS NULL;

  RETURN jsonb_build_object('generated_at', now(), 'last_report', v_report, 'counts', v_counts);
END;
$function$;

-- p_state: 'open' (default, newest problems first: unacknowledged, then by
-- severity) or 'resolved' (most recently resolved first).
CREATE OR REPLACE FUNCTION public.admin_list_reconciliation_findings(
  p_category text    DEFAULT 'money',
  p_state    text    DEFAULT 'open',
  p_limit    integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rows jsonb;
BEGIN
  PERFORM public.admin_assert_role();
  IF p_category NOT IN ('money', 'listing') THEN
    RAISE EXCEPTION 'p_category must be money or listing' USING ERRCODE = '22023';
  END IF;
  IF p_state NOT IN ('open', 'resolved') THEN
    RAISE EXCEPTION 'p_state must be open or resolved' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(f) - 'ord1' - 'ord2' - 'ord3' ORDER BY f.ord1, f.ord2, f.ord3 DESC), '[]'::jsonb)
    INTO v_rows
    FROM (
      SELECT x.id, x.finding_type, x.category, x.severity, x.user_id, x.details,
             x.run_at, x.first_seen_at, x.last_seen_at, x.occurrence_count,
             x.acknowledged_at, x.acknowledged_by, x.acknowledge_note,
             x.resolved_at, x.resolved_by, x.resolution, x.auto_resolved_at, x.auto_repaired,
             CASE WHEN p_state = 'open' THEN (x.acknowledged_at IS NOT NULL)::int ELSE 0 END AS ord1,
             CASE WHEN p_state = 'open'
                  THEN CASE x.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END
                  ELSE 0 END AS ord2,
             CASE WHEN p_state = 'open' THEN COALESCE(x.last_seen_at, x.run_at) ELSE x.resolved_at END AS ord3
        FROM public.reconciliation_findings x
       WHERE x.category = p_category
         AND ((p_state = 'open' AND x.resolved_at IS NULL) OR (p_state = 'resolved' AND x.resolved_at IS NOT NULL))
       ORDER BY ord1, ord2, ord3 DESC
       LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
    ) f;

  RETURN v_rows;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_ack_reconciliation_finding(uuid, text)               FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_resolve_reconciliation_finding(uuid, text)           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_reconciliation_status()                              FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_list_reconciliation_findings(text, text, integer)     FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_ack_reconciliation_finding(uuid, text)            TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resolve_reconciliation_finding(uuid, text)        TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reconciliation_status()                           TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_reconciliation_findings(text, text, integer)  TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. What the 15-minute report compared
-- ---------------------------------------------------------------------------
ALTER TABLE public.reconciliation_reports
  ADD COLUMN IF NOT EXISTS compared_items   integer,
  ADD COLUMN IF NOT EXISTS accounts_checked integer;
COMMENT ON COLUMN public.reconciliation_reports.compared_items IS
  'Stripe payouts + transfers listed, ledger withdrawals in the window and v3 releases this run examined. GREEN with 0 means nothing was checked. NULL before 20261208043834.';
COMMENT ON COLUMN public.reconciliation_reports.accounts_checked IS
  'Connected accounts whose payouts Stripe returned this run.';

-- ---------------------------------------------------------------------------
-- 7. Digest: open, unacknowledged money findings
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_digest_unresolved_findings()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_rows       jsonb;
  v_total      bigint;
  v_recipients uuid[];
BEGIN
  SELECT jsonb_agg(t ORDER BY t.n DESC), COALESCE(sum(t.n), 0)
  INTO v_rows, v_total
  FROM (
    SELECT
      finding_type,
      severity,
      count(*)     AS n,
      min(run_at)  AS oldest
    FROM public.reconciliation_findings
    WHERE resolved_at IS NULL
      AND acknowledged_at IS NULL
      AND category = 'money'
      AND severity IN ('warning', 'info')
      AND run_at < now() - INTERVAL '48 hours'
    GROUP BY finding_type, severity
  ) t;

  IF COALESCE(v_total, 0) = 0 THEN
    RETURN;
  END IF;

  v_recipients := public.fn_admin_recipient_ids();
  IF array_length(v_recipients, 1) IS NULL THEN
    RAISE WARNING 'fn_digest_unresolved_findings: no admin recipient; digest not sent';
    RETURN;
  END IF;

  INSERT INTO public.notifications_outbox (recipients, title, body, data)
  VALUES (
    to_jsonb(v_recipients),
    'Reconciliation digest',
    v_total || ' open money findings older than 48h that nobody has acknowledged',
    jsonb_build_object(
      'type',      'reconciliation_digest',
      'digest',    true,
      'total',     v_total,
      'breakdown', v_rows
    )
  );

EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_digest_unresolved_findings failed: %', SQLERRM;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 8. Dashboard counts (helper from 20261208042910)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_admin_reconciliation_metrics()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    -- The band: money findings nobody has picked up (info is known backlog).
    'reconciliation_findings',   jsonb_build_object('value', count(*) FILTER (
                                   WHERE category = 'money' AND acknowledged_at IS NULL AND severity <> 'info')),
    'reconciliation_critical',   jsonb_build_object('value', count(*) FILTER (
                                   WHERE category = 'money' AND severity = 'critical')),
    'reconciliation_open_total', jsonb_build_object('value', count(*) FILTER (WHERE category = 'money')),
    'listing_findings',          jsonb_build_object('value', count(*) FILTER (WHERE category = 'listing')))
    FROM public.reconciliation_findings
   WHERE resolved_at IS NULL;
$function$;
REVOKE ALL ON FUNCTION public.fn_admin_reconciliation_metrics() FROM PUBLIC, anon, authenticated;

COMMIT;
