-- Rollback for 20261219120000_chat_media_links_before_escrow.sql
-- Restores the chat trigger as 20261218130100 left it (phone and email only,
-- text changes only) and drops fn_chat_link_present.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_messages_contact_before_escrow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_row   jsonb := to_jsonb(NEW);
  v_kinds text[];
BEGIN
  IF current_setting('bounty.allow_chat_contact', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.text IS NOT DISTINCT FROM OLD.text THEN
    RETURN NEW;
  END IF;

  IF COALESCE(v_row->>'message_type', '') = 'system' OR v_row->>'event_type' IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_kinds := public.fn_chat_contact_info_kinds(NEW.text);
  IF cardinality(v_kinds) = 0 THEN
    RETURN NEW;
  END IF;

  IF public.fn_chat_contact_allowed(NEW.conversation_id, NEW.sender_id) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'chat_contact_info_before_escrow'
    USING ERRCODE = 'check_violation',
          DETAIL  = array_to_string(v_kinds, ','),
          HINT    = 'Phone numbers and email addresses can be shared once the poster has hired you and the job''s money is held.';
END;
$$;

COMMENT ON FUNCTION public.fn_messages_contact_before_escrow() IS
  'BEFORE INSERT/UPDATE OF text on messages: refuses phone numbers and email addresses unless fn_chat_contact_allowed. See 20261218130000.';

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a01_messages_contact_before_escrow ON public.messages;
CREATE TRIGGER a01_messages_contact_before_escrow
  BEFORE INSERT OR UPDATE OF text ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.fn_messages_contact_before_escrow();

DROP FUNCTION IF EXISTS public.fn_chat_link_present(text);

COMMIT;
