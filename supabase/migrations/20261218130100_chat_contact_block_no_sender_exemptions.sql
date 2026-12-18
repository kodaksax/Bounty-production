-- Migration: chat contact block applies to every sender
-- Date: 2026-12-16
-- Rollback: supabase/rollbacks/production/20261218130100_chat_contact_block_no_sender_exemptions.down.sql
--
-- 20261218130000 let senders with profiles.is_internal through, meant for
-- staff concierge messages. But is_internal marks the team's QA and test
-- accounts (20260913010000), and some of those also carry the admin role, so
-- on staging a test hunter sent a phone number to a test poster with no
-- money held and nothing stopped it.
--
-- Now nobody is exempt by who they are. Still let through: system rows and
-- event cards, Bounty's own support email/phone, the poster and hired helper
-- while money is held, and the server-only maintenance escape
--   SET LOCAL bounty.allow_chat_contact = 'on';
-- (not reachable from the app or PostgREST).

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.fn_chat_contact_allowed(uuid,uuid)') IS NULL
     OR to_regprocedure('public.fn_chat_contact_info_kinds(text)') IS NULL THEN
    RAISE EXCEPTION 'apply 20261218130000_chat_contact_block_before_escrow first';
  END IF;
END $$;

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
  RETURN public.fn_chat_contact_allowed(p_conversation_id, v_uid);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_chat_contact_allowed(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_chat_contact_allowed(uuid) TO authenticated, service_role;

COMMIT;
