-- Rollback for 20261209130100_admin_functions_use_is_admin.sql
-- Puts the JWT-claim-only admin expressions back, patching the live
-- definitions in place (same technique as the forward migration), so
-- environment-specific bodies are left alone. Aborts if the expected
-- text is not found exactly once.

BEGIN;

DO $$
DECLARE
  r       record;
  v_oid   oid;
  v_def   text;
  v_count int;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public.fn_close_dispute_hold(integer,text)',                 'NOT public.is_admin()', $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$),
      ('public.fn_refund_wallet_escrow_for_dispute(integer)',        'NOT public.is_admin()', $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$),
      ('public.fn_release_wallet_escrow_for_dispute(integer)',       'NOT public.is_admin()', $o$COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin'$o$),
      ('public.enforce_dispute_audit_log_actor()',                   'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.log_dispute_status_change()',                         'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_bounties_guard_lifecycle()',                       'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_bounties_guard_paid_completion()',                 'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_bounty_disputes_guard()',                          'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_bounty_requests_guard_assignment()',               'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_completion_submissions_guard()',                   'public.is_admin()',     $o$COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'$o$),
      ('public.fn_bounty_moderation_visible(uuid,uuid,uuid,uuid)',   'public.is_admin()',     $o$((auth.jwt() -> 'app_metadata') ->> 'role') = 'admin'$o$)
    ) AS t(sig, cur_expr, old_expr)
  LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN
      RAISE NOTICE 'rollback: % not present, skipping', r.sig;
      CONTINUE;
    END IF;
    v_def   := pg_get_functiondef(v_oid);
    v_count := (length(v_def) - length(replace(v_def, r.cur_expr, ''))) / length(r.cur_expr);
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'rollback: expected exactly one "%" in %, found %', r.cur_expr, r.sig, v_count;
    END IF;
    EXECUTE replace(v_def, r.cur_expr, r.old_expr);
  END LOOP;
END;
$$;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261209130100';

COMMIT;
