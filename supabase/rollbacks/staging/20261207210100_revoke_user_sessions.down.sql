-- Rollback of 20261207210100_revoke_user_sessions.sql.
-- Deploy the previous admin-profiles first (it calls this function on
-- suspend and ban); otherwise suspend/ban return an error after saving the
-- status.

DROP FUNCTION IF EXISTS public.fn_revoke_user_sessions(uuid);
