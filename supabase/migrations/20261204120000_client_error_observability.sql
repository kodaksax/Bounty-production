-- Client error observability (2026-12-04 error-handling initiative).
--
-- The app now writes one structured row per handled error through
-- write_client_log (metadata.schema = 'app_error_v1': code, category,
-- severity, priority P0-P3, outcome, workflow, operation, screen,
-- correlation_id, platform, environment, recovery). Metadata is redacted on
-- the device before it is sent (lib/utils/log-redaction.ts).
--
-- Until now nobody could read client_logs: it is REVOKE ALL with no policy,
-- so the admin analytics "Client errors" card always showed "unavailable".
-- This migration:
--   1. records the caller's user id on new rows (affected-user counts),
--   2. lets admins read client_logs (same JWT pattern as ops_alerts),
--   3. adds admin RPCs for a grouped summary and a daily trend,
--   4. adds a small triage table so a failure can be marked investigating,
--      resolved or ignored.
--
-- Retention: production already prunes client_logs after 30 days through
-- fn_prune_operational_logs (applied 2026-11-07 outside this repo's
-- migration history). Nothing here changes retention.
--
-- Not applied anywhere yet. Apply to staging first, then production with a
-- go. Rollback at the bottom.

-- ---------------------------------------------------------------------------
-- 1. Who hit the error
-- ---------------------------------------------------------------------------
ALTER TABLE public.client_logs ADD COLUMN IF NOT EXISTS user_id uuid;
CREATE INDEX IF NOT EXISTS client_logs_created_at_idx ON public.client_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS client_logs_app_error_idx
  ON public.client_logs ((metadata ->> 'code'), created_at DESC)
  WHERE metadata ->> 'schema' = 'app_error_v1';

-- Same signature and validation as 20260817000000; adds user_id. auth.uid()
-- reads the request's JWT claims, so it is the caller even inside a
-- SECURITY DEFINER function, and NULL for anonymous sessions.
CREATE OR REPLACE FUNCTION public.write_client_log(
  p_level TEXT,
  p_message TEXT,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_level NOT IN ('info', 'warn', 'error')
    OR p_message IS NULL
    OR length(trim(p_message)) = 0
    OR length(p_message) > 1_000
    OR octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > 16_384 THEN
    RAISE EXCEPTION 'Invalid client log payload' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.client_logs (level, message, metadata, user_id)
  VALUES (p_level, p_message, coalesce(p_metadata, '{}'::jsonb), auth.uid());
END;
$$;

REVOKE ALL ON FUNCTION public.write_client_log(TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.write_client_log(TEXT, TEXT, JSONB) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Admin read access (fixes the analytics "Client errors" card)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS client_logs_admin_read ON public.client_logs;
CREATE POLICY client_logs_admin_read ON public.client_logs FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));
GRANT SELECT ON public.client_logs TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Triage state per failure (fingerprint = code|workflow|operation)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.client_error_triage (
  fingerprint text PRIMARY KEY,
  status      text NOT NULL DEFAULT 'open'
              CHECK (status IN ('open', 'investigating', 'resolved', 'ignored')),
  note        text CHECK (note IS NULL OR length(note) <= 500),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.client_error_triage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_error_triage FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS client_error_triage_admin_read ON public.client_error_triage;
CREATE POLICY client_error_triage_admin_read ON public.client_error_triage FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));
GRANT SELECT ON public.client_error_triage TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Admin RPCs
-- ---------------------------------------------------------------------------

