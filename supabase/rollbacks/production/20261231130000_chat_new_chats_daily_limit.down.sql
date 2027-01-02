-- Rollback for 20261231130000_chat_new_chats_daily_limit.sql
-- Removes the daily new-chat limit. No data changes.

BEGIN;

DROP TRIGGER IF EXISTS a02_messages_new_chat_daily_limit ON public.messages;
DROP FUNCTION IF EXISTS public.fn_messages_new_chat_daily_limit();
DROP FUNCTION IF EXISTS public.fn_poster_has_paid_once(uuid);

COMMIT;
