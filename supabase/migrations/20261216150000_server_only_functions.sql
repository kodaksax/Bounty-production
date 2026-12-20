-- Functions and tables only the server should use (#1218, #1220).
--
-- `public` hands EXECUTE on every new function to the app's roles unless a
-- migration takes it back. Some did it for PUBLIC only, some environments lost
-- the change since, and nothing compared the result with what was meant. The
-- security gate now does (manifest.client_functions); this migration puts every
-- environment in the state it checks for.
--
-- 1. Jobs and senders that only the schedule, a trigger or an edge function
--    runs: no client may call them.
-- 2. is_blocked_pair answered "has A blocked B?" for any two people.
-- 3. write_client_log stays open, signed out too: sign-up failures are the logs
--    that matter most. It now has a budget, so it can't be used to fill the
--    table.
-- 4. A request to cancel is filed through request_bounty_cancellation only.
--    In some environments a poster could still insert one directly, and no flow
--    can finish that kind.
-- 5. The old public.users table, which nothing reads.
--
-- No behavior changes for anyone using the app or the website.
--
-- Rollback: supabase/rollbacks/production/20261216150000_server_only_functions.down.sql

-- ---------------------------------------------------------------------------
-- 1. Server-only functions
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    -- scheduled
    'public.fn_digest_unresolved_findings()',
    'public.fn_remind_pending_hunter_ratings()',
    'public.drain_analytics_person_outbox()',
    -- called by triggers and other elevated functions
    'public.enqueue_bundled_notification(jsonb,text,integer,text,text,jsonb,text)',
    'public.fn_compute_bounty_quality_score(uuid)',
    'public.assert_profile_balance_not_frozen(uuid)',
    -- left over: uuid versions from before dispute ids were numbers, a webhook
    -- relay nothing is attached to, and the cancellation RPC that
    -- request_bounty_cancellation replaced
    'public.fn_open_dispute_hold(uuid)',
    'public.fn_close_dispute_hold(uuid,text)',
    'public.notify_process_notification(jsonb)',
    'public.create_bounty_cancellation(uuid,text,text,uuid,text,text,text,numeric,numeric,text,timestamp with time zone)'
  ] LOOP
    IF to_regprocedure(f) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', to_regprocedure(f));
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', to_regprocedure(f));
    END IF;
  END LOOP;
END $$;

-- Its own check lets any caller but an ordinary signed-in one through.
REVOKE ALL ON FUNCTION public.fn_close_dispute_hold(integer, text) FROM PUBLIC, anon;

-- ---------------------------------------------------------------------------
-- 2. Who blocked whom
-- ---------------------------------------------------------------------------
-- Only elevated functions call it today, and they keep working. If a row-security
-- policy somewhere uses it directly, taking it away would break that table for
-- everyone, so then it stays and says so.
DO $$
DECLARE
  v_fn regprocedure := to_regprocedure('public.is_blocked_pair(uuid,uuid)');
  v_by text;
BEGIN
  IF v_fn IS NULL THEN
    RETURN;
  END IF;
  SELECT string_agg(p.polname || ' on ' || p.polrelid::regclass::text, ', ') INTO v_by
    FROM pg_depend d
    JOIN pg_policy p ON p.oid = d.objid
   WHERE d.classid = 'pg_policy'::regclass
     AND d.refclassid = 'pg_proc'::regclass
     AND d.refobjid = v_fn;
  IF v_by IS NOT NULL THEN
    RAISE WARNING 'is_blocked_pair is still open to signed-in callers: used by policy %', v_by;
  ELSE
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. A budget for client logs
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS client_logs_signed_out_idx
  ON public.client_logs (created_at DESC) WHERE user_id IS NULL;
CREATE INDEX IF NOT EXISTS client_logs_user_idx
  ON public.client_logs (user_id, created_at DESC) WHERE user_id IS NOT NULL;

-- Same signature, checks and grants as 20261204120000. Over budget, the line is
-- dropped without an error: a log must never fail the thing being logged. One
-- row marks that it happened.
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
DECLARE
  -- Per hour: one person's lines, and everyone's who is signed out.
  c_person     constant integer := 1000;
  c_signed_out constant integer := 3000;
  v_user  uuid := auth.uid();
  v_limit integer := CASE WHEN auth.uid() IS NULL THEN c_signed_out ELSE c_person END;
  v_used  integer;
BEGIN
  IF p_level NOT IN ('info', 'warn', 'error')
    OR p_message IS NULL
    OR length(trim(p_message)) = 0
    OR length(p_message) > 1_000
    OR octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > 16_384 THEN
    RAISE EXCEPTION 'Invalid client log payload' USING ERRCODE = '22023';
  END IF;

  IF v_user IS NULL THEN
    SELECT count(*) INTO v_used FROM (
      SELECT 1 FROM public.client_logs
       WHERE user_id IS NULL AND created_at > now() - interval '1 hour' LIMIT v_limit + 1) s;
  ELSE
    SELECT count(*) INTO v_used FROM (
      SELECT 1 FROM public.client_logs
       WHERE user_id = v_user AND created_at > now() - interval '1 hour' LIMIT v_limit + 1) s;
  END IF;

  IF v_used > v_limit THEN
    RETURN;
  ELSIF v_used = v_limit THEN
    INSERT INTO public.client_logs (level, message, metadata, user_id)
    VALUES ('warn', 'Client log budget used up for this hour; later lines were dropped',
            jsonb_build_object('limit', v_limit, 'signed_out', v_user IS NULL), v_user);
    RETURN;
  END IF;

  INSERT INTO public.client_logs (level, message, metadata, user_id)
  VALUES (p_level, p_message, coalesce(p_metadata, '{}'::jsonb), v_user);
END;
$$;

REVOKE ALL ON FUNCTION public.write_client_log(TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.write_client_log(TEXT, TEXT, JSONB) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Requests to cancel are filed by the RPC
-- ---------------------------------------------------------------------------
-- With row security on and no insert policy, every client insert is refused.
-- Found by what they do, because each environment has a different one. The
-- security gate holds this table to exactly no insert policies.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'bounty_cancellations' AND cmd = 'INSERT'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.bounty_cancellations', p.policyname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. public.users, from before profiles
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  p record;
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON public.users FROM PUBLIC, anon, authenticated;
  ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'users' LOOP
    EXECUTE format('DROP POLICY %I ON public.users', p.policyname);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
