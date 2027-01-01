-- Migration: contact details sent one or two digits at a time, and on profiles
-- Date: 2027-01-01
-- Rollback: supabase/rollbacks/production/20270101120000_chat_contact_pieces_and_profiles.down.sql
--
-- WHY
--   Widens the chat contact rule (20261218130000 and follow-ups) to numbers
--   sent in more, smaller pieces than 20261227210000 reads, and applies the
--   same detection to the public profile fields.
--
-- WHAT
--   1. fn_contact_number_only_digits(text): the digits of a message that is
--      only a number (digits, look-alike digits, number words, separators),
--      or NULL when it says anything else.
--   2. fn_chat_number_pieces_phone(...): true when the sender's number-only
--      messages in this conversation from the last 60 minutes (up to 20,
--      deleted ones included, since the other person already saw them),
--      followed by this one, end in a US-style phone number of 10 digits
--      (or 11 starting with 1). At least two messages must be involved, and
--      this message must complete the number.
--   3. fn_messages_contact_before_escrow: the 20261227210000 body plus that
--      check. Everything else is unchanged; the refusal still applies only
--      before money is held.
--   4. fn_chat_contact_info_kinds: the 20261218130000 body plus double
--      circled and negative circled digits, which NFKC leaves alone.
--   5. Profiles: trigger trg_profiles_contact_in_public_fields refuses a
--      save that puts a phone number, email address or link into about,
--      display_name, location or skills (the fields public_profiles shows).
--      Only a field that changes is checked, so a profile saved before this
--      migration keeps working until that field is edited. An admin fix can
--      set bounty.allow_profile_contact = 'on' for its transaction.
--      Username is not checked (generated usernames can hold 10 digits).
--
-- ORDER
--   Apply after 20261227210000 (it replaces that trigger function). No edge
--   function depends on it. The app's friendly copy for the profile refusal
--   ships with the same PR; older app builds show their generic
--   "couldn't save" text.

BEGIN;

