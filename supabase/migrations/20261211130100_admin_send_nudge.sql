-- Nudges from the admin console (Admin Operations Audit 2026-12-01: OPS-03,
-- prompt 12). The cheapest intervention: a reminder in the app's own voice,
-- sent to the poster or the hired helper about one job, logged and tracked.
-- It replaces "Message poster", which opened the operator's personal chat
-- with no template and no log.
--
--   admin_nudges                one row per nudge sent. Append-only.
--   fn_admin_nudge_compose      internal. The template copy and whether it
--                               fits the job right now. Used by both the
--                               preview and the send, so the sheet shows
--                               exactly what is sent.
--   fn_admin_nudge_outcome      internal. Delivery state of one nudge from
--                               its bell row and outbox row.
--   admin_nudge_options(id)     admin only. For one job: the people, every
--                               template with its preview or the reason it
--                               doesn't fit, and the latest nudge per person.
--   admin_send_nudge(bounty, user, template, note)
--                               admin only. One nudge per job per person per
--                               24 hours (refused with SQLSTATE BN429).
--                               Sends through send_system_notification
--                               ('admin_nudge', previous migration): bell row
--                               plus push/email outbox row, both carrying
--                               data.bountyId, data.template, data.nudgeId.
--                               Writes admin_nudges and admin_action_log
--                               ('admin_nudge_sent').
--   admin_nudge_history(ids[])  admin only. Latest nudge per job and person
--                               with its delivery outcome, for the Today rows.
--
-- Templates (role in brackets):
--   poster_unopened_offers  [poster]  open, unhired, >=1 pending offer the
--                                     poster never opened
--   poster_no_offers        [poster]  open, no offers at all
--   poster_review_waiting   [poster]  in progress, a submission pending review
--   helper_silent           [helper]  in progress, no submission pending
--   cancel_request          [poster or helper] a request to cancel is pending
--                                     and this person has to answer it
--
-- Nothing here moves money or changes a job, offer or person.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211130100_admin_send_nudge.down.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.admin_nudges (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No FK: a nudge stays on record if the job or account is later deleted.
  bounty_id       uuid        NOT NULL,
  user_id         uuid        NOT NULL,
  role            text        NOT NULL CHECK (role IN ('poster', 'helper')),
  template        text        NOT NULL CHECK (template IN (
                                'poster_unopened_offers', 'poster_no_offers', 'poster_review_waiting',
                                'helper_silent', 'cancel_request')),
  title           text        NOT NULL,
  body            text        NOT NULL,
  note            text        CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
  admin_id        uuid        NOT NULL,
  notification_id uuid,
  outbox_id       uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_nudges_bounty_user_idx
  ON public.admin_nudges (bounty_id, user_id, created_at DESC);

-- Read and written only through SECURITY DEFINER admin RPCs.
ALTER TABLE public.admin_nudges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_nudges FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.admin_nudges IS
  'Reminders sent from the admin console, one per job per person per 24h. Append-only. See 20261211130100.';

-- Live list on staging (with attention_snoozed from 20261210140000) and prod
-- (without it) on 2026-12-11, plus admin_nudge_sent. A superset of both, so
-- this applies whether or not 20261210140000 is applied first.
ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
  CHECK (action_type = ANY (ARRAY[
    'force_retry_withdrawal'::text,
    'manual_balance_adjustment'::text,
    'mark_externally_settled_withdrawal'::text,
    'reverse_stripe_transfer'::text,
    'run_stripe_balance_sync'::text,
    'acknowledge_reconciliation_finding'::text,
    'account_status_change'::text,
    'role_change'::text,
    'id_verification_review'::text,
    'clear_earnings_hold'::text,
    'correction_note'::text,
    'release_review_approve'::text,
    'release_review_reject'::text,
    'attention_snoozed'::text,
    'admin_nudge_sent'::text
  ]));

-- ── Template copy and fit ────────────────────────────────────────────────
-- Returns { template, user_id, role, username, eligible, refusal, title,
-- body, opens }. title/body are null when the template doesn't fit.
CREATE OR REPLACE FUNCTION public.fn_admin_nudge_compose(
  p_bounty_id uuid,
  p_user_id   uuid,
  p_template  text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_b        public.bounties%ROWTYPE;
  v_poster   uuid;
  v_role     text;
  v_username text;
  v_status   text;
  v_deleted  timestamptz;
  v_found    boolean;
  v_job      text;
  v_n        integer;
  v_req_id   uuid;
  v_has_req  boolean;
  v_refusal  text;
  v_title    text;
  v_body     text;
  v_opens    text;
BEGIN
  SELECT * INTO v_b FROM public.bounties b WHERE b.id = p_bounty_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('template', p_template, 'user_id', p_user_id, 'eligible', false,
                              'refusal', 'This job no longer exists.');
  END IF;

  v_poster := COALESCE(v_b.poster_id, v_b.user_id);
  v_role := CASE WHEN p_user_id = v_poster THEN 'poster'
                 WHEN p_user_id = v_b.accepted_by THEN 'helper' END;

  SELECT p.username, p.account_status, p.deleted_at, true
    INTO v_username, v_status, v_deleted, v_found
    FROM public.profiles p WHERE p.id = p_user_id;

  v_job := left(COALESCE(NULLIF(btrim(v_b.title), ''), 'your job'), 80);

  IF v_role IS NULL THEN
    v_refusal := 'This person isn''t the poster or the hired helper on this job.';
  ELSIF v_found IS NOT TRUE OR v_deleted IS NOT NULL THEN
    v_refusal := 'This account is deleted.';
  ELSIF COALESCE(v_status, 'active') <> 'active' THEN
    v_refusal := format('This account is %s, so it can''t be nudged.', replace(v_status, '_', ' '));
  ELSIF p_template = 'poster_unopened_offers' THEN
    IF v_role <> 'poster' THEN
      v_refusal := 'This reminder is for the poster.';
    ELSIF v_b.status::text <> 'open' OR v_b.accepted_by IS NOT NULL THEN
      v_refusal := 'This job isn''t open for offers now.';
    ELSE
      SELECT count(*) INTO v_n
        FROM public.bounty_requests r
       WHERE r.bounty_id = p_bounty_id
         AND r.status = 'pending'
         AND r.accepted_at IS NULL
         AND r.rejected_at IS NULL
         AND r.hunter_id IS NOT NULL
         AND r.poster_interacted_at IS NULL;
      IF v_n = 0 THEN
        v_refusal := 'There are no unopened offers on this job now.';
      ELSE
        v_title := format('%s %s offered to help with "%s"', v_n,
                          CASE WHEN v_n = 1 THEN 'person' ELSE 'people' END, v_job);
        v_body  := 'Open the job to see who they are and choose someone. Offers close if nobody answers.';
        v_opens := 'Who offered, for this job';
      END IF;
    END IF;
  ELSIF p_template = 'poster_no_offers' THEN
    IF v_role <> 'poster' THEN
      v_refusal := 'This reminder is for the poster.';
    ELSIF v_b.status::text <> 'open' OR v_b.accepted_by IS NOT NULL THEN
      v_refusal := 'This job isn''t open for offers now.';
    ELSIF EXISTS (SELECT 1 FROM public.bounty_requests r WHERE r.bounty_id = p_bounty_id) THEN
      v_refusal := 'This job already has offers.';
    ELSE
      v_title := format('No offers yet on "%s"', v_job);
      v_body  := 'A photo, a clear time or a few more details help helpers say yes. It only takes a minute.';
      v_opens := 'Edit this job';
    END IF;
  ELSIF p_template = 'poster_review_waiting' THEN
    IF v_role <> 'poster' THEN
      v_refusal := 'This reminder is for the poster.';
    ELSIF v_b.status::text <> 'in_progress' THEN
      v_refusal := 'This job isn''t in progress now.';
    ELSIF NOT EXISTS (SELECT 1 FROM public.completion_submissions cs
                       WHERE cs.bounty_id = p_bounty_id AND cs.status = 'pending') THEN
      v_refusal := 'Nothing is waiting for the poster to review on this job.';
    ELSE
      v_title := format('Your helper finished "%s"', v_job);
      v_body  := 'Take a look at what they sent, then approve it or ask for a change.';
      v_opens := 'Review the work';
    END IF;
  ELSIF p_template = 'helper_silent' THEN
    IF v_role <> 'helper' THEN
      v_refusal := 'This reminder is for the hired helper.';
    ELSIF v_b.status::text <> 'in_progress' THEN
      v_refusal := 'This job isn''t in progress now.';
    ELSIF EXISTS (SELECT 1 FROM public.completion_submissions cs
                   WHERE cs.bounty_id = p_bounty_id AND cs.status = 'pending') THEN
      v_refusal := 'The helper already sent the work; it''s waiting on the poster.';
    ELSE
      v_title := format('How is "%s" going?', v_job);
      v_body  := 'The poster is waiting to hear from you. Send a quick update, or send the work when it''s done.';
      v_opens := 'The helper''s job page';
    END IF;
  ELSIF p_template = 'cancel_request' THEN
    SELECT bc.requester_id, true
      INTO v_req_id, v_has_req
      FROM public.bounty_cancellations bc
     WHERE bc.bounty_id = p_bounty_id AND bc.status = 'pending'
     ORDER BY bc.created_at DESC
     LIMIT 1;
    IF v_has_req IS NOT TRUE OR v_b.status::text <> 'cancellation_requested' THEN
      v_refusal := 'Nobody is waiting on an answer to cancel this job.';
    ELSIF v_req_id = p_user_id THEN
      v_refusal := 'This person asked to cancel; the other side has to answer.';
    ELSIF v_role = 'poster' THEN
      v_title := format('Your helper asked to cancel "%s"', v_job);
      v_body  := 'Open the job to agree or say no. Nothing moves on the job until you answer.';
      v_opens := 'Answer the request to cancel';
    ELSE
      v_title := format('The poster asked to cancel "%s"', v_job);
      v_body  := 'Open the job to agree or say no. Nothing moves on the job until you answer.';
      v_opens := 'Answer the request to cancel';
    END IF;
  ELSE
    v_refusal := format('Unknown reminder "%s".', p_template);
  END IF;

  RETURN jsonb_build_object(
    'template', p_template,
    'user_id',  p_user_id,
    'role',     v_role,
    'username', v_username,
    'eligible', v_refusal IS NULL,
    'refusal',  v_refusal,
    'title',    CASE WHEN v_refusal IS NULL THEN v_title END,
    'body',     CASE WHEN v_refusal IS NULL THEN v_body END,
    'opens',    CASE WHEN v_refusal IS NULL THEN v_opens END
  );
END;
$$;

-- ── Delivery outcome ─────────────────────────────────────────────────────
-- state: missing (bell row gone), in_app_only (outbox enqueue failed),
-- queued, sending, failed, sent, sent_push_failed. seen = bell row read.
CREATE OR REPLACE FUNCTION public.fn_admin_nudge_outcome(
  p_notification_id uuid,
  p_outbox_id       uuid,
  p_user_id         uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH n AS (SELECT * FROM public.notifications WHERE id = p_notification_id),
       o AS (SELECT * FROM public.notifications_outbox WHERE id = p_outbox_id),
       e AS (SELECT x
               FROM o, jsonb_array_elements(CASE WHEN jsonb_typeof(o.delivery_errors) = 'array'
                                                 THEN o.delivery_errors ELSE '[]'::jsonb END) x),
       pe AS (SELECT x FROM e WHERE x ->> 'channel' = 'push'
                                AND (x ->> 'user_id' IS NULL OR x ->> 'user_id' = p_user_id::text) LIMIT 1),
       ee AS (SELECT x FROM e WHERE x ->> 'channel' = 'email' LIMIT 1)
  SELECT jsonb_build_object(
    'state', CASE
               WHEN NOT EXISTS (SELECT 1 FROM n) THEN 'missing'
               WHEN NOT EXISTS (SELECT 1 FROM o) THEN 'in_app_only'
               WHEN (SELECT status FROM o) = 'failed' THEN 'failed'
               WHEN (SELECT status FROM o) = 'pending' THEN 'queued'
               WHEN (SELECT status FROM o) = 'processing' THEN 'sending'
               WHEN (SELECT status FROM o) = 'sent' AND EXISTS (SELECT 1 FROM pe) THEN 'sent_push_failed'
               WHEN (SELECT status FROM o) = 'sent' THEN 'sent'
               ELSE (SELECT status FROM o)
             END,
    'seen',          (SELECT read FROM n),
    'outbox_status', (SELECT status FROM o),
    'attempts',      (SELECT attempts FROM o),
    'last_error',    (SELECT left(last_error, 200) FROM o),
    'push_error',    (SELECT x ->> 'reason' FROM pe),
    'email_error',   (SELECT x ->> 'reason' FROM ee),
    'updated_at',    (SELECT updated_at FROM o)
  );
$$;

-- ── Options for one job ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_nudge_options(p_bounty_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_b       public.bounties%ROWTYPE;
  v_poster  uuid;
  v_options jsonb := '[]'::jsonb;
  v_people  jsonb := '[]'::jsonb;
  v_recent  jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_bounty_id IS NULL THEN
    RAISE EXCEPTION 'p_bounty_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_b FROM public.bounties b WHERE b.id = p_bounty_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('bounty_id', p_bounty_id, 'exists', false,
                              'people', '[]'::jsonb, 'options', '[]'::jsonb, 'recent', '[]'::jsonb);
  END IF;
  v_poster := COALESCE(v_b.poster_id, v_b.user_id);

  IF v_poster IS NOT NULL THEN
    v_people := v_people || jsonb_build_object(
      'user_id', v_poster, 'role', 'poster',
      'username', (SELECT p.username FROM public.profiles p WHERE p.id = v_poster));
    v_options := v_options
      || public.fn_admin_nudge_compose(p_bounty_id, v_poster, 'poster_unopened_offers')
      || public.fn_admin_nudge_compose(p_bounty_id, v_poster, 'poster_no_offers')
      || public.fn_admin_nudge_compose(p_bounty_id, v_poster, 'poster_review_waiting')
      || public.fn_admin_nudge_compose(p_bounty_id, v_poster, 'cancel_request');
  END IF;

  IF v_b.accepted_by IS NOT NULL AND v_b.accepted_by IS DISTINCT FROM v_poster THEN
    v_people := v_people || jsonb_build_object(
      'user_id', v_b.accepted_by, 'role', 'helper',
      'username', (SELECT p.username FROM public.profiles p WHERE p.id = v_b.accepted_by));
    v_options := v_options
      || public.fn_admin_nudge_compose(p_bounty_id, v_b.accepted_by, 'helper_silent')
      || public.fn_admin_nudge_compose(p_bounty_id, v_b.accepted_by, 'cancel_request');
  END IF;

  SELECT COALESCE(jsonb_agg(h ORDER BY (h ->> 'sent_at') DESC), '[]'::jsonb)
    INTO v_recent
    FROM jsonb_array_elements(public.admin_nudge_history(ARRAY[p_bounty_id])) h;

  RETURN jsonb_build_object(
    'bounty_id', p_bounty_id,
    'exists',    true,
    'title',     v_b.title,
    'people',    v_people,
    'options',   v_options,
    'recent',    v_recent
  );
END;
$$;

-- ── Latest nudge per job and person ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_nudge_history(p_bounty_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.admin_assert_role();

  IF p_bounty_ids IS NULL OR cardinality(p_bounty_ids) = 0 THEN
    RETURN '[]'::jsonb;
  END IF;
  IF cardinality(p_bounty_ids) > 500 THEN
    RAISE EXCEPTION 'At most 500 jobs at a time' USING ERRCODE = '22023';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'nudge_id',        x.id,
             'bounty_id',       x.bounty_id,
             'user_id',         x.user_id,
             'role',            x.role,
             'template',        x.template,
             'title',           x.title,
             'body',            x.body,
             'note',            x.note,
             'admin_id',        x.admin_id,
             'sent_at',         x.created_at,
             'next_allowed_at', x.created_at + interval '24 hours',
             'nudges_sent',     x.n,
             'outcome',         public.fn_admin_nudge_outcome(x.notification_id, x.outbox_id, x.user_id)))
      FROM (
        SELECT DISTINCT ON (an.bounty_id, an.user_id) an.*,
               count(*) OVER (PARTITION BY an.bounty_id, an.user_id) AS n
          FROM public.admin_nudges an
         WHERE an.bounty_id = ANY (p_bounty_ids)
         ORDER BY an.bounty_id, an.user_id, an.created_at DESC
      ) x
  ), '[]'::jsonb);
