-- Support inbox: run support cases inside the console (COM-03).
--
-- Before this, support_cases (opened by poster-web, email-inbound and
-- geocode-bounties) had RLS on, no policies and no admin screen. Prod on
-- 2026-12-11: 9 cases, 0 ever resolved (8 geocode_failed open since 10-13,
-- 1 email_reply in_progress since 11-24 that was worked in Gmail and SQL).
--
-- Adds:
--   support_cases.assigned_to / assigned_at
--   support_case_notes          append-only history: internal notes, replies
--                               sent to the person, the resolution note
--   admin_support_cases(p_status, p_class, p_limit)       list, oldest first
--   admin_support_case_notes(p_case_id)                   one case's history
--   admin_assign_support_case(p_case_id, p_admin_id)      logs support_case_assigned
--   admin_add_support_case_note(p_case_id, p_body)        logs support_case_note
--   admin_reply_support_case(p_case_id, p_body)           send_system_notification
--                                                         ('support_case_reply'),
--                                                         logs support_case_replied
--   admin_resolve_support_case(p_case_id, p_note)         sets resolved_by and
--                                                         resolved_at, logs
--                                                         support_case_resolved
--   admin_support_feedback(p_source, p_class, p_limit)    feedback_reports
--                                                         ('feedback') and
--                                                         feature_requests
--                                                         ('ideas'), with names
--                                                         and class
--
-- Every RPC calls admin_assert_role() first, pins search_path, and is not
-- executable by anon. No admin SELECT policy is added anywhere.
--
-- Class (external / internal / unknown) follows admin_needs_attention: the
-- job's class when the case has a job, else the poster's (no profile =
-- unknown). Unknown is never folded into external.
--
-- Idempotency: assigning to the current assignee, resolving a resolved case,
-- and re-sending the same reply within 2 minutes are no-ops (no second
-- notice, no second log row).
--
-- ORDER: after 20261211150000 (action types) and 20261211150100
-- (support_case_reply).
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211150200_admin_support_inbox.down.sql

-- ── Columns ───────────────────────────────────────────────────────────────
ALTER TABLE public.support_cases
  ADD COLUMN IF NOT EXISTS assigned_to uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_at timestamptz;

-- ── Notes (append-only) ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.support_case_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id    uuid NOT NULL REFERENCES public.support_cases (id) ON DELETE CASCADE,
  admin_id   uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  -- note: internal only. reply: sent to the person. resolution: why it was closed.
  kind       text NOT NULL CHECK (kind IN ('note', 'reply', 'resolution')),
  body       text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
  -- clock_timestamp, not now(): notes written in one transaction keep their order.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_support_case_notes_case ON public.support_case_notes (case_id, created_at);

ALTER TABLE public.support_case_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.support_case_notes FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.support_case_notes IS
  'History of a support case written from the admin console: internal notes, replies sent to the person, resolution notes. Append-only. See 20261211150200.';

CREATE OR REPLACE FUNCTION public.fn_support_case_notes_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  -- FK cascades (a case deleted, an admin account deleted) run inside the
  -- RI trigger, one level down. Direct edits and deletes are refused.
  IF pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'support_case_notes is append-only' USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION public.fn_support_case_notes_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_support_case_notes_append_only ON public.support_case_notes;
CREATE TRIGGER trg_support_case_notes_append_only
  BEFORE UPDATE OR DELETE ON public.support_case_notes
  FOR EACH ROW EXECUTE FUNCTION public.fn_support_case_notes_append_only();
DROP TRIGGER IF EXISTS trg_support_case_notes_no_truncate ON public.support_case_notes;
CREATE TRIGGER trg_support_case_notes_no_truncate
  BEFORE TRUNCATE ON public.support_case_notes
  FOR EACH STATEMENT EXECUTE FUNCTION public.fn_support_case_notes_append_only();

