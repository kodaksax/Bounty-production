-- Migration: catch a phone number or email spread over several chat messages
-- Date: 2026-12-27
-- Rollback: supabase/rollbacks/production/20261227210000_chat_contact_across_messages.down.sql
--
-- WHY
--   On Dec 26, after the split-number fix (20261227120000) went live, two
--   accounts sent a helper a phone number as three and two short messages of
--   emoji digits ("550", "555", "5055"). Each message alone is too short to be
--   a phone number, so the chat block let every part through.
--
-- WHAT
--   Re-creates fn_messages_contact_before_escrow with the 20261219120000 body
--   plus one step: when a message has no phone or email of its own, the
--   sender's last 4 messages in the same conversation from the 30 minutes
--   before it are read together with it, in order, through the same detector
--   (fn_chat_contact_info_kinds). A phone or email counts only when this
--   message completes it, so an earlier message never blocks a new one on its
--   own. Escrow, Bounty's own support contact and every other rule are
--   unchanged: the refusal still applies only before money is held.
--   The live chat alert (supabase/functions/_shared/chat-contact-alerts.ts)
--   reads a sender's messages together the same way.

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
  v_prev  text;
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
  -- A number or address spread over several messages (20261227210000): on
  -- Dec 26 two accounts sent "550", "555", "5055" (emoji digits) as three
  -- messages, each too short to be a phone number. When this message has no
  -- phone or email itself, the sender's last 4 messages in this conversation
  -- from the 30 minutes before it are read with it, in order. A kind counts
  -- only when this message completes it (it is not in the earlier ones on
  -- their own), so an old message never blocks a new one.
  IF NOT ('phone' = ANY (v_kinds) OR 'email' = ANY (v_kinds))
     AND NULLIF(btrim(COALESCE(NEW.text, '')), '') IS NOT NULL THEN
    SELECT string_agg(p.text, ' ' ORDER BY p.created_at, p.id) INTO v_prev
      FROM (
        SELECT m.id, m.text, m.created_at
          FROM public.messages m
         WHERE m.conversation_id = NEW.conversation_id
           AND m.sender_id = NEW.sender_id
           AND m.id IS DISTINCT FROM NEW.id
           AND m.created_at <= COALESCE(NEW.created_at, now())
           AND m.created_at > COALESCE(NEW.created_at, now()) - interval '30 minutes'
           AND m.deleted_at IS NULL
           AND m.event_type IS NULL
           AND COALESCE(m.message_type::text, '') <> 'system'
           AND NULLIF(btrim(COALESCE(m.text, '')), '') IS NOT NULL
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 4
      ) p;
    IF v_prev IS NOT NULL THEN
      v_kinds := v_kinds || ARRAY(
        SELECT k FROM unnest(public.fn_chat_contact_info_kinds(v_prev || ' ' || NEW.text)) AS k
        WHERE NOT (k = ANY (public.fn_chat_contact_info_kinds(v_prev)))
          AND NOT (k = ANY (v_kinds))
      );
    END IF;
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
  'BEFORE INSERT/UPDATE OF text, media_url, attachment_url on messages: refuses phone numbers, email addresses, links and attachments unless fn_chat_contact_allowed. See 20261218130000, 20261219120000 and 20261227210000 (a number spread over several messages).';

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

COMMIT;
