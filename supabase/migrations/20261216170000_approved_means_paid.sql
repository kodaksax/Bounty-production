-- Approved means paid, and paid means finished (#1182, #1221).
--
-- The app and the website pay first and mark the work approved second. Everyone
-- who reads "approved" relies on that: it tells the helper, it shows the poster
-- that nothing is left to do, and it stops the review reminders. But the
-- database took the poster's word for it, so a direct API call could leave work
-- approved, unpaid and watched by nobody.
--
-- The other way round, the app makes three separate writes: pay, approve, close.
-- If it was closed or offline after the first, the helper had been paid and the
-- job stayed open for good.
--
-- 1. trg_completion_submissions_paid_approval  a person can approve paid work
--    only once its payment was sent
-- 2. fn_finish_paid_jobs                       every 15 minutes, closes a job
--    whose payment went through and that nobody closed
--
-- Must go out after the website change in this branch's base: before it, the
-- website approved first and this would refuse it.
--
-- Rollback: supabase/rollbacks/production/20261216170000_approved_means_paid.down.sql

-- ---------------------------------------------------------------------------
-- 1. Approved means paid
-- ---------------------------------------------------------------------------
-- A trigger of its own, because the check has to see payment rows the poster
-- cannot: the release belongs to the helper. It adds to
-- fn_completion_submissions_guard and runs after it.
CREATE OR REPLACE FUNCTION public.fn_completion_submissions_require_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  b public.bounties%ROWTYPE;
BEGIN
  -- The server's own steps carry no user: a reviewed release approves the work
  -- right after it pays. Staff decide disputes.
  IF auth.uid() IS NULL OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  SELECT * INTO b FROM public.bounties WHERE id = NEW.bounty_id;
  IF NOT FOUND
     OR COALESCE(b.is_for_honor, false)
     -- The third rail charges the card at release and refuses to until the work
     -- is approved, so there the approval has to come first.
     OR COALESCE(b.payment_architecture_version, 1) = 3
  THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
       SELECT 1 FROM public.wallet_transactions w
        WHERE w.bounty_id = b.id AND w.type::text = 'release' AND w.status::text = 'completed')
     -- Sent is enough: Stripe confirms a card payment minutes later.
     OR EXISTS (
       SELECT 1 FROM public.bounty_payments bp
        WHERE bp.bounty_id = b.id
          AND bp.status IN ('release_pending', 'released')
          AND bp.stripe_transfer_id IS NOT NULL)
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'paid_work_approval_requires_payment'
    USING ERRCODE = '42501',
          HINT = 'Release the payment first. The work is approved once it has been sent.';
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_completion_submissions_require_payment() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_completion_submissions_paid_approval ON public.completion_submissions;
CREATE TRIGGER trg_completion_submissions_paid_approval
  BEFORE UPDATE OF status ON public.completion_submissions
  FOR EACH ROW
  WHEN (NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved')
  EXECUTE FUNCTION public.fn_completion_submissions_require_payment();

-- ---------------------------------------------------------------------------
-- 2. Paid means finished
-- ---------------------------------------------------------------------------
-- Wallet jobs only: Stripe's webhook closes a card job when it confirms the
-- transfer. Ten minutes is long enough for the app to do it itself.
CREATE OR REPLACE FUNCTION public.fn_finish_paid_jobs(p_after interval DEFAULT interval '10 minutes')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  r      record;
  v_done integer := 0;
BEGIN
  FOR r IN
    SELECT b.id, paid.at
      FROM public.bounties b
      CROSS JOIN LATERAL (
        SELECT min(COALESCE(w.completed_at, w.created_at)) AS at
          FROM public.wallet_transactions w
         WHERE w.bounty_id = b.id
           AND w.type::text = 'release'
           AND w.status::text = 'completed'
           AND w.user_id = b.accepted_by) paid
     WHERE b.status::text = 'in_progress'
       AND b.accepted_by IS NOT NULL
       AND COALESCE(b.payment_architecture_version, 1) = 1
       AND paid.at < now() - p_after
       -- Anything contradictory is for a person.
       AND NOT EXISTS (SELECT 1 FROM public.wallet_transactions w
                        WHERE w.bounty_id = b.id AND w.type::text = 'refund' AND w.status::text IN ('pending', 'completed'))
       AND NOT EXISTS (SELECT 1 FROM public.bounty_disputes d
                        WHERE d.bounty_id = b.id AND d.status IN ('open', 'under_review'))
     FOR UPDATE OF b SKIP LOCKED
  LOOP
    BEGIN
      UPDATE public.completion_submissions s
         SET status = 'approved', reviewed_at = COALESCE(s.reviewed_at, r.at)
       WHERE s.id = (SELECT x.id FROM public.completion_submissions x
                      WHERE x.bounty_id = r.id
                      ORDER BY x.submitted_at DESC NULLS LAST LIMIT 1)
         AND s.status IN ('pending', 'revision_requested');

      UPDATE public.bounties
         SET status = 'completed', completed_at = r.at
       WHERE id = r.id AND status::text = 'in_progress';
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'fn_finish_paid_jobs: bounty % skipped: %', r.id, SQLERRM;
    END;
  END LOOP;
  RETURN v_done;
END;
$function$;

COMMENT ON FUNCTION public.fn_finish_paid_jobs(interval) IS
  'Closes wallet-funded jobs whose payment went to the helper but that nobody closed. Moves no money. Scheduled as finish-paid-jobs.';

REVOKE ALL ON FUNCTION public.fn_finish_paid_jobs(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_finish_paid_jobs(interval) TO service_role;

INSERT INTO public.job_health_expectations (job_name, max_silence, description)
VALUES ('finish-paid-jobs', interval '1 hour',
        'closes jobs whose payment went to the helper but that nobody closed (fn_finish_paid_jobs, every 15 min)')
ON CONFLICT (job_name) DO NOTHING;

DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'finish-paid-jobs';
  PERFORM cron.schedule('finish-paid-jobs', '4,19,34,49 * * * *',
    $$SELECT public.fn_finish_paid_jobs(); SELECT public.record_job_heartbeat('finish-paid-jobs');$$);
END
$do$;
