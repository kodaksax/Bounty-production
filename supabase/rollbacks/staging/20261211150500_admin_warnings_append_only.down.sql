-- DOWN for 20261211150500_admin_warnings_append_only. Restores the FOR ALL
-- admin policy and the table grants as they were on 2026-12-11, and removes
-- the guard and RPC. The revoke columns are kept (they record decisions);
-- drop them by hand only if no warning was revoked.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_revoke_warning(uuid, text);
DROP TRIGGER IF EXISTS trg_admin_warnings_append_only ON public.admin_warnings;
DROP TRIGGER IF EXISTS trg_admin_warnings_no_truncate ON public.admin_warnings;
DROP FUNCTION IF EXISTS public.fn_admin_warnings_append_only();
DROP POLICY IF EXISTS "Admins can read warnings" ON public.admin_warnings;
DROP POLICY IF EXISTS "Admins can issue warnings" ON public.admin_warnings;
DROP POLICY IF EXISTS "Admins can manage warnings" ON public.admin_warnings;
CREATE POLICY "Admins can manage warnings" ON public.admin_warnings
  FOR ALL TO authenticated
  USING ((SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_admin()));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_warnings TO anon;
GRANT ALL ON public.admin_warnings TO authenticated;
-- ALTER TABLE public.admin_warnings DROP CONSTRAINT IF EXISTS admin_warnings_revoke_shape,
--   DROP COLUMN IF EXISTS revoked_at, DROP COLUMN IF EXISTS revoked_by, DROP COLUMN IF EXISTS revoke_reason;
COMMIT;
