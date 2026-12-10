-- SEC-02 (Admin Operations Audit, 2026-12-01): suspend and ban only wrote
-- profiles.account_status, so a suspended or banned user kept every session
-- they had. admin-profiles now bans at the auth level (GoTrue banned_until)
-- on ban, and calls this function on suspend and ban to end every session.
--
-- GoTrue has no admin "sign this user out everywhere" endpoint (signOut needs
-- the user's own JWT), so sessions are deleted here. Deleting auth.sessions
-- cascades to auth.refresh_tokens (FK session_id ON DELETE CASCADE); refresh
-- tokens without a session are deleted explicitly. Access tokens already
-- issued stay valid until they expire (JWT expiry); RLS and the app's
-- account-status gate cover that window.
--
-- Backend only: service_role may execute it, clients may not. Not named
-- admin_* because it does not check is_admin(): the caller (admin-profiles)
-- has already checked the admin's JWT.
--
-- Rollback: supabase/rollbacks/{staging,production}/<this file>.down.sql

CREATE OR REPLACE FUNCTION public.fn_revoke_user_sessions(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_sessions integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user id is required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM auth.sessions s WHERE s.user_id = p_user_id;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;

  DELETE FROM auth.refresh_tokens r WHERE r.user_id = p_user_id::text;

  RETURN v_sessions;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_revoke_user_sessions(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.fn_revoke_user_sessions(uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_revoke_user_sessions(uuid) TO service_role;
