-- Rollback for 20261216130000_chat_contact_block_no_sender_exemptions.sql
--
-- Puts back the 20261216120000 definitions, which let profiles.is_internal
-- senders through. To remove the chat block entirely, run
-- 20261216120000_chat_contact_block_before_escrow.down.sql instead.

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

  -- System rows and event cards (read through jsonb: no hard dependency on
  -- the columns existing).
  IF COALESCE(v_row->>'message_type', '') = 'system' OR v_row->>'event_type' IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_kinds := public.fn_chat_contact_info_kinds(NEW.text);
  IF cardinality(v_kinds) = 0 THEN
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = NEW.sender_id AND p.is_internal) THEN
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

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rpc_chat_contact_allowed(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL OR p_conversation_id IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.conversation_participants cp
    WHERE cp.conversation_id = p_conversation_id AND cp.user_id = v_uid
  ) THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.is_internal) THEN
    RETURN true;
  END IF;
  RETURN public.fn_chat_contact_allowed(p_conversation_id, v_uid);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_chat_contact_allowed(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_chat_contact_allowed(uuid) TO authenticated, service_role;

COMMIT;
