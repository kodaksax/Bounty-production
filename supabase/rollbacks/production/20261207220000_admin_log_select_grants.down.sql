-- Rollback of 20261207220000_admin_log_select_grants.sql.
-- Restores production's pre-migration state: no client grants on either table.
-- The Audit Log screen goes back to "admin_action_log could not be read".

REVOKE SELECT ON public.admin_action_log FROM authenticated;
REVOKE SELECT ON public.payout_audit_log FROM authenticated;
