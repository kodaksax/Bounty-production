-- DOWN for 20261211150400_admin_remove_block. Restores the direct admin
-- DELETE policy as it was on 2026-12-11 and drops the RPC.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_remove_block(uuid, uuid, text);
DROP POLICY IF EXISTS blocked_users_delete_admin ON public.blocked_users;
CREATE POLICY blocked_users_delete_admin ON public.blocked_users
  FOR DELETE TO authenticated
  USING ((SELECT public.is_admin()));
COMMIT;