-- ── Helpers (internal) ────────────────────────────────────────────────────
-- Class of a support case: its job's class, else its poster's. The job rule
-- is fn_admin_bounty_classes()'s (20261210140100), written out for one job:
-- that function has a SET clause, so it can't be inlined and would scan every
-- bounty on each call.
CREATE OR REPLACE FUNCTION public.fn_support_case_class(p_bounty_id uuid, p_poster_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT COALESCE(
    (SELECT CASE
              WHEN b.poster_id IS NULL OR p.id IS NULL THEN 'unknown'
              WHEN COALESCE(p.is_internal, false) OR COALESCE(b.is_test, false) THEN 'internal'
              ELSE 'external'
            END
       FROM public.bounties b
       LEFT JOIN public.profiles p ON p.id = b.poster_id
      WHERE b.id = p_bounty_id),
    (SELECT CASE WHEN COALESCE(p.is_internal, false) THEN 'internal' ELSE 'external' END
       FROM public.profiles p WHERE p.id = p_poster_id),
    'unknown');
$$;
REVOKE ALL ON FUNCTION public.fn_support_case_class(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_admin_person_name(p_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT COALESCE(p.username, p.display_name) FROM public.profiles p WHERE p.id = p_id;
$$;
REVOKE ALL ON FUNCTION public.fn_admin_person_name(uuid) FROM PUBLIC, anon, authenticated;

-- One row as the console shows it.
CREATE OR REPLACE FUNCTION public.fn_admin_support_case_json(p_case public.support_cases)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'id', p_case.id,
    'kind', p_case.kind,
    'channel', p_case.channel,
    'status', p_case.status,
    'summary', p_case.summary,
    'metadata', p_case.metadata,
    'created_at', p_case.created_at,
    'updated_at', p_case.updated_at,
    'age_hours', round((extract(epoch FROM (COALESCE(p_case.resolved_at, now()) - p_case.created_at)) / 3600)::numeric, 1),
    'poster_id', p_case.poster_id,
    'poster_name', public.fn_admin_person_name(p_case.poster_id),
    'can_reply', p_case.poster_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_case.poster_id),
    'cls', public.fn_support_case_class(p_case.bounty_id, p_case.poster_id),
    'bounty_id', p_case.bounty_id,
    'bounty_title', (SELECT b.title FROM public.bounties b WHERE b.id = p_case.bounty_id),
    'assigned_to', p_case.assigned_to,
    'assigned_name', public.fn_admin_person_name(p_case.assigned_to),
    'assigned_at', p_case.assigned_at,
    'resolved_at', p_case.resolved_at,
    'resolved_by', p_case.resolved_by,
    'resolved_by_name', public.fn_admin_person_name(p_case.resolved_by),
    'note_count', (SELECT count(*) FROM public.support_case_notes n WHERE n.case_id = p_case.id),
    'last_note_at', (SELECT max(n.created_at) FROM public.support_case_notes n WHERE n.case_id = p_case.id)
  );
$$;
REVOKE ALL ON FUNCTION public.fn_admin_support_case_json(public.support_cases) FROM PUBLIC, anon, authenticated;

-- ── List ──────────────────────────────────────────────────────────────────
-- p_status: 'open' (open + in_progress, oldest first), 'resolved' (newest
-- resolved first) or 'all'. p_class: external (default) / internal / unknown / all.
CREATE OR REPLACE FUNCTION public.admin_support_cases(
  p_status text DEFAULT 'open',
  p_class  text DEFAULT 'external',
  p_limit  integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
  PERFORM public.admin_assert_role();
  IF p_status NOT IN ('open', 'resolved', 'all') THEN
    RAISE EXCEPTION 'p_status must be open, resolved or all' USING ERRCODE = '22023';
  END IF;
  IF p_class NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'p_class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH c AS (
      SELECT s, public.fn_support_case_class(s.bounty_id, s.poster_id) AS cls
        FROM public.support_cases s
    ), f AS (
      SELECT * FROM c WHERE p_class = 'all' OR cls = p_class
    )
    SELECT jsonb_build_object(
      'status', p_status,
      'class', p_class,
      'counts', jsonb_build_object(
        'open', (SELECT count(*) FROM f WHERE (f.s).status = 'open'),
        'in_progress', (SELECT count(*) FROM f WHERE (f.s).status = 'in_progress'),
        'resolved', (SELECT count(*) FROM f WHERE (f.s).status = 'resolved'),
        'oldest_open_at', (SELECT min((f.s).created_at) FROM f WHERE (f.s).status <> 'resolved')),
      'items', COALESCE((
        SELECT jsonb_agg(public.fn_admin_support_case_json(x.s) ORDER BY x.k1, x.k2)
          FROM (
            SELECT f.s,
                   CASE WHEN p_status = 'resolved' THEN -extract(epoch FROM (f.s).resolved_at)
                        ELSE extract(epoch FROM (f.s).created_at) END AS k1,
                   (f.s).id AS k2
              FROM f
             WHERE p_status = 'all'
                OR (p_status = 'open' AND (f.s).status <> 'resolved')
                OR (p_status = 'resolved' AND (f.s).status = 'resolved')
             ORDER BY 2, 3
             LIMIT v_limit
          ) x), '[]'::jsonb)
    )
  );
