-- Rollback for 20261216120000_chat_contact_block_before_escrow.sql
--
-- Removes the chat contact block. The chat goes back to the advisory warning
-- only. No data is touched. Old app builds keep working either way: without
-- rpc_chat_contact_allowed the app falls back to the warning.

BEGIN;

DROP TRIGGER IF EXISTS a01_messages_contact_before_escrow ON public.messages;
DROP FUNCTION IF EXISTS public.fn_messages_contact_before_escrow();
DROP FUNCTION IF EXISTS public.rpc_chat_contact_allowed(uuid);
DROP FUNCTION IF EXISTS public.fn_chat_contact_info_kinds(text);
DROP FUNCTION IF EXISTS public.fn_chat_contact_allowed(uuid, uuid);

COMMIT;
