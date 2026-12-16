-- Rollback for 20261215140000_bounty_payments_select_admin.sql
--
-- Production only. On staging the policy predates the migration (it was made
-- by hand), so dropping it there would take away access admins already had.
-- After this, admins read bounty_payments only through server-side code that
-- bypasses RLS, as before the migration.

BEGIN;

DROP POLICY IF EXISTS bounty_payments_select_admin ON public.bounty_payments;

COMMIT;
