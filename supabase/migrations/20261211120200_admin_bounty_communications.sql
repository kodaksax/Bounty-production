-- admin_bounty_communications(p_bounty_id): who said and was told what about
-- one bounty, as METADATA ONLY (OPS-04, COM-02).
--
-- conversations, messages and notifications are participant-only under RLS,
-- so the admin could not answer "did the helper ever reply?" or "was the
-- poster told?". This returns, for the bounty:
--   sides         per side (poster / helper / someone else): person messages
--                 (text/image/file, not the hire welcome, same rule as
--                 get_conversation_summaries), automated cards
--                 (message_type 'system'), first and last time
--   notifications in-app rows tied to the bounty (data.bountyId): type,
--                 recipient role, time, read
--   outbox        notifications_outbox rows for the bounty: type, recipient
--                 roles, status, attempts, push receipt outcomes, email
--                 fallback, last error (truncated)
--   reminders     poster_reminder_ledger rows
--   push          enabled push tokens per side
--
-- Never returned: messages.text, media, notification or outbox title/body,
-- tokens. Reading the thread itself waits on the break-glass decision
-- (audit decision 8): 'thread_read' says so.
--
-- Read-only. SECURITY DEFINER, admin_assert_role() first, pinned search_path,
-- no anon EXECUTE.
--
-- DOWN: DROP FUNCTION IF EXISTS public.admin_bounty_communications(uuid);
--   (supabase/rollbacks/{staging,production}/20261211120200_admin_bounty_communications.down.sql)

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_bounty_communications(p_bounty_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_poster   uuid;
  v_helper   uuid;
  v_found    boolean;
  v_sides    jsonb;
  v_notes    jsonb;
  v_outbox   jsonb;
  v_remind   jsonb;
  v_push     jsonb;
  v_convs    integer;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT COALESCE(b.poster_id, b.user_id), b.accepted_by, true
    INTO v_poster, v_helper, v_found
    FROM public.bounties b WHERE b.id = p_bounty_id;
  v_found := COALESCE(v_found, false);

  -- ── Chat, counted per side, no text ────────────────────────────────────
  BEGIN
    SELECT count(*) INTO v_convs FROM public.conversations c WHERE c.bounty_id = p_bounty_id;

    SELECT COALESCE(jsonb_object_agg(side, jsonb_build_object(
             'messages', person_count,
             'automated', auto_count,
             'first_message_at', first_at,
             'last_message_at', last_at,
             'last_any_at', last_any_at)), '{}'::jsonb)
      INTO v_sides
      FROM (
        SELECT CASE WHEN m.sender_id = v_poster THEN 'poster'
                    WHEN m.sender_id = v_helper THEN 'helper'
                    ELSE 'other' END AS side,
               count(*) FILTER (WHERE m.message_type::text IN ('text', 'image', 'file')
                                  AND COALESCE(m.text, '') !~ '^\s*Welcome! You''ve been selected for: ') AS person_count,
               count(*) FILTER (WHERE NOT (m.message_type::text IN ('text', 'image', 'file')
                                  AND COALESCE(m.text, '') !~ '^\s*Welcome! You''ve been selected for: ')) AS auto_count,
               min(m.created_at) FILTER (WHERE m.message_type::text IN ('text', 'image', 'file')
                                  AND COALESCE(m.text, '') !~ '^\s*Welcome! You''ve been selected for: ') AS first_at,
               max(m.created_at) FILTER (WHERE m.message_type::text IN ('text', 'image', 'file')
                                  AND COALESCE(m.text, '') !~ '^\s*Welcome! You''ve been selected for: ') AS last_at,
               max(m.created_at) AS last_any_at
          FROM public.messages m
          JOIN public.conversations c ON c.id = m.conversation_id
         WHERE c.bounty_id = p_bounty_id
           AND m.deleted_at IS NULL
         GROUP BY 1
      ) s;
    v_sides := jsonb_build_object('conversations', v_convs, 'by_side', v_sides);
  EXCEPTION WHEN OTHERS THEN
    v_sides := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── In-app notifications (no title/body) ───────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', n.id,
             'type', COALESCE(n.type, n.data ->> 'type'),
             'recipient_role', CASE WHEN n.user_id = v_poster THEN 'poster'
                                    WHEN n.user_id = v_helper THEN 'helper'
                                    WHEN EXISTS (SELECT 1 FROM public.bounty_requests r
                                                  WHERE r.bounty_id = p_bounty_id AND r.hunter_id = n.user_id)
                                      THEN 'offer_maker'
                                    ELSE 'other' END,
             'recipient_id', n.user_id,
             'created_at', n.created_at,
             'read', COALESCE(n.read, false))
             ORDER BY n.created_at DESC), '[]'::jsonb)
      INTO v_notes
      FROM (SELECT * FROM public.notifications n
             WHERE n.data ->> 'bountyId' = p_bounty_id::text
             ORDER BY n.created_at DESC LIMIT 200) n;
  EXCEPTION WHEN OTHERS THEN
    v_notes := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Outbox: what was queued and what happened to it ────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', o.id,
             'type', o.data ->> 'type',
             'recipient_roles', (SELECT COALESCE(jsonb_agg(DISTINCT CASE
                                          WHEN rid = v_poster::text THEN 'poster'
                                          WHEN rid = v_helper::text THEN 'helper'
                                          WHEN EXISTS (SELECT 1 FROM public.bounty_requests r
                                                        WHERE r.bounty_id = p_bounty_id AND r.hunter_id::text = rid)
                                            THEN 'offer_maker'
                                          ELSE 'other' END), '[]'::jsonb)
                                   FROM jsonb_array_elements_text(
                                          CASE WHEN jsonb_typeof(o.recipients) = 'array'
                                               THEN o.recipients ELSE '[]'::jsonb END) rid),
             'recipient_count', CASE WHEN jsonb_typeof(o.recipients) = 'array'
                                     THEN jsonb_array_length(o.recipients) ELSE NULL END,
             'status', o.status,
             'attempts', o.attempts,
             'created_at', o.created_at,
             'scheduled_at', o.scheduled_at,
             'updated_at', o.updated_at,
             'last_error', left(o.last_error, 200),
             'push', (SELECT jsonb_object_agg(t.status, t.n) FROM (
                        SELECT COALESCE(pr.status, 'unknown') AS status, count(*) AS n
                          FROM public.push_receipt_tickets pr WHERE pr.outbox_id = o.id GROUP BY 1) t),
             'email_fallback', EXISTS (SELECT 1 FROM public.notification_email_fallbacks ef
                                        WHERE ef.outbox_id = o.id))
             ORDER BY o.created_at DESC), '[]'::jsonb)
      INTO v_outbox
      FROM (SELECT * FROM public.notifications_outbox o
             WHERE o.bounty_id = p_bounty_id::text OR o.data ->> 'bountyId' = p_bounty_id::text
             ORDER BY o.created_at DESC LIMIT 200) o;
  EXCEPTION WHEN OTHERS THEN
    v_outbox := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Automated reminders to the poster ──────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'stage', r.stage, 'sent_at', r.sent_at, 'applicant_count', r.applicant_count,
             'source', r.source, 'outbox_id', r.outbox_id) ORDER BY r.sent_at DESC), '[]'::jsonb)
      INTO v_remind
      FROM public.poster_reminder_ledger r WHERE r.bounty_id = p_bounty_id;
  EXCEPTION WHEN OTHERS THEN
    v_remind := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  -- ── Can we reach them by push? ─────────────────────────────────────────
  BEGIN
    v_push := jsonb_build_object(
      'poster', CASE WHEN v_poster IS NULL THEN NULL ELSE
                  (SELECT count(*) FROM public.push_tokens t
                    WHERE COALESCE(t.user_id, t.profile_id) = v_poster AND COALESCE(t.enabled, true)) END,
      'helper', CASE WHEN v_helper IS NULL THEN NULL ELSE
                  (SELECT count(*) FROM public.push_tokens t
                    WHERE COALESCE(t.user_id, t.profile_id) = v_helper AND COALESCE(t.enabled, true)) END);
  EXCEPTION WHEN OTHERS THEN
    v_push := jsonb_build_object('unavailable', true, 'error', SQLERRM);
  END;

  RETURN jsonb_build_object(
    'bounty_id', p_bounty_id,
    'found', v_found,
    'poster_id', v_poster,
    'helper_id', v_helper,
    'chat', v_sides,
    'notifications', v_notes,
    'outbox', v_outbox,
    'reminders', v_remind,
    'push_tokens', v_push,
    'thread_read', jsonb_build_object(
      'available', false,
      'reason', 'Reading message text needs the break-glass decision (audit decision 8).')
  );
END;
$$;

COMMENT ON FUNCTION public.admin_bounty_communications(uuid) IS
  'Admin bounty communications (OPS-04, COM-02): per-side message counts and times, notifications and outbox delivery outcomes, reminders, push reachability. Metadata only: never message text or notification title/body.';

REVOKE ALL ON FUNCTION public.admin_bounty_communications(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_bounty_communications(uuid) TO authenticated, service_role;

COMMIT;
