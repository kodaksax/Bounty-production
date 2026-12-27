-- Rollback for 20261227210000_chat_contact_across_messages.sql
-- Restores fn_messages_contact_before_escrow exactly as 20261219120000 defined it.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_messages_contact_before_escrow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_row   jsonb := to_jsonb(NEW);
  v_old   jsonb;
  v_kinds text[];
BEGIN
  IF current_setting('bounty.allow_chat_contact', true) = 'on' THEN
    RETURN NEW;
  END IF;

  -- Only a change to what the message says or carries is checked (pinning,
  -- read receipts and the like are not).
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    IF NEW.text IS NOT DISTINCT FROM OLD.text
       AND v_row->'media_url' IS NOT DISTINCT FROM v_old->'media_url'
       AND v_row->'attachment_url' IS NOT DISTINCT FROM v_old->'attachment_url' THEN
      RETURN NEW;
    END IF;
  END IF;

  -- System rows and event cards (read through jsonb: no hard dependency on
  -- the columns existing).
  IF COALESCE(v_row->>'message_type', '') = 'system' OR v_row->>'event_type' IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_kinds := public.fn_chat_contact_info_kinds(NEW.text);
  IF public.fn_chat_link_present(NEW.text) THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;
  IF NULLIF(btrim(COALESCE(v_row->>'media_url', '')), '') IS NOT NULL
     OR NULLIF(btrim(COALESCE(v_row->>'attachment_url', '')), '') IS NOT NULL THEN
    v_kinds := v_kinds || 'attachment'::text;
  END IF;

  IF cardinality(v_kinds) = 0 THEN
    RETURN NEW;
  END IF;

  IF public.fn_chat_contact_allowed(NEW.conversation_id, NEW.sender_id) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'chat_contact_info_before_escrow'
    USING ERRCODE = 'check_violation',
          DETAIL  = array_to_string(v_kinds, ','),
          HINT    = 'Contact details, links, photos and files can be shared once the poster has hired you and the job''s money is held.';
END;
$$;

COMMENT ON FUNCTION public.fn_messages_contact_before_escrow() IS
  'BEFORE INSERT/UPDATE OF text, media_url, attachment_url on messages: refuses phone numbers, email addresses, links and attachments unless fn_chat_contact_allowed. See 20261218130000 and 20261219120000.';

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

COMMIT;
