-- Removing a block between two people needs a reason and is logged (SEC-07).
--
-- Before this, the console deleted blocked_users rows directly through the
-- blocked_users_delete_admin policy: no reason, no record of who did it.
--
-- Adds admin_remove_block(p_blocker_id, p_blocked_id, p_reason): deletes the
-- pair and writes admin_action_log 'block_removed' (target = the person who
-- had blocked, metadata = the blocked person and when the block was made).
-- Removing a block that is already gone returns removed=false and writes
-- nothing.
--
-- Drops policy blocked_users_delete_admin, so the RPC is the only admin path.
-- People still remove their own blocks (blocked_users_delete_own unchanged).
--
-- Keys on the pair, not blocked_users.id: staging has an id column, prod
-- does not (checked 2026-12-11). The pair is UNIQUE on both.
--
-- ORDER: after 20261211150000 (action type 'block_removed').
-- DOWN: supabase/rollbacks/{staging,production}/20261211150400_admin_remove_block.down.sql

CREATE OR REPLACE FUNCTION public.admin_remove_block(
  p_blocker_id uuid,
  p_blocked_id uuid,
  p_reason     text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin  uuid := auth.uid();
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_since  timestamptz;
  v_log    uuid;
BEGIN
  PERFORM public.admin_assert_role();
  IF length(v_reason) = 0 OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'A reason of 1 to 500 characters is required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.blocked_users
   WHERE blocker_id = p_blocker_id AND blocked_id = p_blocked_id
  RETURNING created_at INTO v_since;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', false);
  END IF;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, reason, result, metadata)
  VALUES (
    v_admin, 'block_removed', p_blocker_id, v_reason, 'success',
    jsonb_build_object('blocker_id', p_blocker_id, 'blocked_id', p_blocked_id, 'blocked_since', v_since))
  RETURNING id INTO v_log;

  RETURN jsonb_build_object('removed', true, 'action_log_id', v_log);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_remove_block(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_remove_block(uuid, uuid, text) TO authenticated;

DROP POLICY IF EXISTS blocked_users_delete_admin ON public.blocked_users;
