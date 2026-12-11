-- SEC-04 (functions): admin checks inside functions stop trusting the JWT
-- claim alone.
--
-- Money-moving, and the reason this finding matters:
--   fn_close_dispute_hold(integer, text)
--   fn_refund_wallet_escrow_for_dispute(integer)
--   fn_release_wallet_escrow_for_dispute(integer)
-- each guard with
--     IF auth.role() = 'authenticated' THEN
--       IF COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin' THEN RAISE ...
-- so a revoked admin's still-valid token could keep releasing or refunding
-- dispute escrow. Now: IF NOT public.is_admin() THEN RAISE ... Same branch,
-- same error code (42501), same message. service_role / cron callers are not
-- 'authenticated', so they skip the check exactly as before.
--
-- Trigger guards and one RLS helper that grant admins a bypass or label the
-- actor 'admin' from the claim alone:
--   enforce_dispute_audit_log_actor, log_dispute_status_change,
--   fn_bounties_guard_lifecycle, fn_bounties_guard_paid_completion,
--   fn_bounty_disputes_guard, fn_bounty_requests_guard_assignment,
--   fn_completion_submissions_guard, fn_bounty_moderation_visible
-- A revoked admin no longer bypasses the guards, and the audit trail no longer
-- records their actions as 'admin'.
--
-- HOW: each function is patched in place. The live definition is read with
-- pg_get_functiondef(), exactly one occurrence of the old admin expression is
-- replaced, and the result is re-created. Nothing else in any body changes.
-- That matters because prod and staging bodies are not byte-identical (prod
-- bodies use CRLF, and fn_close_dispute_hold differs on prod), so shipping one
-- full body would silently rewrite the other environment's logic. If the old
-- expression is not found exactly once the migration aborts: it never guesses.
-- Functions absent on an environment are skipped with a NOTICE.
--
-- NOT touched, on purpose:
--   fn_approve_release_review   checks auth.users.raw_app_meta_data for a
--       passed-in admin id (service_role only, live record already used).
--   queue_signup_completed_event reads raw_app_meta_data->>'provider', not role.
--   fn_close_dispute_hold(uuid, text) (staging only, inert: disputes.id is
--       integer) has no admin check at all; reported in the PR, not changed.
--
-- Invoker-rights trigger guards now call is_admin(), which anon cannot EXECUTE.
-- An anon DML attempt on these tables used to end in 42501 from the guard or
-- from RLS; it still ends in 42501 (permission denied for function is_admin).
--
-- Rollback: supabase/rollbacks/staging/20261209130100_admin_functions_use_is_admin.down.sql

BEGIN;

DO $$
DECLARE
  r       record;
  v_oid   oid;
  v_def   text;
  v_count int;
  v_src   text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      -- signature, old expression (must occur exactly once), replacement
      ('public.fn_close_dispute_hold(integer,text)',
         $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$, 'NOT public.is_admin()'),
      ('public.fn_refund_wallet_escrow_for_dispute(integer)',
         $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$, 'NOT public.is_admin()'),
      ('public.fn_release_wallet_escrow_for_dispute(integer)',
         $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$, 'NOT public.is_admin()'),
      ('public.enforce_dispute_audit_log_actor()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.log_dispute_status_change()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_bounties_guard_lifecycle()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_bounties_guard_paid_completion()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_bounty_disputes_guard()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_bounty_requests_guard_assignment()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_completion_submissions_guard()',
         $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$, 'public.is_admin()'),
      ('public.fn_bounty_moderation_visible(uuid,uuid,uuid,uuid)',
         $o$((auth.jwt() -> 'app_metadata') ->> 'role') = 'admin'$o$, 'public.is_admin()')
    ) AS t(sig, old_expr, new_expr)
  LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN
      RAISE NOTICE 'admin functions: % not present, skipping', r.sig;
      CONTINUE;
    END IF;

    v_def   := pg_get_functiondef(v_oid);
    v_count := (length(v_def) - length(replace(v_def, r.old_expr, ''))) / length(r.old_expr);
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'admin functions: expected exactly one admin-claim check in %, found %', r.sig, v_count;
    END IF;

    EXECUTE replace(v_def, r.old_expr, r.new_expr);

    -- Re-read what is actually live now.
    SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_oid;
    IF v_src ~ 'app_metadata' OR v_src !~ 'public\.is_admin\(\)' THEN
      RAISE EXCEPTION 'admin functions: % was not rewritten as expected', r.sig;
    END IF;
  END LOOP;
END;
$$;

-- Guard: apart from is_admin() itself, no function in public may read the
-- admin claim from the JWT directly.
DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, E'\n')
    INTO v_left
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname <> 'is_admin'
     AND p.prosrc ~ 'auth\.jwt\(\)\s*(->|->>)\s*''app_metadata'''
     AND p.prosrc ~ '''admin''';
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION E'functions still read the admin claim directly:\n%', v_left;
  END IF;
END;
$$;

COMMIT;
