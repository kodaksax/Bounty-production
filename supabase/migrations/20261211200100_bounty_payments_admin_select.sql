-- Admins can read card payments (Admin Operations Audit 2026-12-01, FIN-12).
--
-- What was wrong: bounty_payments (v2 card payments) had one SELECT policy,
-- bounty_payments_select_participant (poster or helper of the row). An admin
-- could not list them, so the console had no view of v2 money at all.
--
-- What this adds: bounty_payments_select_admin, SELECT only, for
-- authenticated callers where is_admin() is true. Same shape as
-- wallet_transactions_select_admin. No INSERT/UPDATE/DELETE change: every
-- write stays with the edge functions (service role). The participant policy
-- is unchanged, so a non-admin still sees only their own rows.
--
-- Checked 2026-12-11 on staging and prod: only the participant policy exists;
-- RLS is enabled.
--
-- Down: supabase/rollbacks/{staging,production}/20261211200100_bounty_payments_admin_select.down.sql

BEGIN;

DROP POLICY IF EXISTS bounty_payments_select_admin ON public.bounty_payments;
CREATE POLICY bounty_payments_select_admin
  ON public.bounty_payments
  FOR SELECT
  TO authenticated
  USING ((SELECT public.is_admin()));

COMMENT ON POLICY bounty_payments_select_admin ON public.bounty_payments IS
  'FIN-12 (20261211200100): admins read every card payment. Writes stay service-role only.';

COMMIT;
