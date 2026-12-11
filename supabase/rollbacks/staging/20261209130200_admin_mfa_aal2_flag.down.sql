-- Rollback for 20261209130200_admin_mfa_aal2_flag.sql
-- Restores is_admin() / admin_assert_role() to the 20261012120000 definitions
-- (claim AND live auth.users role). Drops the flag table and its two helpers.
-- Any aal2 requirement stops applying the moment this runs; flipping the flag
-- off first (select public.admin_set_require_aal2(false)) is not needed.

BEGIN;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (
           SELECT 1
             FROM auth.users u
            WHERE u.id = auth.uid()
              AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin'
         );
$$;

COMMENT ON FUNCTION public.is_admin() IS
  'True only when the caller''s JWT carries app_metadata.role=admin AND the live auth.users row still does. Use in admin RLS policies as (SELECT public.is_admin()).';

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_admin() FROM anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_assert_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.admin_set_require_aal2(boolean, boolean);
DROP FUNCTION IF EXISTS public.fn_caller_needs_admin_mfa();
DROP TABLE IF EXISTS public.admin_security_config;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261209130200';

COMMIT;