END;
$$;

-- ── One case's history ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_support_case_notes(p_case_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_case public.support_cases;
BEGIN
  PERFORM public.admin_assert_role();
  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support case not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object(
    'case', public.fn_admin_support_case_json(v_case),
    'notes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', n.id, 'kind', n.kind, 'body', n.body, 'created_at', n.created_at,
               'admin_id', n.admin_id, 'admin_name', public.fn_admin_person_name(n.admin_id))
               ORDER BY n.created_at, n.id)
        FROM public.support_case_notes n WHERE n.case_id = p_case_id), '[]'::jsonb));
END;
$$;

-- ── Assign ────────────────────────────────────────────────────────────────
-- p_admin_id NULL = take it yourself. The assignee must be an admin account.
CREATE OR REPLACE FUNCTION public.admin_assign_support_case(p_case_id uuid, p_admin_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin    uuid := auth.uid();
  v_assignee uuid := COALESCE(p_admin_id, auth.uid());
  v_case     public.support_cases;
BEGIN
  PERFORM public.admin_assert_role();

  IF NOT EXISTS (
    SELECT 1 FROM auth.users u
     WHERE u.id = v_assignee AND u.deleted_at IS NULL
       AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin'
  ) THEN
    RAISE EXCEPTION 'cases can only be assigned to an admin' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support case not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_case.status = 'resolved' THEN
    RAISE EXCEPTION 'this case is resolved' USING ERRCODE = '22023';
  END IF;
  IF v_case.assigned_to = v_assignee THEN
    RETURN public.fn_admin_support_case_json(v_case) || jsonb_build_object('unchanged', true);
  END IF;

  UPDATE public.support_cases
     SET assigned_to = v_assignee,
         assigned_at = now(),
         status      = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
         updated_at  = now()
   WHERE id = p_case_id
  RETURNING * INTO v_case;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'support_case_assigned',
    -- target_user_id is NOT NULL: the person the case is about, else the admin.
    COALESCE(v_case.poster_id, v_admin), v_case.bounty_id,
    format('Assigned to @%s', COALESCE(public.fn_admin_person_name(v_assignee), v_assignee::text)),
    'success',
    jsonb_build_object('support_case_id', p_case_id, 'assigned_to', v_assignee, 'kind', v_case.kind));

  RETURN public.fn_admin_support_case_json(v_case);
END;
$$;

