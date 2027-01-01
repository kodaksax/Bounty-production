-- Rollback for 20270101120000_chat_contact_pieces_and_profiles.sql
-- Restores fn_messages_contact_before_escrow as 20261227210000 defined it and
-- fn_chat_contact_info_kinds as 20261218130000 defined it, and removes the
-- profile trigger and the helper functions this migration added.

BEGIN;

DROP TRIGGER IF EXISTS trg_profiles_contact_in_public_fields ON public.profiles;
DROP FUNCTION IF EXISTS public.fn_profiles_contact_in_public_fields();
DROP FUNCTION IF EXISTS public.fn_profile_field_contact_kinds(text);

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

DROP FUNCTION IF EXISTS public.fn_chat_number_pieces_phone(uuid, uuid, uuid, timestamptz, text);
DROP FUNCTION IF EXISTS public.fn_contact_number_only_digits(text);

CREATE OR REPLACE FUNCTION public.fn_chat_contact_info_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_text  text;
  v_kinds text[];
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN ARRAY[]::text[];
  END IF;
  v_text := regexp_replace(p_text, 'support@bountyfinder\.app', ' ', 'gi');
  v_text := regexp_replace(v_text, '(?:\+?1[ .()-]*)?\(?949\)?[ .()-]*370[ .()-]*0909', ' ', 'g');
  SELECT COALESCE(array_agg(k ORDER BY k DESC), ARRAY[]::text[])   -- 'phone' before 'email'
    INTO v_kinds
  FROM unnest(public.fn_application_contact_info_kinds(v_text)) AS k
  WHERE k IN ('phone', 'email');
  RETURN v_kinds;
END;
$$;

COMMENT ON FUNCTION public.fn_chat_contact_info_kinds(text) IS
  'Phone/email found in a chat message (fn_application_contact_info_kinds minus links and Bounty''s own support contact). Internal.';

REVOKE ALL ON FUNCTION public.fn_chat_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_chat_contact_info_kinds(text) TO service_role;

COMMIT;
