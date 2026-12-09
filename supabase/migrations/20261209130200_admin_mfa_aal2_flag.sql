-- SEC-05: let admin access require MFA (aal2), behind a flag that starts OFF.
--
-- Today one admin account exists on prod with 0 verified MFA factors, and
-- nothing in SQL or in the edge functions looks at the token's `aal` claim. A
-- stolen password is a full admin takeover.
--
-- This migration changes NO behaviour on its own: public.admin_security_config
-- starts with require_aal2 = false. Turning it on is a separate, deliberate
-- step done by the owner after enrolling TOTP:
--     select public.admin_set_require_aal2(true);
-- (service_role / owner only). With it ON:
--   * public.is_admin() is false unless the JWT has aal = 'aal2'. Every admin_*
--     RPC (admin_assert_role -> is_admin), every admin RLS policy and every
--     admin-aware trigger follows, so one switch covers all of SQL.
--   * the admin edge functions read the same flag (_shared/admin-auth.ts) and
--     answer 403 { code: 'mfa_required' }.
--
-- Also here (same function, same concern, since it is the live-record check):
--   * is_admin() additionally rejects a soft-deleted or banned auth.users row,
--     so banning an admin (admin-profiles sets ban_duration) cuts SQL access
--     at once instead of when the token expires.
--   * Evaluation order is pinned with CASE: the claim is tested first, so the
--     auth.users lookup and the config read only happen for tokens that
--     claim admin. Non-admin traffic (every policy evaluation) pays only the
--     claim parse it already paid.
--   * admin_assert_role() keeps SQLSTATE 42501 and the message 'admin role
--     required', and adds HINT 'mfa_required' when the caller IS an admin who
--     only lacks aal2, so the console can ask for the authenticator code
--     instead of showing a generic denial.
--
-- Lockout guard: admin_set_require_aal2(true) refuses while any active admin
-- has no verified MFA factor (p_force => true overrides). Disabling is always
-- allowed. A locked-out admin can still enrol TOTP (enrolment needs no admin
-- rights) and step up at the next sign-in.
--
-- Rollback: supabase/rollbacks/staging/20261209130200_admin_mfa_aal2_flag.down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- Flag storage: one row, readable only by service_role / definer functions.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_security_config (
  singleton    boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  require_aal2 boolean     NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.admin_security_config (singleton, require_aal2)
VALUES (true, false)
ON CONFLICT (singleton) DO NOTHING;

ALTER TABLE public.admin_security_config ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: clients get nothing. is_admin() and the setter are
-- SECURITY DEFINER (owner bypasses RLS) and edge functions use service_role.
REVOKE ALL ON TABLE public.admin_security_config FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON TABLE public.admin_security_config TO service_role;

COMMENT ON TABLE public.admin_security_config IS
  'Single-row admin security switches. require_aal2: admins must hold an aal2 (MFA) session. Flip with admin_set_require_aal2().';

-- ---------------------------------------------------------------------------
-- is_admin(): claim AND live record AND (flag => aal2)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT CASE
    WHEN COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'admin' THEN false
    WHEN NOT EXISTS (
           SELECT 1
             FROM auth.users u
            WHERE u.id = auth.uid()
              AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin'
              AND u.deleted_at IS NULL
              AND (u.banned_until IS NULL OR u.banned_until <= now())
         ) THEN false
    WHEN COALESCE((SELECT c.require_aal2 FROM public.admin_security_config c WHERE c.singleton), false)
         AND COALESCE(auth.jwt() ->> 'aal', '') <> 'aal2' THEN false
    ELSE true
  END;
$$;

COMMENT ON FUNCTION public.is_admin() IS
  'True only when the caller''s JWT carries app_metadata.role=admin, the live auth.users row still does (and is not deleted or banned), and, when admin_security_config.require_aal2 is on, the JWT is aal2. Use in admin RLS policies as (SELECT public.is_admin()). TO authenticated only: anon has no EXECUTE.';

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_admin() FROM anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- "Would be an admin, but needs MFA": error path only, never on a hot path.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_caller_needs_admin_mfa()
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
              AND u.deleted_at IS NULL
              AND (u.banned_until IS NULL OR u.banned_until <= now())
         )
     AND COALESCE((SELECT c.require_aal2 FROM public.admin_security_config c WHERE c.singleton), false)
     AND COALESCE(auth.jwt() ->> 'aal', '') <> 'aal2';
$$;

REVOKE ALL ON FUNCTION public.fn_caller_needs_admin_mfa() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_caller_needs_admin_mfa() FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_caller_needs_admin_mfa() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_assert_role(): same contract (42501 for non-admins), plus the hint.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_assert_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    IF public.fn_caller_needs_admin_mfa() THEN
      RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501', HINT = 'mfa_required';
    END IF;
    RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- The switch. service_role / owner only. Returns what it did.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_require_aal2(
  p_enabled boolean,
  p_force   boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_total   int;
  v_with    int;
  v_before  boolean;
BEGIN
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'p_enabled is required' USING ERRCODE = '22004';
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM auth.mfa_factors f
       WHERE f.user_id = u.id AND f.status = 'verified'
    ))
    INTO v_total, v_with
    FROM auth.users u
   WHERE COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin'
     AND u.deleted_at IS NULL
     AND (u.banned_until IS NULL OR u.banned_until <= now());

  IF p_enabled AND NOT p_force AND v_with < v_total THEN
    RAISE EXCEPTION
      'refusing to require aal2: % of % active admin accounts have no verified MFA factor (enrol them first, or pass p_force => true)',
      v_total - v_with, v_total
      USING ERRCODE = '55000';
  END IF;

  SELECT require_aal2 INTO v_before FROM public.admin_security_config WHERE singleton;
  UPDATE public.admin_security_config
     SET require_aal2 = p_enabled, updated_at = now()
   WHERE singleton;

  RETURN jsonb_build_object(
    'require_aal2_before', v_before,
    'require_aal2_after', p_enabled,
    'active_admins', v_total,
    'admins_with_verified_factor', v_with
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_require_aal2(boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_set_require_aal2(boolean, boolean) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_require_aal2(boolean, boolean) TO service_role;

COMMIT;
