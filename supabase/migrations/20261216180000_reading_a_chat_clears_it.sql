-- Reading a chat clears what announced it, and a chat nobody has opened counts
-- as unread (#1193).
--
-- 1. The bell. Every message adds a "Message from ..." row to notifications,
--    and only tapping that row marked it read. Someone who read the chat and
--    answered still had the bell and the app icon counting it. Every client
--    records reading the same way: it writes its own
--    conversation_participants.last_read_at. Clearing the bell from that write
--    covers the website and the app versions already installed, not only the
--    next one.
--
-- 2. Whose clock. Clients sent last_read_at from their own clock while the
--    database stamps messages. A phone a few seconds slow left the message it
--    had just shown as unread; a fast one hid messages that came after. Any
--    write of last_read_at means "read now", so the server says when that is.
--
-- 3. The first message. get_conversation_summaries() answered 0 for a chat
--    that was never opened, so the first message from someone showed no unread
--    count in Messages or on the tab. The website's own fallback already
--    counted it. Only what a person wrote counts there: the server's event
--    cards ("Applied to this bounty.") have their own notices and would light
--    the badge for every application.
--
--    Chats were often read without being marked (a push, the bell and a job's
--    own thread never did), so a chat with no read time and only older messages
--    is not evidence that nobody read it. Those keep showing 0: only messages
--    sent after this shipped, and after the viewer's own last message, count.
--
-- Nothing is backfilled. Opening a chat, or the notification list, clears what
-- is already there.
--
-- Rollback: supabase/rollbacks/production/20261216180000_reading_a_chat_clears_it.down.sql

BEGIN;

-- ─── 2. The server says when ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_stamp_conversation_read()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.last_read_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stamp_conversation_read ON public.conversation_participants;
CREATE TRIGGER trg_stamp_conversation_read
  BEFORE UPDATE OF last_read_at ON public.conversation_participants
  FOR EACH ROW
  WHEN (NEW.last_read_at IS NOT NULL AND NEW.last_read_at IS DISTINCT FROM OLD.last_read_at)
  EXECUTE FUNCTION public.fn_stamp_conversation_read();

-- ─── 1. The bell follows ────────────────────────────────────────────────────
-- SECURITY DEFINER so it also works for the service role and needs no grant on
-- notifications. It only ever touches the rows of the person who read the chat.
CREATE OR REPLACE FUNCTION public.fn_clear_read_chat_notifications()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.notifications n
     SET read = true
   WHERE n.user_id = NEW.user_id
     AND n.read = false
     AND n.type = 'message'
     AND COALESCE(n.data ->> 'conversationId', n.data ->> 'conversation_id') = NEW.conversation_id::text;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Reading a chat must never fail because of the bell.
  RAISE WARNING 'fn_clear_read_chat_notifications: %', SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_clear_read_chat_notifications ON public.conversation_participants;
CREATE TRIGGER trg_clear_read_chat_notifications
  AFTER UPDATE OF last_read_at ON public.conversation_participants
  FOR EACH ROW
  WHEN (NEW.last_read_at IS NOT NULL AND NEW.last_read_at IS DISTINCT FROM OLD.last_read_at)
  EXECUTE FUNCTION public.fn_clear_read_chat_notifications();

-- Trigger functions need no EXECUTE grant to fire.
REVOKE ALL ON FUNCTION public.fn_stamp_conversation_read() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_clear_read_chat_notifications() FROM PUBLIC, anon, authenticated;

-- ─── 3. A chat nobody has opened ────────────────────────────────────────────
-- Same columns, order and meaning as 20261125180000 except unread_count for a
-- chat with no read time.
CREATE OR REPLACE FUNCTION public.get_conversation_summaries()
RETURNS TABLE (
  conversation_id        uuid,
  last_read_at           timestamptz,
  last_message_text      text,
  last_message_media_url text,
  last_message_at        timestamptz,
  unread_count           bigint,
  my_last_message_at     timestamptz,
  other_last_message_at  timestamptz
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH mine AS (
    SELECT cp.conversation_id, cp.last_read_at
    FROM public.conversation_participants cp
    WHERE cp.user_id = (SELECT auth.uid())
      AND cp.deleted_at IS NULL
  )
  SELECT
    m.conversation_id,
    m.last_read_at,
    lm.text,
    COALESCE(lm.media_url, lm.attachment_url),
    lm.created_at,
    CASE
      WHEN m.last_read_at IS NULL THEN (
        SELECT count(*)
        FROM public.messages x
        WHERE x.conversation_id = m.conversation_id
          AND x.created_at > GREATEST(timestamptz '2026-12-16 00:00:00+00', pm.my_last)
          AND x.sender_id <> (SELECT auth.uid())
          AND x.message_type IN ('text', 'image', 'file')
      )
      ELSE (
        SELECT count(*)
        FROM public.messages x
        WHERE x.conversation_id = m.conversation_id
          AND x.created_at > m.last_read_at
          AND x.sender_id <> (SELECT auth.uid())
      )
    END,
    pm.my_last,
    pm.other_last
  FROM mine m
  LEFT JOIN LATERAL (
    SELECT x.text, x.media_url, x.attachment_url, x.created_at
    FROM public.messages x
    WHERE x.conversation_id = m.conversation_id
    ORDER BY x.created_at DESC
    LIMIT 1
  ) lm ON true
  LEFT JOIN LATERAL (
    -- PERSON_MESSAGE_RULE (lib/utils/hired-phase.ts)
    SELECT
      max(x.created_at) FILTER (WHERE x.sender_id = (SELECT auth.uid()))  AS my_last,
      max(x.created_at) FILTER (WHERE x.sender_id <> (SELECT auth.uid())) AS other_last
    FROM public.messages x
    WHERE x.conversation_id = m.conversation_id
      AND x.message_type IN ('text', 'image', 'file')
      AND x.text !~ '^\s*Welcome! You''ve been selected for: '
  ) pm ON true
$$;

REVOKE ALL ON FUNCTION public.get_conversation_summaries() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_conversation_summaries() TO authenticated, service_role;

COMMIT;
