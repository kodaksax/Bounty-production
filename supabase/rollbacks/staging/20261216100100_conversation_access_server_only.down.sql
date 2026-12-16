-- Rollback for 20261216100100_conversation_access_server_only.sql (staging).
--
-- Gives clients back the right to write conversations, memberships and sent
-- messages, as before. No released app version uses it, so this should only be
-- needed if an unknown caller turns out to.
-- Staging's client role also held TRUNCATE, REFERENCES and TRIGGER on these
-- tables (baselined as dangerous_grant in supabase/security/rls-manifest.json).
-- They are not given back.

BEGIN;

REVOKE UPDATE (last_message, last_message_at, updated_at) ON public.conversations FROM authenticated;
REVOKE UPDATE (last_read_at, deleted_at, muted, left_at, updated_at) ON public.conversation_participants FROM authenticated;

GRANT INSERT, UPDATE, DELETE
  ON public.conversations, public.conversation_participants, public.messages
  TO anon, authenticated;

DROP POLICY IF EXISTS "Participants and owners can add conversation participants" ON public.conversation_participants;
CREATE POLICY "Participants and owners can add conversation participants" ON public.conversation_participants
  FOR INSERT
  WITH CHECK (
    (
      user_id = auth.uid()
      OR public.is_conversation_creator(conversation_id)
      OR public.is_user_participant(conversation_id, auth.uid())
    )
    AND NOT public.is_blocked_pair(auth.uid(), user_id)
    AND public.is_account_active(auth.uid())
  );

DROP POLICY IF EXISTS "Users can create conversations" ON public.conversations;
CREATE POLICY "Users can create conversations" ON public.conversations
  FOR INSERT
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users can update their own participant record" ON public.conversation_participants;
CREATE POLICY "Users can update their own participant record" ON public.conversation_participants
  FOR UPDATE
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Participants can update conversations" ON public.conversations;
CREATE POLICY "Participants can update conversations" ON public.conversations
  FOR UPDATE
  USING (id IN (SELECT public.my_conversation_ids()));

DROP POLICY IF EXISTS "Users can update their own messages" ON public.messages;
CREATE POLICY "Users can update their own messages" ON public.messages
  FOR UPDATE
  USING (sender_id = (SELECT auth.uid()));

COMMIT;