-- ─── 1. Digits of a number-only message ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_contact_number_only_digits(p_text text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_words  constant text[] := ARRAY['zero','one','two','three','four','five','six','seven','eight','nine'];
  c_tens   constant text[] := ARRAY['twenty','thirty','forty','fourty','fifty','sixty','seventy','eighty','ninety','ninty'];
  c_tens_d constant text[] := ARRAY['2','3','4','4','5','6','7','8','9','9'];
  c_teens  constant text[] := ARRAY['ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
  v text;
  i int;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN NULL;
  END IF;
  v := normalize(p_text, NFKC);
  -- Keycap parts, variation selectors and invisible characters.
  v := regexp_replace(v, '[\uFE0E\uFE0F\u20E3\u200B-\u200F\u2028\u2029\u2060\uFEFF\u00AD]', '', 'g');
  v := replace(v, chr(128287), '10');
  v := replace(v, '❿', '10');
  v := replace(v, '➉', '10');
  v := replace(v, '➓', '10');
  v := replace(v, '⓾', '10');
  FOR i IN 11..20 LOOP
    v := replace(v, chr(9451 + i - 11), i::text);   -- ⓫ (U+24EB) .. ⓴ (U+24F4)
  END LOOP;
  v := translate(v, '❶❷❸❹❺❻❼❽❾➀➁➂➃➄➅➆➇➈➊➋➌➍➎➏➐➑➒⓵⓶⓷⓸⓹⓺⓻⓼⓽⓿٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹',
                    '12345678912345678912345678912345678900123456789' || '0123456789');
  v := lower(v);
  v := regexp_replace(v, '([0-9])([a-z])', '\1 \2', 'g');
  v := regexp_replace(v, '([a-z])([0-9])', '\1 \2', 'g');
  -- Number words, read the way the detector reads them (20261223120000):
  -- "eighty one" / "eighty-one" is 81, "eighty" is 80, "twelve" is 12.
  FOR i IN 1..10 LOOP
    v := regexp_replace(v, '\y' || c_words[i] || '\y', '#' || (i - 1)::text, 'g');
  END LOOP;
  FOR i IN 1..array_length(c_tens, 1) LOOP
    v := regexp_replace(v, '\y' || c_tens[i] || '[ \t-]+#([1-9])(?![0-9])', '#' || c_tens_d[i] || '\1', 'g');
    v := regexp_replace(v, '\y' || c_tens[i] || '\y', '#' || c_tens_d[i] || '0', 'g');
  END LOOP;
  FOR i IN 1..array_length(c_teens, 1) LOOP
    v := regexp_replace(v, '\y' || c_teens[i] || '\y', '#' || (i + 9)::text, 'g');
  END LOOP;
  -- Anything but digits, spaces and punctuation means the message says more
  -- than a number, so it is not a piece.
  IF v ~ '[[:alpha:]]' THEN
    RETURN NULL;
  END IF;
  v := regexp_replace(v, '[^0-9]', '', 'g');
  RETURN NULLIF(v, '');
END;
$$;

COMMENT ON FUNCTION public.fn_contact_number_only_digits(text) IS
  'Digits of a message that is only a number (digits, look-alike digits, number words, separators), else NULL. Used to read a phone number sent in pieces (20270101120000). Internal.';

REVOKE ALL ON FUNCTION public.fn_contact_number_only_digits(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_contact_number_only_digits(text) TO service_role;

-- ─── 2. Does this message complete a number sent in pieces? ────────────────
CREATE OR REPLACE FUNCTION public.fn_chat_number_pieces_phone(
  p_conversation_id uuid,
  p_sender_id uuid,
  p_message_id uuid,
  p_at timestamptz,
  p_text text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_cur    text := public.fn_contact_number_only_digits(p_text);
  v_pieces text[];
  v_tail   text;
  i        int;
BEGIN
  IF v_cur IS NULL OR length(v_cur) > 11 THEN
    RETURN false;
  END IF;
  SELECT COALESCE(array_agg(d ORDER BY created_at, id), ARRAY[]::text[]) INTO v_pieces
    FROM (
      SELECT m.id, m.created_at, public.fn_contact_number_only_digits(m.text) AS d
        FROM public.messages m
       WHERE m.conversation_id = p_conversation_id
         AND m.sender_id = p_sender_id
         AND m.id IS DISTINCT FROM p_message_id
         AND m.created_at <= p_at
         AND m.created_at > p_at - interval '60 minutes'
         AND m.event_type IS NULL
         AND COALESCE(m.message_type::text, '') <> 'system'
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT 20
    ) recent
   WHERE d IS NOT NULL;
  v_tail := v_cur;
  FOR i IN REVERSE coalesce(array_length(v_pieces, 1), 0)..1 LOOP
    v_tail := v_pieces[i] || v_tail;
    EXIT WHEN length(v_tail) > 11;
    IF (length(v_tail) = 10 AND v_tail ~ '^[2-9][0-9]{2}[2-9]')
       OR (length(v_tail) = 11 AND v_tail ~ '^1[2-9][0-9]{2}[2-9]') THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

COMMENT ON FUNCTION public.fn_chat_number_pieces_phone(uuid, uuid, uuid, timestamptz, text) IS
  'True when this message, after the sender''s number-only messages in the conversation from the last 60 minutes, completes a 10-digit (or 1 + 10) US phone number. Internal (20270101120000).';

REVOKE ALL ON FUNCTION public.fn_chat_number_pieces_phone(uuid, uuid, uuid, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_chat_number_pieces_phone(uuid, uuid, uuid, timestamptz, text) TO service_role;

-- ─── 3. The chat trigger function ──────────────────────────────────────────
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
  -- A number sent in small pieces (20270101120000): number-only messages
  -- from the last 60 minutes are read as one run of digits ending in this
  -- message.
  IF NOT ('phone' = ANY (v_kinds))
     AND public.fn_chat_number_pieces_phone(NEW.conversation_id, NEW.sender_id, NEW.id,
                                            COALESCE(NEW.created_at, now()), NEW.text) THEN
    v_kinds := v_kinds || 'phone'::text;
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
  'BEFORE INSERT/UPDATE OF text, media_url, attachment_url on messages: refuses phone numbers, email addresses, links and attachments unless fn_chat_contact_allowed. See 20261218130000, 20261219120000, 20261227210000 (a number spread over several messages) and 20270101120000 (a number sent one or two digits at a time).';

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

-- ─── 4. Chat detector wrapper: more look-alike digits ───────────────────────
CREATE OR REPLACE FUNCTION public.fn_chat_contact_info_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_text  text;
  v_kinds text[];
  i       int;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN ARRAY[]::text[];
  END IF;
  v_text := regexp_replace(p_text, 'support@bountyfinder\.app', ' ', 'gi');
  v_text := regexp_replace(v_text, '(?:\+?1[ .()-]*)?\(?949\)?[ .()-]*370[ .()-]*0909', ' ', 'g');
  -- Double circled and negative circled digits (20270101120000), which NFKC
  -- and the detector's own look-alike list leave alone.
  v_text := replace(v_text, '⓾', '10');
  FOR i IN 11..20 LOOP
    v_text := replace(v_text, chr(9451 + i - 11), i::text);   -- ⓫ .. ⓴
  END LOOP;
  v_text := translate(v_text, '⓵⓶⓷⓸⓹⓺⓻⓼⓽⓿', '1234567890');
  SELECT COALESCE(array_agg(k ORDER BY k DESC), ARRAY[]::text[])   -- 'phone' before 'email'
    INTO v_kinds
  FROM unnest(public.fn_application_contact_info_kinds(v_text)) AS k
  WHERE k IN ('phone', 'email');
  RETURN v_kinds;
END;
$$;

COMMENT ON FUNCTION public.fn_chat_contact_info_kinds(text) IS
  'Phone/email found in a chat message or profile field (fn_application_contact_info_kinds minus links and Bounty''s own support contact; double circled digits folded, 20270101120000). Internal.';

REVOKE ALL ON FUNCTION public.fn_chat_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_chat_contact_info_kinds(text) TO service_role;

-- ─── 5. Profiles: no contact details in the public fields ──────────────────
CREATE OR REPLACE FUNCTION public.fn_profile_field_contact_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_kinds text[];
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN ARRAY[]::text[];
  END IF;
  v_kinds := public.fn_chat_contact_info_kinds(p_text);
  IF public.fn_chat_link_present(p_text) THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;
  RETURN v_kinds;
END;
$$;

COMMENT ON FUNCTION public.fn_profile_field_contact_kinds(text) IS
  'Phone, email and link in one public profile field (Bounty''s own support contact and sites allowed). Internal (20270101120000).';

REVOKE ALL ON FUNCTION public.fn_profile_field_contact_kinds(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_profile_field_contact_kinds(text) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_profiles_contact_in_public_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_fields text[] := ARRAY[]::text[];
  v_kinds  text[] := ARRAY[]::text[];
  v_found  text[];
  v_skills text;
  v_old_skills text;
BEGIN
  IF current_setting('bounty.allow_profile_contact', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.about IS DISTINCT FROM OLD.about THEN
    v_found := public.fn_profile_field_contact_kinds(NEW.about);
    IF cardinality(v_found) > 0 THEN v_fields := v_fields || 'about'::text; v_kinds := v_kinds || v_found; END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.display_name IS DISTINCT FROM OLD.display_name THEN
    v_found := public.fn_profile_field_contact_kinds(NEW.display_name);
    IF cardinality(v_found) > 0 THEN v_fields := v_fields || 'display_name'::text; v_kinds := v_kinds || v_found; END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.location IS DISTINCT FROM OLD.location THEN
    v_found := public.fn_profile_field_contact_kinds(NEW.location);
    IF cardinality(v_found) > 0 THEN v_fields := v_fields || 'location'::text; v_kinds := v_kinds || v_found; END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.skills IS DISTINCT FROM OLD.skills THEN
    -- Each skill is read on its own line, so "plumbing" and "555" in two
    -- skills never join into one number by accident.
    IF jsonb_typeof(NEW.skills) = 'array' THEN
      SELECT string_agg(e, E'\n') INTO v_skills FROM jsonb_array_elements_text(NEW.skills) AS e;
    ELSE
      v_skills := NEW.skills #>> '{}';
    END IF;
    v_found := public.fn_profile_field_contact_kinds(v_skills);
    IF cardinality(v_found) > 0 THEN v_fields := v_fields || 'skills'::text; v_kinds := v_kinds || v_found; END IF;
  END IF;

  IF cardinality(v_fields) = 0 THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'profile_contact_info'
    USING ERRCODE = 'check_violation',
          DETAIL  = (SELECT string_agg(DISTINCT k, ',') FROM unnest(v_kinds) AS k),
          HINT    = array_to_string(v_fields, ',');
END;
$$;

COMMENT ON FUNCTION public.fn_profiles_contact_in_public_fields() IS
  'BEFORE INSERT/UPDATE OF about, display_name, location, skills on profiles: refuses a phone number, email address or link in a public profile field (20270101120000). DETAIL lists the kinds, HINT the fields. Admin fixes can set bounty.allow_profile_contact = on.';

REVOKE ALL ON FUNCTION public.fn_profiles_contact_in_public_fields() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_contact_in_public_fields ON public.profiles;
CREATE TRIGGER trg_profiles_contact_in_public_fields
  BEFORE INSERT OR UPDATE OF about, display_name, location, skills ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.fn_profiles_contact_in_public_fields();

COMMIT;