-- One row per failure, most urgent first. Occurrences include the reports the
-- client suppressed as duplicates (metadata.suppressed_since_last). A
-- 'resolved' failure that happens again after it was resolved shows as
-- regressed = true.
CREATE OR REPLACE FUNCTION public.admin_client_error_summary(p_hours integer DEFAULT 168)
RETURNS TABLE (
  fingerprint text,
  code text,
  category text,
  priority text,
  severity text,
  workflow text,
  operation text,
  outcome text,
  occurrences bigint,
  occurrences_24h bigint,
  affected_users bigint,
  first_seen timestamptz,
  last_seen timestamptz,
  last_correlation_id text,
  last_screen text,
  last_platform text,
  last_diagnostic text,
  triage_status text,
  triage_note text,
  regressed boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (public.is_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH rows AS (
    SELECT
      concat_ws('|', l.metadata ->> 'code', coalesce(l.metadata ->> 'workflow', ''), coalesce(l.metadata ->> 'operation', '')) AS fp,
      l.metadata ->> 'code' AS code,
      l.metadata ->> 'category' AS category,
      l.metadata ->> 'priority' AS priority,
      l.metadata ->> 'severity' AS severity,
      l.metadata ->> 'workflow' AS workflow,
      l.metadata ->> 'operation' AS operation,
      l.metadata ->> 'outcome' AS outcome,
      1 + coalesce(nullif(l.metadata ->> 'suppressed_since_last', '')::int, 0) AS weight,
      l.user_id,
      l.created_at,
      l.metadata ->> 'correlation_id' AS correlation_id,
      l.metadata ->> 'screen' AS screen,
      l.metadata ->> 'platform' AS platform,
      l.metadata ->> 'diagnostic' AS diagnostic
    FROM public.client_logs l
    WHERE l.metadata ->> 'schema' = 'app_error_v1'
      AND l.created_at > now() - make_interval(hours => greatest(1, least(p_hours, 24 * 90)))
  ),
  latest AS (
    SELECT DISTINCT ON (r.fp) r.fp, r.correlation_id, r.screen, r.platform, r.diagnostic,
           r.code, r.category, r.priority, r.severity, r.workflow, r.operation, r.outcome
    FROM rows r
    ORDER BY r.fp, r.created_at DESC
  ),
  agg AS (
    SELECT r.fp,
           sum(r.weight)::bigint AS occurrences,
           sum(r.weight) FILTER (WHERE r.created_at > now() - interval '24 hours')::bigint AS occurrences_24h,
           count(DISTINCT r.user_id)::bigint AS affected_users,
           min(r.created_at) AS first_seen,
           max(r.created_at) AS last_seen
    FROM rows r
    GROUP BY r.fp
  )
  SELECT a.fp, lt.code, lt.category, lt.priority, lt.severity, lt.workflow, lt.operation, lt.outcome,
         a.occurrences, coalesce(a.occurrences_24h, 0), a.affected_users, a.first_seen, a.last_seen,
         lt.correlation_id, lt.screen, lt.platform, lt.diagnostic,
         coalesce(t.status, 'open'), t.note,
         (t.status = 'resolved' AND a.last_seen > t.updated_at)
  FROM agg a
  JOIN latest lt ON lt.fp = a.fp
  LEFT JOIN public.client_error_triage t ON t.fingerprint = a.fp
  ORDER BY
    CASE WHEN coalesce(t.status, 'open') IN ('resolved', 'ignored') AND NOT (t.status = 'resolved' AND a.last_seen > t.updated_at) THEN 1 ELSE 0 END,
    CASE lt.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,
    a.last_seen DESC
  LIMIT 200;
END;
$$;

-- Daily counts by priority, for the trend strip.
CREATE OR REPLACE FUNCTION public.admin_client_error_trend(p_days integer DEFAULT 14)
RETURNS TABLE (day date, priority text, occurrences bigint, affected_users bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (public.is_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT (l.created_at AT TIME ZONE 'UTC')::date AS day,
         coalesce(l.metadata ->> 'priority', 'P3') AS priority,
         sum(1 + coalesce(nullif(l.metadata ->> 'suppressed_since_last', '')::int, 0))::bigint,
         count(DISTINCT l.user_id)::bigint
  FROM public.client_logs l
  WHERE l.metadata ->> 'schema' = 'app_error_v1'
    AND l.created_at > now() - make_interval(days => greatest(1, least(p_days, 90)))
  GROUP BY 1, 2
  ORDER BY 1, 2;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_client_error_triage(
  p_fingerprint text,
  p_status text,
  p_note text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_fingerprint IS NULL OR length(p_fingerprint) = 0 OR length(p_fingerprint) > 300 THEN
    RAISE EXCEPTION 'invalid fingerprint' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.client_error_triage (fingerprint, status, note, updated_by, updated_at)
  VALUES (p_fingerprint, p_status, p_note, auth.uid(), now())
  ON CONFLICT (fingerprint) DO UPDATE
    SET status = EXCLUDED.status,
        note = EXCLUDED.note,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at;
END;
$$;

-- New functions get EXECUTE for anon by default in this project; REVOKE FROM
-- PUBLIC alone does not remove it.
REVOKE ALL ON FUNCTION public.admin_client_error_summary(integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_client_error_trend(integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_set_client_error_triage(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_client_error_summary(integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_client_error_trend(integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_client_error_triage(text, text, text) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Rollback (run manually):
--   DROP FUNCTION IF EXISTS public.admin_set_client_error_triage(text, text, text);
--   DROP FUNCTION IF EXISTS public.admin_client_error_trend(integer);
--   DROP FUNCTION IF EXISTS public.admin_client_error_summary(integer);
--   DROP TABLE IF EXISTS public.client_error_triage;
--   DROP POLICY IF EXISTS client_logs_admin_read ON public.client_logs;
--   REVOKE SELECT ON public.client_logs FROM authenticated;
--   -- restore write_client_log from 20260817000000_secure_client_log_ingestion.sql
--   DROP INDEX IF EXISTS public.client_logs_app_error_idx;
--   DROP INDEX IF EXISTS public.client_logs_created_at_idx;
--   ALTER TABLE public.client_logs DROP COLUMN IF EXISTS user_id;
-- ---------------------------------------------------------------------------
