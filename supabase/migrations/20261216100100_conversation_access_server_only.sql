-- Conversation access: only the server decides who is in a conversation (#1162).
--
-- Reading and sending messages are both decided by membership
-- (my_conversation_ids()), so whoever can write a membership row decides who
-- reads the thread. Clients could write one two ways:
--
--   1. INSERT into conversation_participants for themselves
--      (the policy allowed user_id = auth.uid()).
--   2. UPDATE their own membership row's conversation_id. The policy checks
--      only that the row is still theirs.
--
-- No released version of the app uses either: every thread is created by
-- rpc_create_conversation, rpc_get_or_create_dm_conversation or
-- fn_bounty_thread_id, which are SECURITY DEFINER and unaffected. So the
-- privileges go, instead of a narrower policy that has to be right forever:
--
--   conversations             no client INSERT or DELETE; UPDATE limited to the
--                             preview columns the app writes after sending
--                             (lib/services/message-service.ts). updated_at is
--                             also written by the update_conversation_on_message
--                             trigger, which runs as the sender.
--   conversation_participants no client INSERT or DELETE; UPDATE limited to the
--                             person's own view of the thread (read, hidden,
--                             muted), never conversation_id or user_id.
--   messages                  no client UPDATE. No released version edits a
--                             message, and chat is evidence in a dispute, so a
--                             sent message should not be rewritable without a
--                             trace. INSERT and DELETE are unchanged.
--
-- App versions before December 2026 try to delete conversations and
-- memberships from the phone when the account-deletion request fails. RLS
-- already removed nothing; it now answers with an error, which they log and
-- carry on from.
--
-- SELECT is unchanged for both roles; RLS still returns nothing to anon.
--
-- The website sends and reads messages through web-account with the service
-- role, so it is unaffected.
--
-- Rollback: supabase/rollbacks/{production,staging}/20261216100100_conversation_access_server_only.down.sql

BEGIN;

DROP POLICY IF EXISTS "Participants and owners can add conversation participants" ON public.conversation_participants;
DROP POLICY IF EXISTS "Users can add conversation participants" ON public.conversation_participants;
DROP POLICY IF EXISTS "Users can create conversations" ON public.conversations;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.conversations, public.conversation_participants, public.messages
  FROM PUBLIC, anon;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.conversations, public.conversation_participants
  FROM authenticated;

REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER
  ON public.messages
  FROM authenticated;

GRANT UPDATE (last_message, last_message_at, updated_at)
  ON public.conversations TO authenticated;

GRANT UPDATE (last_read_at, deleted_at, muted, left_at, updated_at)
  ON public.conversation_participants TO authenticated;

-- Say out loud what the policies already implied: the row stays the caller's.
DROP POLICY IF EXISTS "Users can update their own participant record" ON public.conversation_participants;
CREATE POLICY "Users can update their own participant record" ON public.conversation_participants
  FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Participants can update conversations" ON public.conversations;
CREATE POLICY "Participants can update conversations" ON public.conversations
  FOR UPDATE TO authenticated
  USING (id IN (SELECT public.my_conversation_ids()))
  WITH CHECK (id IN (SELECT public.my_conversation_ids()));

-- With no UPDATE privilege this policy can never apply; leaving it would
-- suggest message edits are supported.
DROP POLICY IF EXISTS "Users can update their own messages" ON public.messages;

-- Refuse to finish if a client role can still write who is in a conversation,
-- whatever grants or policies this environment had picked up.
DO $$
DECLARE
  v_role text;
  v_bad  text[] := '{}';
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_any_column_privilege(v_role, 'public.conversation_participants', 'INSERT')
       OR has_any_column_privilege(v_role, 'public.conversations', 'INSERT') THEN
      v_bad := v_bad || (v_role || ' can insert');
    END IF;
    IF has_column_privilege(v_role, 'public.conversation_participants', 'conversation_id', 'UPDATE')
       OR has_column_privilege(v_role, 'public.conversation_participants', 'user_id', 'UPDATE') THEN
      v_bad := v_bad || (v_role || ' can move a membership');
    END IF;
    IF has_any_column_privilege(v_role, 'public.messages', 'UPDATE') THEN
      v_bad := v_bad || (v_role || ' can edit a sent message');
    END IF;
  END LOOP;

  IF array_length(v_bad, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'conversation access is still writable by clients: %', array_to_string(v_bad, '; ');
  END IF;
END
$$;

COMMIT;
