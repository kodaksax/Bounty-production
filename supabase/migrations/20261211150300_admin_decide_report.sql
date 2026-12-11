-- Report decisions record who decided (COM-04, SEC-07).
--
-- Before this, the console updated public.reports directly (status +
-- reviewed_at, report-service.updateReportStatus). There was no reviewed_by
-- column and no log, so none of prod's 6 decided reports says who decided
-- (2026-12-11: 4 resolved, 2 reviewed, 0 with a note).
--
-- Adds:
--   reports.reviewed_by
--   admin_decide_report(p_report_id, p_decision, p_note)
--     decision: reviewed (still looking; note optional) | resolved | dismissed
--     (note required). Sets status, reviewed_by, reviewed_at, resolution_notes
--     and writes admin_action_log 'report_decision'. Re-sending the same
--     decision with the same (or no) note is a no-op: no second log row.
--   fn_reports_guard_decision: a BEFORE UPDATE trigger. Callers holding an
--     end-user or admin JWT can no longer change status / reviewed_by /
--     reviewed_at / resolution_notes except through admin_decide_report.
--     That also closes a pre-existing gap: reports_update_own let a reporter
--     set their own pending report to 'resolved' or 'dismissed'. Backend
--     callers (service_role, cron, postgres) are not affected.
--   Drops policy reports_update_admin: the direct admin UPDATE path is gone.
--
-- Older decided reports keep reviewed_by NULL; the console shows "decider
-- not recorded" for them rather than guessing.
--
-- ORDER: after 20261211150000 (action type 'report_decision').
-- DOWN: supabase/rollbacks/{staging,production}/20261211150300_admin_decide_report.down.sql

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES auth.users (id) ON DELETE SET NULL;

COMMENT ON COLUMN public.reports.reviewed_by IS
  'Admin who made the latest decision, set by admin_decide_report (20261211150300). NULL on reports decided before it.';

-- ── Guard ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_reports_guard_decision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  -- admin_decide_report sets this transaction-local flag around its UPDATE.
  IF current_setting('app.report_decision', true) = 'on' THEN
    RETURN NEW;
  END IF;
  -- Backend contexts (service_role, cron, migrations) keep working.
  IF COALESCE(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
     OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
     OR NEW.resolution_notes IS DISTINCT FROM OLD.resolution_notes THEN
    RAISE EXCEPTION 'report decisions are made with admin_decide_report' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_reports_guard_decision() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reports_guard_decision ON public.reports;
CREATE TRIGGER trg_reports_guard_decision
  BEFORE UPDATE ON public.reports
  FOR EACH ROW EXECUTE FUNCTION public.fn_reports_guard_decision();

DROP POLICY IF EXISTS reports_update_admin ON public.reports;

-- ── Decide ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_decide_report(
  p_report_id uuid,
  p_decision  text,
  p_note      text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin   uuid := auth.uid();
  v_note    text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_report  public.reports;
  v_from    text;
  v_subject uuid;
  v_bounty  uuid;
  v_log     uuid;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_decision NOT IN ('reviewed', 'resolved', 'dismissed') THEN
    RAISE EXCEPTION 'decision must be reviewed, resolved or dismissed' USING ERRCODE = '22023';
  END IF;
  IF p_decision IN ('resolved', 'dismissed') AND v_note IS NULL THEN
    RAISE EXCEPTION 'Say why (a note is required to resolve or dismiss)' USING ERRCODE = '22023';
  END IF;
  IF length(COALESCE(v_note, '')) > 1000 THEN
    RAISE EXCEPTION 'The note can be at most 1000 characters' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_report FROM public.reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'P0002';
  END IF;
  v_from := v_report.status;

  -- Same decision again, nothing new to say: no-op.
  IF v_from = p_decision AND (v_note IS NULL OR v_note IS NOT DISTINCT FROM v_report.resolution_notes) THEN
    RETURN to_jsonb(v_report) || jsonb_build_object('unchanged', true);
  END IF;

  -- Who the report is about, for the log's target.
  BEGIN
    CASE v_report.content_type
      WHEN 'profile' THEN
        SELECT p.id INTO v_subject FROM public.profiles p WHERE p.id = v_report.content_id;
      WHEN 'bounty', 'job' THEN
        SELECT COALESCE(b.poster_id, b.user_id), b.id INTO v_subject, v_bounty
          FROM public.bounties b WHERE b.id = v_report.content_id;
      WHEN 'message' THEN
        SELECT m.sender_id INTO v_subject FROM public.messages m WHERE m.id = v_report.content_id;
      WHEN 'rating' THEN
        SELECT r.from_user_id INTO v_subject FROM public.ratings r WHERE r.id = v_report.content_id;
      ELSE
        v_subject := NULL;
    END CASE;
  EXCEPTION WHEN OTHERS THEN
    v_subject := NULL;  -- never block a decision on the lookup
  END;

  PERFORM set_config('app.report_decision', 'on', true);
  UPDATE public.reports
     SET status           = p_decision,
         reviewed_by      = v_admin,
         reviewed_at      = now(),
         resolution_notes = COALESCE(v_note, resolution_notes)
   WHERE id = p_report_id
  RETURNING * INTO v_report;
  PERFORM set_config('app.report_decision', 'off', true);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'report_decision',
    -- NOT NULL: the person reported, else the reporter, else the admin.
    COALESCE(v_subject, v_report.reporter_id, v_admin), v_bounty,
    COALESCE(v_note, format('Marked %s', p_decision)), 'success',
    jsonb_build_object('report_id', p_report_id, 'decision', p_decision, 'from_status', v_from,
                       'content_type', v_report.content_type, 'content_id', v_report.content_id,
                       'subject_user_id', v_subject, 'reporter_id', v_report.reporter_id))
  RETURNING id INTO v_log;

  RETURN to_jsonb(v_report) || jsonb_build_object('action_log_id', v_log);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_decide_report(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_decide_report(uuid, text, text) TO authenticated;
