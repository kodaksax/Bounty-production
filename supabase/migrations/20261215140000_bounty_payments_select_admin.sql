-- Admins can read every bounty payment (the admin console's payment views).
--
-- bounty_payments_select_admin was created by hand on staging, outside any
-- migration, so the repo, production and a fresh database didn't have it and
-- the staging RLS check flagged a second SELECT policy it couldn't account for
-- (multi_permissive:bounty_payments:SELECT). Its predicate on staging,
-- confirmed 2026-12-15, is (SELECT is_admin()): admins only.
--
-- This writes it down. It is the same shape as the other *_select_admin
-- policies in 20261209130000_admin_policies_use_is_admin.sql: authenticated
-- role, (SELECT public.is_admin()) so it is evaluated once per statement.
-- Permissive policies are ORed, so posters and hunters keep exactly the access
-- bounty_payments_select_participant gives them; this only adds admins.
--
-- Guarded: where the policy already exists (staging) this does nothing.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'bounty_payments'
      AND policyname = 'bounty_payments_select_admin'
  ) THEN
    CREATE POLICY bounty_payments_select_admin ON public.bounty_payments
      FOR SELECT
      TO authenticated
      USING ((SELECT public.is_admin()));
  END IF;
END
$$;
