-- Migration: dm_rpc_job_thread
--
-- STAGING: applied 2026-11-28 on the user's go (ledger version
-- 20261128120000). PRODUCTION: NOT applied; needs its own go.
-- Rollback: supabase/rollbacks/staging/20261128120000_dm_rpc_job_thread.down.sql
-- (restores the body that was live on staging before this ran).
-- Verified on staging after applying (helper 16 / poster 08): tap job -> tap
-- thread 7f75adc3, dry-cleaning job -> 7b03a55e, no job -> their oldest
-- conversation 70a81ce7; no conversation created; grants unchanged.
--
-- Why: every job has its own conversation (fn_bounty_thread_id,
-- 20261009000000), but rpc_get_or_create_dm_conversation matches on the PAIR
-- alone (LIMIT 1, no ORDER BY) and ignores p_bounty_id in its lookup. App
-- versions released before PR "thread per job" call it from the job screens,
-- so a helper's message about one job could land in another job's thread
-- (Whole-Job Test 2026-11-24: staging threads 33badfe0 / e99eb7fd hold a
-- "fixed the tap" message inside the dry-cleaning job's thread).
--
-- What changes (CREATE OR REPLACE of the live body; every check is kept):
--   1. With p_bounty_id given, and the pair being that job's poster plus a
--      person who made an offer on it or was chosen for it, return that job's
--      own thread: fn_bounty_thread_id(bounty, helper). This is the same
--      eligibility rpc_create_conversation uses (20261010000000), so old and
--      new apps land in the same thread.
--   2. Otherwise (no job id, or a job the two don't share as poster/helper),
--      the pair lookup is unchanged except for a deterministic ORDER BY:
--      the oldest conversation first (created_at, then id), instead of
--      whichever row the planner returned.
--
-- Not changed: the signature, SECURITY DEFINER, search_path, the grants
-- (CREATE OR REPLACE keeps them; re-stated below as the live ones are),
-- existing rows. No schema or RLS change. No message is moved.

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
  v_poster_id       UUID;
  v_helper_id       UUID;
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

  -- 1. A job the two share as poster and helper: that job's own thread.
  IF v_safe_bounty_id IS NOT NULL THEN
    SELECT COALESCE(b.poster_id, b.user_id) INTO v_poster_id
    FROM   public.bounties b
    WHERE  b.id = v_safe_bounty_id;

    IF v_poster_id IS NOT NULL AND v_poster_id IN (p_user_id, p_other_user_id) THEN
      v_helper_id := CASE WHEN v_poster_id = p_user_id THEN p_other_user_id ELSE p_user_id END;

      IF EXISTS (SELECT 1 FROM public.bounties b
                 WHERE b.id = v_safe_bounty_id AND b.accepted_by = v_helper_id)
         OR EXISTS (SELECT 1 FROM public.bounty_requests r
                    WHERE r.bounty_id = v_safe_bounty_id AND r.hunter_id = v_helper_id) THEN
        v_conversation_id := public.fn_bounty_thread_id(v_safe_bounty_id, v_helper_id);
        IF v_conversation_id IS NOT NULL THEN
          RETURN v_conversation_id;
        END IF;
      END IF;
    END IF;
  END IF;

  -- 2. No shared job: the pair's conversation, oldest first.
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
  ORDER  BY c.created_at ASC, c.id ASC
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
