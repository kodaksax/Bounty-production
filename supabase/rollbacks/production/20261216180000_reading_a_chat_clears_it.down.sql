-- Rollback for 20261216180000_reading_a_chat_clears_it.sql
--
-- Reading a chat no longer clears the bell, clients' own clocks stamp
-- last_read_at again, and a chat nobody has opened counts 0 unread again
-- (the body from 20261125180000, live on staging on 2026-12-16).
--
-- Compare production's live body before using this there. Nothing that was
-- marked read is put back.

BEGIN;

DROP TRIGGER IF EXISTS trg_clear_read_chat_notifications ON public.conversation_participants;
DROP TRIGGER IF EXISTS trg_stamp_conversation_read ON public.conversation_participants;
DROP FUNCTION IF EXISTS public.fn_clear_read_chat_notifications();
DROP FUNCTION IF EXISTS public.fn_stamp_conversation_read();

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
      WHEN m.last_read_at IS NULL THEN 0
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

-- Supabase's default privileges grant EXECUTE to anon explicitly, which a
-- REVOKE FROM public does not undo.
REVOKE ALL ON FUNCTION public.get_conversation_summaries() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_conversation_summaries() TO authenticated, service_role;

COMMIT;
