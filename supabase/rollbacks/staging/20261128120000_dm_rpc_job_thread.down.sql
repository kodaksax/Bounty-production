-- Rollback for 20261128120000_dm_rpc_job_thread.sql
--
-- Restores rpc_get_or_create_dm_conversation exactly as it was live on
-- staging on 2026-11-28 (pg_get_functiondef), which matches
-- 20260726000000_enforce_account_status.sql: pair lookup only, LIMIT 1 with
-- no ORDER BY, p_bounty_id used only when a new conversation is created.
-- No rows are touched by either direction.

CREATE OR REPLACE FUNCTION public.rpc_get_or_create_dm_conversation(
  p_user_id UUID,
  p_other_user_id UUID,
  p_bounty_id TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conversation_id UUID;
  v_caller_id       UUID := auth.uid();
  v_safe_bounty_id  UUID;
  v_lock_key        BIGINT;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'unauthenticated';
  END IF;

  IF v_caller_id != p_user_id AND v_caller_id != p_other_user_id THEN
    RAISE EXCEPTION 'unauthorized: caller must be one of the participants';
  END IF;

  IF p_user_id = p_other_user_id THEN
    RAISE EXCEPTION 'cannot create a DM conversation with yourself';
  END IF;

  PERFORM public.assert_account_active(v_caller_id);

  IF public.is_blocked_pair(p_user_id, p_other_user_id) THEN
    RAISE EXCEPTION 'cannot create or reopen a conversation with a blocked user'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_safe_bounty_id := CASE
      WHEN p_bounty_id IS NOT NULL
        AND p_bounty_id <> ''
        AND p_bounty_id <> 'undefined'
      THEN p_bounty_id::uuid
      ELSE NULL
    END;
  EXCEPTION WHEN invalid_text_representation THEN
    v_safe_bounty_id := NULL;
  END;

  v_lock_key := hashtext(
    LEAST(p_user_id::text, p_other_user_id::text)
    || ':'
    || GREATEST(p_user_id::text, p_other_user_id::text)
  );

  PERFORM pg_advisory_xact_lock(v_lock_key);

  SELECT cp1.conversation_id INTO v_conversation_id
  FROM   conversation_participants cp1
  JOIN   conversation_participants cp2
    ON  cp2.conversation_id = cp1.conversation_id
    AND cp2.user_id         = p_other_user_id
    AND cp2.deleted_at IS NULL
  JOIN   conversations c
    ON  c.id       = cp1.conversation_id
    AND c.is_group = false
  WHERE  cp1.user_id = p_user_id
  LIMIT  1;

  IF v_conversation_id IS NOT NULL THEN
    UPDATE conversation_participants
    SET    deleted_at = NULL
    WHERE  conversation_id = v_conversation_id
      AND  user_id IN (p_user_id, p_other_user_id)
      AND  deleted_at IS NOT NULL;

    RETURN v_conversation_id;
  END IF;

  INSERT INTO conversations (bounty_id, name, is_group, created_by)
  VALUES (v_safe_bounty_id, '', false, v_caller_id)
  RETURNING id INTO v_conversation_id;

  INSERT INTO conversation_participants (conversation_id, user_id)
  VALUES
    (v_conversation_id, p_user_id),
    (v_conversation_id, p_other_user_id)
  ON CONFLICT (conversation_id, user_id) DO NOTHING;

  RETURN v_conversation_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.rpc_get_or_create_dm_conversation(UUID, UUID, TEXT) TO authenticated;