-- ── Internal note ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_add_support_case_note(p_case_id uuid, p_body text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin uuid := auth.uid();
  v_body  text := btrim(COALESCE(p_body, ''));
  v_case  public.support_cases;
  v_note  uuid;
BEGIN
  PERFORM public.admin_assert_role();
  IF length(v_body) = 0 OR length(v_body) > 2000 THEN
    RAISE EXCEPTION 'A note of 1 to 2000 characters is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support case not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.support_case_notes (case_id, admin_id, kind, body)
  VALUES (p_case_id, v_admin, 'note', v_body)
  RETURNING id INTO v_note;

  UPDATE public.support_cases SET updated_at = now() WHERE id = p_case_id RETURNING * INTO v_case;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'support_case_note', COALESCE(v_case.poster_id, v_admin), v_case.bounty_id,
    left(v_body, 500), 'success',
    jsonb_build_object('support_case_id', p_case_id, 'note_id', v_note));

  RETURN jsonb_build_object('note_id', v_note);
END;
$$;

-- ── Reply to the person ───────────────────────────────────────────────────
-- Through send_system_notification('support_case_reply'): a bell row and an
-- outbox row, which process-notification delivers by push and email.
CREATE OR REPLACE FUNCTION public.admin_reply_support_case(p_case_id uuid, p_body text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin uuid := auth.uid();
  v_body  text := btrim(COALESCE(p_body, ''));
  v_case  public.support_cases;
  v_note  uuid;
BEGIN
  PERFORM public.admin_assert_role();
  IF length(v_body) = 0 OR length(v_body) > 2000 THEN
    RAISE EXCEPTION 'A reply of 1 to 2000 characters is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support case not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_case.status = 'resolved' THEN
    RAISE EXCEPTION 'this case is resolved' USING ERRCODE = '22023';
  END IF;
  IF v_case.poster_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_case.poster_id) THEN
    RAISE EXCEPTION 'this case has no account to reply to'
      USING ERRCODE = 'P0002', HINT = 'Reply by email instead, then add a note saying so.';
  END IF;

  -- A double tap: the same reply within 2 minutes is not sent twice.
  SELECT n.id INTO v_note
    FROM public.support_case_notes n
   WHERE n.case_id = p_case_id AND n.kind = 'reply' AND n.body = v_body
     AND n.created_at > now() - interval '2 minutes'
   LIMIT 1;
  IF v_note IS NOT NULL THEN
    RETURN jsonb_build_object('note_id', v_note, 'already_sent', true);
  END IF;

  PERFORM public.send_system_notification(
    v_case.poster_id,
    'support_case_reply',
    'Bounty support',
    v_body,
    jsonb_strip_nulls(jsonb_build_object('supportCaseId', p_case_id, 'bountyId', v_case.bounty_id)));

  INSERT INTO public.support_case_notes (case_id, admin_id, kind, body)
  VALUES (p_case_id, v_admin, 'reply', v_body)
  RETURNING id INTO v_note;

  UPDATE public.support_cases
     SET status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
         updated_at = now()
   WHERE id = p_case_id;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'support_case_replied', v_case.poster_id, v_case.bounty_id,
    left(v_body, 500), 'success',
    jsonb_build_object('support_case_id', p_case_id, 'note_id', v_note));

  RETURN jsonb_build_object('note_id', v_note, 'already_sent', false);
END;
$$;

-- ── Resolve ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_resolve_support_case(p_case_id uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin uuid := auth.uid();
  v_note  text := btrim(COALESCE(p_note, ''));
  v_case  public.support_cases;
  v_log   uuid;
BEGIN
  PERFORM public.admin_assert_role();
  IF length(v_note) = 0 OR length(v_note) > 1000 THEN
    RAISE EXCEPTION 'Say how it was resolved (1 to 1000 characters)' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support case not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_case.status = 'resolved' THEN
    RETURN public.fn_admin_support_case_json(v_case) || jsonb_build_object('already_resolved', true);
  END IF;

  UPDATE public.support_cases
     SET status = 'resolved', resolved_at = now(), resolved_by = v_admin, updated_at = now()
   WHERE id = p_case_id
  RETURNING * INTO v_case;

  INSERT INTO public.support_case_notes (case_id, admin_id, kind, body)
  VALUES (p_case_id, v_admin, 'resolution', v_note);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'support_case_resolved', COALESCE(v_case.poster_id, v_admin), v_case.bounty_id,
    v_note, 'success',
    jsonb_build_object('support_case_id', p_case_id, 'kind', v_case.kind, 'channel', v_case.channel,
                       'open_hours', round((extract(epoch FROM (now() - v_case.created_at)) / 3600)::numeric, 1)))
  RETURNING id INTO v_log;

  RETURN public.fn_admin_support_case_json(v_case) || jsonb_build_object('action_log_id', v_log);