END;
$$;

-- ── Send ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_send_nudge(
  p_bounty_id uuid,
  p_user_id   uuid,
  p_template  text,
  p_note      text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin  uuid := auth.uid();
  v_note   text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_last   timestamptz;
  v_c      jsonb;
  v_id     uuid := gen_random_uuid();
  v_notif  uuid;
  v_outbox uuid;
  v_hours  integer;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_bounty_id IS NULL OR p_user_id IS NULL OR p_template IS NULL THEN
    RAISE EXCEPTION 'p_bounty_id, p_user_id and p_template are required' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NOT NULL AND length(v_note) > 500 THEN
    RAISE EXCEPTION 'The note can be at most 500 characters' USING ERRCODE = '22023';
  END IF;

  -- Two operators tapping at once: the second waits here, then sees the first.
  PERFORM pg_advisory_xact_lock(hashtextextended('admin_nudge:' || p_bounty_id || ':' || p_user_id, 0));

  SELECT an.created_at INTO v_last
    FROM public.admin_nudges an
   WHERE an.bounty_id = p_bounty_id
     AND an.user_id = p_user_id
     AND an.created_at > now() - interval '24 hours'
   ORDER BY an.created_at DESC
   LIMIT 1;
  IF FOUND THEN
    v_hours := floor(extract(epoch FROM now() - v_last) / 3600)::integer;
    RAISE EXCEPTION 'Already nudged about this job %. One nudge per person per job every 24 hours; the next can go after % UTC.',
        CASE WHEN v_hours < 1 THEN 'less than an hour ago' ELSE v_hours || 'h ago' END,
        to_char((v_last + interval '24 hours') AT TIME ZONE 'UTC', 'DD Mon HH24:MI')
      USING ERRCODE = 'BN429',
            DETAIL = to_char((v_last + interval '24 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  END IF;

  v_c := public.fn_admin_nudge_compose(p_bounty_id, p_user_id, p_template);
  IF NOT (v_c ->> 'eligible')::boolean THEN
    RAISE EXCEPTION '%', v_c ->> 'refusal' USING ERRCODE = '55000';
  END IF;

  -- The guarded path: bell row + outbox row, category marketplace.
  PERFORM public.send_system_notification(
    p_user_id,
    'admin_nudge',
    v_c ->> 'title',
    v_c ->> 'body',
    jsonb_build_object('bountyId', p_bounty_id, 'template', p_template, 'nudgeId', v_id)
  );

  SELECT n.id INTO v_notif
    FROM public.notifications n
   WHERE n.user_id = p_user_id AND n.type = 'admin_nudge' AND n.data ->> 'nudgeId' = v_id::text
   LIMIT 1;
  -- The outbox enqueue is non-fatal inside send_system_notification; a null
  -- here is reported as "in the app only".
  SELECT o.id INTO v_outbox
    FROM public.notifications_outbox o
   WHERE o.created_at >= now() AND o.data ->> 'nudgeId' = v_id::text
   LIMIT 1;

  INSERT INTO public.admin_nudges
    (id, bounty_id, user_id, role, template, title, body, note, admin_id, notification_id, outbox_id)
  VALUES
    (v_id, p_bounty_id, p_user_id, v_c ->> 'role', p_template, v_c ->> 'title', v_c ->> 'body',
     v_note, v_admin, v_notif, v_outbox);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_bounty_id, target_user_id, reason, result, metadata)
  VALUES (
    v_admin,
    'admin_nudge_sent',
    p_bounty_id,
    p_user_id,
    COALESCE(v_note, 'Nudge: ' || p_template),
    'success',
    jsonb_build_object('nudge_id', v_id, 'template', p_template, 'role', v_c ->> 'role',
                       'title', v_c ->> 'title', 'body', v_c ->> 'body',
                       'notification_id', v_notif, 'outbox_id', v_outbox)
  );

  RETURN jsonb_build_object(
    'nudge_id',        v_id,
    'bounty_id',       p_bounty_id,
    'user_id',         p_user_id,
    'role',            v_c ->> 'role',
    'template',        p_template,
    'title',           v_c ->> 'title',
    'body',            v_c ->> 'body',
    'notification_id', v_notif,
    'outbox_id',       v_outbox,
    'sent_at',         now(),
    'next_allowed_at', now() + interval '24 hours'
  );
END;
$$;

COMMENT ON FUNCTION public.admin_send_nudge(uuid, uuid, text, text) IS
  'Admin only. Sends one templated reminder about a job to its poster or hired helper via send_system_notification(''admin_nudge''); one per job per person per 24h (SQLSTATE BN429). Logged to admin_nudges and admin_action_log. See 20261211130100.';
COMMENT ON FUNCTION public.admin_nudge_options(uuid) IS
  'Admin only. People, template previews (or why each does not fit) and latest nudges for one job. See 20261211130100.';
COMMENT ON FUNCTION public.admin_nudge_history(uuid[]) IS
  'Admin only. Latest nudge per job and person with its delivery outcome. See 20261211130100.';

-- Internal helpers: no direct callers.
REVOKE ALL ON FUNCTION public.fn_admin_nudge_compose(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_admin_nudge_outcome(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

-- Supabase grants EXECUTE to anon on new functions by default; REVOKE FROM
-- PUBLIC alone leaves that grant in place.
REVOKE ALL ON FUNCTION public.admin_send_nudge(uuid, uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_nudge_options(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_nudge_history(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_send_nudge(uuid, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_nudge_options(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_nudge_history(uuid[]) TO authenticated;

COMMIT;
