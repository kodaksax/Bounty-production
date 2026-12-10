-- SEC-03 (Admin Operations Audit, 2026-12-01): admin_action_log and
-- payout_audit_log have admin-only SELECT policies
-- (admin_action_log_select_admin, payout_audit_log_select_admin:
-- TO authenticated USING (SELECT is_admin())) but production never granted
-- SELECT on the tables to authenticated, so the policies were unreachable and
-- the Audit Log screen could not show any admin action.
--
-- Staging had drifted the other way: authenticated held every privilege on
-- both tables (INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER). RLS stopped
-- row writes, but TRUNCATE bypasses RLS and payout_audit_log has no
-- no-truncate trigger.
--
-- Both environments end in the same state: authenticated may SELECT (RLS
-- limits that to admins), anon has nothing, all writes stay service-role.
--
-- Rollback: supabase/rollbacks/{staging,production}/<this file>.down.sql

REVOKE ALL ON public.admin_action_log FROM anon, authenticated;
REVOKE ALL ON public.payout_audit_log FROM anon, authenticated;

GRANT SELECT ON public.admin_action_log TO authenticated;
GRANT SELECT ON public.payout_audit_log TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.admin_action_log'::regclass AND relrowsecurity)
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.payout_audit_log'::regclass AND relrowsecurity) THEN
    RAISE EXCEPTION 'row-level security must be enabled on admin_action_log and payout_audit_log before granting SELECT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'admin_action_log'
                  AND policyname = 'admin_action_log_select_admin' AND qual ILIKE '%is_admin()%')
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'payout_audit_log'
                  AND policyname = 'payout_audit_log_select_admin' AND qual ILIKE '%is_admin()%') THEN
    RAISE EXCEPTION 'admin-only SELECT policies are missing; refusing to grant SELECT';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
              AND tablename IN ('admin_action_log', 'payout_audit_log')
              AND cmd IN ('SELECT', 'ALL')
              AND ('authenticated' = ANY (roles) OR 'public' = ANY (roles))
              AND policyname NOT IN ('admin_action_log_select_admin', 'payout_audit_log_select_admin')) THEN
    RAISE EXCEPTION 'an extra SELECT policy reaches authenticated on an admin log table; review before granting';
  END IF;
END
$$;
