-- Migration: no links, photos or files in chat until money is held
-- Date: 2026-12-19
-- Rollback: supabase/rollbacks/production/20261219120000_chat_media_links_before_escrow.down.sql
--
-- WHY
--   20261218130000 refuses phone numbers and email addresses in chat until
--   the poster and the hired helper have a job with money held. Links stayed
--   advisory and attachments were never checked, so a screenshot of a phone
--   number, a photo of a business card, a PDF or a link to another site still
--   moved people off Bounty before anything was held. The founder's call
--   (Dec 18): no photos, files or links in chat without escrow, and all of it
--   opens up once money is held.
--
-- THE RULE (same gate as 20261218130000: fn_chat_contact_allowed)
--   Before money is held, a chat message is refused when it carries any of:
--     * a phone number or email address (unchanged)
--     * a website link (fn_application_contact_info_kinds' 'link'), except
--       Bounty's own sites (bountyfinder.net, bountyfinder.app)
--     * an attachment (media_url or attachment_url set)
--   Same error ('chat_contact_info_before_escrow', check_violation), so apps
--   that already handle the phone/email refusal handle this one too. DETAIL
--   lists the kinds in this order: phone, email, link, attachment.
--
--   Still let through, as before: system rows and event cards, Bounty's
--   support email/phone, and the server-only escape
--     SET LOCAL bounty.allow_chat_contact = 'on';
--
-- Depends on: 20261218130000 + 20261218130100 (fn_chat_contact_allowed,
--   fn_chat_contact_info_kinds, the a01 trigger).

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.fn_chat_contact_allowed(uuid,uuid)') IS NULL
     OR to_regprocedure('public.fn_chat_contact_info_kinds(text)') IS NULL
     OR to_regprocedure('public.fn_application_contact_info_kinds(text)') IS NULL THEN
    RAISE EXCEPTION 'apply 20261218130000 and 20261218130100 first';
  END IF;
END $$;

-- ─── 1. Does a chat message carry a link to somewhere other than Bounty? ────
CREATE OR REPLACE FUNCTION public.fn_chat_link_present(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_text text;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN false;
  END IF;
  v_text := regexp_replace(p_text, 'support@bountyfinder\.app', ' ', 'gi');
  v_text := regexp_replace(v_text, '(?:https?://)?(?:[a-z0-9-]+\.)*bountyfinder\.(?:net|app)(?:/\S*)?', ' ', 'gi');
  RETURN 'link' = ANY (public.fn_application_contact_info_kinds(v_text));
END;
$$;

COMMENT ON FUNCTION public.fn_chat_link_present(text) IS
  'True when a chat message links somewhere other than Bounty''s own sites. Mirrors the link part of findChatContactInfo in lib/utils/chat-contact-rules.ts. Internal.';

REVOKE ALL ON FUNCTION public.fn_chat_link_present(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_chat_link_present(text) TO service_role;

-- ─── 2. The trigger function ────────────────────────────────────────────────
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

-- ─── 3. Fire on attachment changes too ──────────────────────────────────────
DROP TRIGGER IF EXISTS a01_messages_contact_before_escrow ON public.messages;
CREATE TRIGGER a01_messages_contact_before_escrow
  BEFORE INSERT OR UPDATE OF text, media_url, attachment_url ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.fn_messages_contact_before_escrow();

COMMIT;
