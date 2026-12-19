-- Migration: no phone numbers or email addresses in chat until money is held
-- Date: 2026-12-16
-- Rollback: supabase/rollbacks/production/20261218130000_chat_contact_block_before_escrow.down.sql
--
-- WHY
--   Until now the chat only warned ("Edit / Send anyway", #887). People used
--   "Send anyway", or disguised the details so the warning never fired (the
--   Dec 15 case: "<handle>@gmail . com", then "four one zero 5 five…"). Once
--   two people swap numbers before any money is held, the job can leave
--   Bounty and lose escrow, disputes and refunds.
--
-- THE RULE (one place, enforced on every insert path: the app, the website's
--   web-account function, the Fastify API, raw PostgREST)
--   A chat message whose text contains a PHONE NUMBER or an EMAIL ADDRESS is
--   refused, unless the sender and another member of that chat are the
--   poster and the hired helper of a job that is in progress (or has a
--   pending cancellation request) AND whose money is held right now
--   (fn_bounty_funding_held: v1 wallet escrow, v2 authorized/captured Stripe
--   payment, v3 funding). That is the same "money is held" rule the Call
--   button uses (#1054).
--
--   Detection is fn_application_contact_info_kinds from #1084 (offer
--   messages): it already undoes the usual disguises (spelled-out digits,
--   "(at)", "[dot]", "name at gmail dot com", "gmail . com", full-width
--   characters, zero-width characters). Links are NOT blocked in chat (job
--   photos, product links, maps); the app keeps warning about them.
--
--   Not checked:
--     * system rows (message_type = 'system', or event cards with event_type)
--     * staff senders (profiles.is_internal): concierge messages pass on a
--       client's number on purpose
--     * Bounty's own support email and phone, which anyone may mention
--     * an UPDATE that doesn't change the text (pinning, read status)
--   Existing messages are never touched or re-checked.
--
-- REFUSAL
--   SQLSTATE 23514 (check_violation), message 'chat_contact_info_before_escrow',
--   DETAIL = the kinds found ('phone', 'email', or 'phone,email'). The app
--   matches the message text, keeps the draft, and explains.
--
-- Maintenance escape (per transaction, service role / postgres only):
--   SET LOCAL bounty.allow_chat_contact = 'on';
--
-- Depends on: fn_application_contact_info_kinds (20261207120000 + 20261207190000)
--             fn_bounty_funding_held           (20261002180000)

BEGIN;

-- ─── 0. Preconditions ───────────────────────────────────────────────────────
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(f, ', ') INTO v_missing
  FROM (VALUES ('public.fn_application_contact_info_kinds(text)'),
               ('public.fn_bounty_funding_held(uuid)')) AS x(f)
  WHERE to_regprocedure(f) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'chat contact block: missing function(s): %. Apply 20261002180000, 20261207120000 and 20261207190000 first.', v_missing;
  END IF;

  SELECT string_agg(c, ', ') INTO v_missing
  FROM (VALUES ('public.messages.text'), ('public.messages.sender_id'),
               ('public.messages.conversation_id'),
               ('public.conversation_participants.user_id'),
               ('public.bounties.accepted_by'), ('public.bounties.poster_id'),
               ('public.profiles.is_internal')) AS x(c)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = split_part(c, '.', 1)
      AND table_name   = split_part(c, '.', 2)
      AND column_name  = split_part(c, '.', 3));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'chat contact block: missing column(s): %', v_missing;
  END IF;
END $$;

-- ─── 1. Is contact allowed in this chat for this sender? (internal) ─────────
CREATE OR REPLACE FUNCTION public.fn_chat_contact_allowed(p_conversation_id uuid, p_sender_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.conversation_participants cp
    JOIN public.bounties b
      ON b.accepted_by IS NOT NULL
     AND b.status::text IN ('in_progress', 'cancellation_requested')
     AND (
          (COALESCE(b.poster_id, b.user_id) = p_sender_id AND b.accepted_by = cp.user_id)
       OR (b.accepted_by = p_sender_id AND COALESCE(b.poster_id, b.user_id) = cp.user_id)
     )
    WHERE cp.conversation_id = p_conversation_id
      AND cp.user_id <> p_sender_id
      AND public.fn_bounty_funding_held(b.id)
  );
$$;

COMMENT ON FUNCTION public.fn_chat_contact_allowed(uuid, uuid) IS
  'True when the sender and another member of this chat are the poster and hired helper of an in-progress (or cancellation-requested) job whose money is held right now. Internal: no visibility check, never granted to clients.';

REVOKE ALL ON FUNCTION public.fn_chat_contact_allowed(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_chat_contact_allowed(uuid, uuid) TO service_role;

-- ─── 2. Which contact kinds does a chat message carry? (internal) ───────────
-- Phone and email only (links stay advisory in chat). Bounty's own support
-- email and phone (lib/constants/support.ts) are removed first.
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

-- ─── 3. The trigger ─────────────────────────────────────────────────────────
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

COMMENT ON FUNCTION public.fn_messages_contact_before_escrow() IS
  'BEFORE INSERT/UPDATE OF text on messages: refuses phone numbers and email addresses unless fn_chat_contact_allowed. See 20261218130000.';

REVOKE ALL ON FUNCTION public.fn_messages_contact_before_escrow() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a01_messages_contact_before_escrow ON public.messages;
CREATE TRIGGER a01_messages_contact_before_escrow
  BEFORE INSERT OR UPDATE OF text ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.fn_messages_contact_before_escrow();

-- ─── 4. For the app: may I share contact details in this chat? ──────────────
-- Lets the composer explain before sending. Only a member of the chat gets
-- an answer; anyone else gets false.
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

COMMENT ON FUNCTION public.rpc_chat_contact_allowed(uuid) IS
  'For the chat composer: true when the caller may send phone numbers or email addresses in this chat (same rule as the messages trigger).';

REVOKE ALL ON FUNCTION public.rpc_chat_contact_allowed(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_chat_contact_allowed(uuid) TO authenticated, service_role;

COMMIT;
