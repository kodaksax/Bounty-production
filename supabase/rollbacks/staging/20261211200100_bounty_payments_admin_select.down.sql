-- Rollback for 20261211200100_bounty_payments_admin_select.sql (FIN-12).
-- Admins lose read access to card payments; the Money section's card rows
-- then come back empty (the RPCs read as SECURITY DEFINER and keep working).
BEGIN;
DROP POLICY IF EXISTS bounty_payments_select_admin ON public.bounty_payments;
COMMIT;