END;
$$;

-- ── Feedback and ideas (read-only) ────────────────────────────────────────
-- p_source: 'feedback' (feedback_reports) or 'ideas' (feature_requests).
-- Waiting ones first (oldest first), then the rest (newest first).
CREATE OR REPLACE FUNCTION public.admin_support_feedback(
  p_source text DEFAULT 'feedback',
  p_class  text DEFAULT 'external',
  p_limit  integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
  PERFORM public.admin_assert_role();
  IF p_source NOT IN ('feedback', 'ideas') THEN
    RAISE EXCEPTION 'p_source must be feedback or ideas' USING ERRCODE = '22023';
  END IF;
  IF p_class NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'p_class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH rows AS (
      SELECT r.id, r.user_id, r.subject AS title, r.description, r.status, r.created_at,
             r.screenshot_url, r.app_version, r.platform,
             r.status IN ('open', 'in_progress') AS waiting
        FROM public.feedback_reports r
       WHERE p_source = 'feedback'
      UNION ALL
      SELECT r.id, r.user_id, r.title, r.description, r.status, r.created_at,
             NULL, NULL, NULL,
             r.status IN ('submitted', 'planned', 'in_progress')
        FROM public.feature_requests r
       WHERE p_source = 'ideas'
    ), classed AS (
      SELECT rows.*,
             CASE WHEN p.id IS NULL THEN 'unknown'
                  WHEN COALESCE(p.is_internal, false) THEN 'internal'
                  ELSE 'external' END AS cls,
             COALESCE(p.username, p.display_name) AS user_name
        FROM rows LEFT JOIN public.profiles p ON p.id = rows.user_id
    ), f AS (
      SELECT * FROM classed WHERE p_class = 'all' OR cls = p_class
    )
    SELECT jsonb_build_object(
      'source', p_source,
      'class', p_class,
      'counts', jsonb_build_object(
        'waiting', (SELECT count(*) FROM f WHERE waiting),
        'total', (SELECT count(*) FROM f)),
      'items', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', x.id, 'user_id', x.user_id, 'user_name', x.user_name, 'cls', x.cls,
                 'title', x.title, 'description', x.description, 'status', x.status,
                 'waiting', x.waiting, 'created_at', x.created_at,
                 'age_hours', round((extract(epoch FROM (now() - x.created_at)) / 3600)::numeric, 1),
                 'screenshot_url', x.screenshot_url, 'app_version', x.app_version, 'platform', x.platform)
                 ORDER BY x.waiting DESC,
                          CASE WHEN x.waiting THEN extract(epoch FROM x.created_at) ELSE -extract(epoch FROM x.created_at) END)
          FROM (SELECT * FROM f
                 ORDER BY waiting DESC,
                          CASE WHEN waiting THEN extract(epoch FROM created_at) ELSE -extract(epoch FROM created_at) END
                 LIMIT v_limit) x), '[]'::jsonb)
    )
  );
END;
$$;

-- ── Grants ────────────────────────────────────────────────────────────────
-- New public functions get EXECUTE for anon directly; revoke it by name.
REVOKE ALL ON FUNCTION public.admin_support_cases(text, text, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_support_case_notes(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_assign_support_case(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_add_support_case_note(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_reply_support_case(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_resolve_support_case(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_support_feedback(text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_support_cases(text, text, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_support_case_notes(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_assign_support_case(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_add_support_case_note(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reply_support_case(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resolve_support_case(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_support_feedback(text, text, integer) TO authenticated;
