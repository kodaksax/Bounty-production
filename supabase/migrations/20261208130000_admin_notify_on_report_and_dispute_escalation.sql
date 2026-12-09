-- SEC-08, Admin Operations Audit 2026-12-01.
--
-- lib/services/dispute-service.ts and lib/services/report-service.ts inserted
-- into public.admin_notifications to tell admins about an escalated dispute or
-- a new report. That table has never existed (staging catalog, 2026-12-08),
-- and the error was swallowed, so no admin was ever paged by either path.
--
-- Replace the client inserts with two AFTER triggers that call the one function
-- that pages admins, public.fn_notify_admins (admin_recipients routing, outbox
-- row for push + in-app, email for high/critical). A trigger runs for every
-- writer (the app, an edge function, SQL) and cannot be skipped by an old app
-- build.
--
--   1. public.reports AFTER INSERT (status 'pending')
--        type 'moderation_alert' (already allowed by notifications_type_check;
--        'new_report' is not, so it is not used)
--        severity: fraud / harassment -> 'high' (as the old client code
--                  intended); everything else -> 'medium'.
--   2. public.bounty_disputes AFTER UPDATE OF escalated, only on the
--      false/NULL -> true transition
--        type 'dispute_escalated', severity 'high'.
--
-- Deliberately NOT on dispute INSERT: a new dispute already pages admins via
-- trg_bounty_disputes_enqueue_review -> fn_trust_review_page_admins ->
-- fn_notify_admins (staging catalog, 2026-12-08). The audit said disputes
-- paged nobody; that holds for escalation only, so a second page on insert
-- would just be noise.
--
-- Both trigger functions swallow their own errors (RAISE WARNING): a paging
-- failure must never block a person filing a report or a dispute escalating.
-- They are SECURITY DEFINER with a pinned search_path and are not executable
-- by anon or authenticated (fn_notify_admins itself stays service_role-only).
--
-- Idempotent: CREATE OR REPLACE + DROP TRIGGER IF EXISTS.
--
-- DOWN:
--   DROP TRIGGER IF EXISTS trg_reports_notify_admins ON public.reports;
--   DROP TRIGGER IF EXISTS trg_bounty_disputes_notify_admins_escalated ON public.bounty_disputes;
--   DROP FUNCTION IF EXISTS public.trg_fn_reports_notify_admins();
--   DROP FUNCTION IF EXISTS public.trg_fn_bounty_disputes_notify_admins_escalated();

BEGIN;

CREATE OR REPLACE FUNCTION public.trg_fn_reports_notify_admins()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_severity text;
  v_reason   text;
  v_what     text;
  v_bounty   uuid;
BEGIN
  v_severity := CASE WHEN NEW.reason IN ('fraud', 'harassment') THEN 'high' ELSE 'medium' END;
  v_reason := CASE NEW.reason
    WHEN 'spam'          THEN 'spam or misleading'
    WHEN 'harassment'    THEN 'harassment'
    WHEN 'inappropriate' THEN 'inappropriate content'
    WHEN 'fraud'         THEN 'a scam'
    ELSE COALESCE(NEW.reason, 'a problem')
  END;
  v_what := CASE NEW.content_type
    WHEN 'bounty'  THEN 'A job'
    WHEN 'profile' THEN 'A person'
    WHEN 'message' THEN 'A message'
    WHEN 'rating'  THEN 'A review'
    ELSE 'Something'
  END;

  -- outbox.bounty_id only when the job still exists.
  IF NEW.content_type = 'bounty' AND NEW.content_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.bounties b WHERE b.id = NEW.content_id) THEN
    v_bounty := NEW.content_id;
  END IF;

  PERFORM public.fn_notify_admins(
    'moderation_alert',
    v_severity,
    'New report: ' || v_reason,
    v_what || ' was reported for ' || v_reason || '.',
    jsonb_build_object(
      'report_id',    NEW.id,
      'content_type', NEW.content_type,
      'content_id',   NEW.content_id,
      'reason',       NEW.reason,
      'bounty_id',    v_bounty,
      'bountyId',     v_bounty
    ),
    v_bounty
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trg_fn_reports_notify_admins: admins not paged for report %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fn_bounty_disputes_notify_admins_escalated()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_title text;
  v_bounty uuid;
BEGIN
  SELECT left(COALESCE(NULLIF(btrim(b.title), ''), 'a job'), 60), b.id
    INTO v_title, v_bounty
    FROM public.bounties b
   WHERE b.id = NEW.bounty_id;

  PERFORM public.fn_notify_admins(
    'dispute_escalated',
    'high',
    'Dispute escalated: #' || NEW.id::text,
    '"' || COALESCE(v_title, 'a job') || '": a dispute was escalated for an admin to decide. '
      || left(COALESCE(NEW.reason, ''), 140),
    jsonb_build_object(
      'disputeId', NEW.id,
      'bounty_id', v_bounty,
      'bountyId',  v_bounty
    ),
    v_bounty
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trg_fn_bounty_disputes_notify_admins_escalated: admins not paged for dispute %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_reports_notify_admins() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_fn_bounty_disputes_notify_admins_escalated() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reports_notify_admins ON public.reports;
CREATE TRIGGER trg_reports_notify_admins
  AFTER INSERT ON public.reports
  FOR EACH ROW
  WHEN (NEW.status = 'pending')
  EXECUTE FUNCTION public.trg_fn_reports_notify_admins();

DROP TRIGGER IF EXISTS trg_bounty_disputes_notify_admins_escalated ON public.bounty_disputes;
CREATE TRIGGER trg_bounty_disputes_notify_admins_escalated
  AFTER UPDATE OF escalated ON public.bounty_disputes
  FOR EACH ROW
  WHEN (NEW.escalated IS TRUE AND OLD.escalated IS DISTINCT FROM TRUE)
  EXECUTE FUNCTION public.trg_fn_bounty_disputes_notify_admins_escalated();

COMMIT;
