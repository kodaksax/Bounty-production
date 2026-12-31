-- Migration: a daily limit on new applicant chats until a poster's first hire
-- Date: 2026-12-31
-- Rollback: supabase/rollbacks/production/20261231130000_chat_new_chats_daily_limit.down.sql
--
-- WHY
--   Chat is where a poster and their applicants talk before hiring, and every
--   bounty is paid for at hire (funding_mode 'at_accept'), so a poster who has
--   never hired anyone has nothing at stake. An account in that state can
--   open chats with many applicants at once. Posters who go on to hire
--   rarely need more than one or two new chats a day.
--
-- WHAT
--   1. fn_poster_has_paid_once(user): true when the user has ever had money
--      held for one of their bounties (a completed escrow, money held now, or
--      a completed bounty). Internal helper, never granted to clients.
--   2. fn_messages_new_chat_daily_limit(): BEFORE INSERT on messages. When a
--      message is the first one in a two-person chat, the sender has not
--      paid for a job yet, and the other person has made an offer on one of
--      the sender's bounties (or the chat is for one of them), the sender may
--      start at most 3 such chats in any 24 hours. The 4th is refused with
--      'chat_new_chats_daily_limit' (DETAIL = the limit).
--      Not affected: replies in a chat someone else started, any chat that
--      already has messages, system rows and event cards, internal accounts,
--      anyone who has paid for a job once, and chats between people with no
--      offer between them. Helpers are never limited by this rule.
--   3. Trigger a02_messages_new_chat_daily_limit on public.messages.
--   The limit is c_limit in fn_messages_new_chat_daily_limit; change it there.
--
-- ORDER
--   No function deploy depends on it. Apps that predate the matching app
--   change show their generic "wasn't sent" text for this refusal; the
--   refusal itself works on every app version.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_poster_has_paid_once(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.bounties b
    WHERE COALESCE(b.poster_id, b.user_id) = p_user_id
      AND (
        b.status::text = 'completed'
        OR EXISTS (SELECT 1 FROM public.wallet_transactions wt
                   WHERE wt.bounty_id = b.id AND wt.type = 'escrow' AND wt.status = 'completed')
        OR public.fn_bounty_funding_held(b.id)
      )
  );
$$;

COMMENT ON FUNCTION public.fn_poster_has_paid_once(uuid) IS
  'True when the user has ever had money held for one of their bounties (completed escrow, money held now, or a completed bounty). Internal: no visibility check, never granted to clients. See 20261231130000.';

REVOKE ALL ON FUNCTION public.fn_poster_has_paid_once(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_poster_has_paid_once(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_messages_new_chat_daily_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  c_limit   constant int := 3;
  c_window  constant interval := interval '24 hours';
  v_row     jsonb := to_jsonb(NEW);
  v_other   uuid;
  v_started int;
BEGIN
  IF current_setting('bounty.skip_new_chat_limit', true) = 'on' THEN
    RETURN NEW;
  END IF;
  -- System rows and event cards (read through jsonb, as the contact rule does).
  IF COALESCE(v_row->>'message_type', '') = 'system' OR v_row->>'event_type' IS NOT NULL THEN
    RETURN NEW;
  END IF;
  -- Only the first message of a chat starts it.
  IF EXISTS (
    SELECT 1 FROM public.messages m
     WHERE m.conversation_id = NEW.conversation_id
       AND m.id IS DISTINCT FROM NEW.id
       AND m.event_type IS NULL
       AND COALESCE(m.message_type::text, '') <> 'system'
  ) THEN
    RETURN NEW;
  END IF;
  -- Two-person chats only; the other person is the one being reached.
  SELECT cp.user_id INTO v_other
    FROM public.conversation_participants cp
   WHERE cp.conversation_id = NEW.conversation_id
     AND cp.user_id <> NEW.sender_id
   LIMIT 1;
  IF v_other IS NULL
     OR (SELECT count(*) FROM public.conversation_participants cp
          WHERE cp.conversation_id = NEW.conversation_id) <> 2 THEN
    RETURN NEW;
  END IF;
  -- An applicant chat: the chat is for one of the sender's bounties, or the
  -- other person made an offer on one.
  IF NOT (
    EXISTS (SELECT 1 FROM public.conversations c JOIN public.bounties b ON b.id = c.bounty_id
             WHERE c.id = NEW.conversation_id AND COALESCE(b.poster_id, b.user_id) = NEW.sender_id)
    OR EXISTS (SELECT 1 FROM public.bounty_requests r JOIN public.bounties b ON b.id = r.bounty_id
                WHERE r.hunter_id = v_other AND COALESCE(b.poster_id, b.user_id) = NEW.sender_id)
  ) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = NEW.sender_id AND COALESCE(p.is_internal, false)) THEN
    RETURN NEW;
  END IF;
  IF public.fn_poster_has_paid_once(NEW.sender_id) THEN
    RETURN NEW;
  END IF;

  -- One sender at a time, so two sends at once can't both take the last slot.
  PERFORM pg_advisory_xact_lock(hashtext('new_chat_limit:' || NEW.sender_id::text));

  -- Applicant chats this sender started in the window: chats whose first
  -- message is theirs. Deleted messages still count.
  SELECT count(*) INTO v_started
    FROM (
      SELECT DISTINCT ON (m.conversation_id) m.conversation_id, m.sender_id, m.created_at
        FROM public.messages m
        JOIN public.conversation_participants me
          ON me.conversation_id = m.conversation_id AND me.user_id = NEW.sender_id
       WHERE m.event_type IS NULL
         AND COALESCE(m.message_type::text, '') <> 'system'
         AND m.conversation_id <> NEW.conversation_id
       ORDER BY m.conversation_id, m.created_at, m.id
    ) f
    JOIN public.conversation_participants o
      ON o.conversation_id = f.conversation_id AND o.user_id <> NEW.sender_id
    LEFT JOIN public.conversations c ON c.id = f.conversation_id
   WHERE f.sender_id = NEW.sender_id
     AND f.created_at > now() - c_window
     AND (
       EXISTS (SELECT 1 FROM public.bounties b
                WHERE b.id = c.bounty_id AND COALESCE(b.poster_id, b.user_id) = NEW.sender_id)
       OR EXISTS (SELECT 1 FROM public.bounty_requests r JOIN public.bounties b ON b.id = r.bounty_id
                   WHERE r.hunter_id = o.user_id AND COALESCE(b.poster_id, b.user_id) = NEW.sender_id)
     );

  IF v_started >= c_limit THEN
    RAISE EXCEPTION 'chat_new_chats_daily_limit'
      USING ERRCODE = 'check_violation',
            DETAIL  = c_limit::text,
            HINT    = 'Until your first hire you can start a few new chats with applicants a day. You can still reply to anyone who messages you.';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fn_messages_new_chat_daily_limit() IS
  'BEFORE INSERT on messages: until a poster has paid for a job once (fn_poster_has_paid_once), they can start at most 3 new chats with their applicants in any 24 hours. Replies, existing chats, system rows, event cards and internal accounts are not limited. See 20261231130000.';

REVOKE ALL ON FUNCTION public.fn_messages_new_chat_daily_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a02_messages_new_chat_daily_limit ON public.messages;
CREATE TRIGGER a02_messages_new_chat_daily_limit
  BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.fn_messages_new_chat_daily_limit();

COMMIT;
