-- Rollback of 20261207220000_admin_log_select_grants.sql.
-- Staging held ALL privileges for authenticated before this migration. That
-- state is not restored (it allowed TRUNCATE of payout_audit_log); this puts
-- staging back to production's pre-migration state instead.
-- The Audit Log screen goes back to "admin_action_log could not be read".

REVOKE SELECT ON public.admin_action_log FROM authenticated;
REVOKE SELECT ON public.payout_audit_log FROM authenticated;
