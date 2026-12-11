-- 14-day dispute escalation, run by the database.
--
-- The only auto-escalation was disputeService.escalateUnresolvedDisputes(),
-- called from scripts/dispute-automation-cron.js. Nothing schedules that script
-- and it cannot load, so no dispute was ever escalated by age.
--
-- fn_escalate_unresolved_disputes() flags every open or under_review dispute
-- older than 14 days and logs it. Admins are notified by the existing trigger
-- trg_bounty_disputes_notify_admins_escalated (20261208130000). The first run
-- notifies once for EVERY dispute already past 14 days.
--
-- Escalation only. It does not close disputes or move money: the script's other
-- step (autoCloseStaleDisputes) releases holds and is deliberately not
-- scheduled. Stripe chargebacks (status 'stripe_dispute') are left alone.
--
-- The job sets request.jwt.claim.role for the audit insert because
-- enforce_dispute_audit_log_actor() refuses a session with no signed-in user,
-- which every pg_cron session is. The previous value is put back.
--
-- Depends on: 20260925120000 (job_health_monitoring).
-- Idempotent.
--
-- DOWN:
--   SELECT cron.unschedule('escalate-unresolved-disputes-daily');
--   DELETE FROM public.job_health_expectations WHERE job_name = 'escalate-unresolved-disputes-daily';
--   DROP FUNCTION IF EXISTS public.fn_escalate_unresolved_disputes();

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_escalate_unresolved_disputes()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prior_role text := current_setting('request.jwt.claim.role', true);
  v_count      integer;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  -- bounty_disputes.created_at is timestamp without time zone, holding UTC.
  WITH due AS (
    UPDATE public.bounty_disputes
       SET escalated = true
     WHERE status IN ('open', 'under_review')
       AND escalated IS NOT TRUE
       AND created_at <= timezone('utc', now()) - interval '14 days'
    RETURNING id
  )
  INSERT INTO public.dispute_audit_log (dispute_id, action, actor_id, actor_type, details)
  SELECT id, 'escalated', NULL, 'system', jsonb_build_object('reason', 'Unresolved for 14 days')
    FROM due;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  PERFORM set_config('request.jwt.claim.role', COALESCE(v_prior_role, ''), true);
  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.fn_escalate_unresolved_disputes() IS
  'Daily pg_cron job: flags open/under_review disputes older than 14 days as escalated. Does not close them or move money.';

REVOKE ALL ON FUNCTION public.fn_escalate_unresolved_disputes() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_escalate_unresolved_disputes() TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, description)
VALUES ('escalate-unresolved-disputes-daily', '72 hours', NULL, 'SQL job; heartbeat appended to cron command')
ON CONFLICT (job_name) DO UPDATE SET max_silence = EXCLUDED.max_silence, description = EXCLUDED.description;

-- cron.schedule with an existing job name replaces that job.
DO $do$
BEGIN
  IF to_regprocedure('cron.schedule(text,text,text)') IS NULL THEN
    RAISE WARNING 'pg_cron not enabled — fn_escalate_unresolved_disputes() created but NOT scheduled.';
    RETURN;
  END IF;
  PERFORM cron.schedule(
    'escalate-unresolved-disputes-daily',
    '15 14 * * *',
    $cron$SELECT public.fn_escalate_unresolved_disputes(); SELECT public.record_job_heartbeat('escalate-unresolved-disputes-daily');$cron$
  );
END
$do$;

COMMIT;
