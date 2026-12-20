-- What both people are told when a job is paid (#1190, #1191, #1234, and the
-- wording half of #1182).
--
-- Until now one approval could buzz the helper three times in the same second:
-- "Work Approved! Payment is on its way" (sent even when nothing had been paid,
-- and for jobs done for honor), "Please rate the poster", and "Payment added to
-- your balance". The last one is the only notice that tells a newly paid helper
-- how to get the money out, and it carried no type, so it never reached the bell
-- and opened the wrong screen. And when our team held a payment to check it,
-- nobody was told. A day later the poster who had approved got "X is waiting on
-- your review", and the helper got "the poster hasn't responded".
--
-- 1. fn_notify_payee_on_release            the money notice, for every helper who is
--                                          paid into their balance, with the amount
-- 2. handle_completion_review_notification says what is true about the payment, and
--                                          nothing when (1) already said it
-- 3. fn_remind_pending_hunter_ratings      asks the helper for a rating an hour
--                                          later, if they haven't left one
-- 4. fn_notify_release_review              a payment our team is checking, has
--                                          stopped, or has let through
-- 5. fn_process_completion_review_window   no reminders to a poster who already said
--                                          yes
--
-- Notices only. Nothing here moves money or changes a decision.
--
-- Depends on 20261216140000 (fn_bounty_payment_sent).
-- Rollback: supabase/rollbacks/production/20261216140100_payment_notices.down.sql

-- ---------------------------------------------------------------------------
-- 1. Paid into their Bounty balance
-- ---------------------------------------------------------------------------
-- On the ledger row itself, so every way a wallet job can be paid is covered
-- (20260912033828 says why). It used to cover only helpers without payout setup.
CREATE OR REPLACE FUNCTION public.fn_notify_payee_on_release()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ready  boolean;
  v_amount numeric := abs(COALESCE(NEW.amount, 0));
  v_money  text := '$' || to_char(abs(COALESCE(NEW.amount, 0)), 'FM999999990.00');
  v_title  text;
  v_job    text;
  -- A dispute settlement: support decided, the poster didn't approve.
  v_settled boolean := COALESCE(NEW.metadata ->> 'reason', '') LIKE 'dispute%';
BEGIN
  IF NEW.user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(p.stripe_connect_account_id IS NOT NULL AND COALESCE(p.stripe_connect_payouts_enabled, false), false)
    INTO v_ready
    FROM public.profiles p
   WHERE p.id = NEW.user_id;

  SELECT NULLIF(left(btrim(COALESCE(b.title, '')), 80), '') INTO v_job
    FROM public.bounties b WHERE b.id = NEW.bounty_id;

  v_title := CASE
    WHEN v_settled OR NEW.bounty_id IS NULL THEN v_money || ' added to your balance'
    ELSE COALESCE(public.fn_job_poster_first_name(NEW.bounty_id), 'The poster') || ' approved your work'
  END;

  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(NEW.user_id),
    v_title,
    v_money || CASE WHEN v_job IS NULL THEN '' ELSE ' for "' || v_job || '"' END || ' is in your Bounty balance.'
      || CASE WHEN COALESCE(v_ready, false) THEN '' ELSE ' Finish payout setup to move it to your bank account.' END,
    jsonb_build_object(
      -- Opens payout setup when that is the next step, otherwise the job.
      'type',           CASE WHEN COALESCE(v_ready, false) THEN 'payment' ELSE 'payout_setup_required' END,
      'kind',           CASE WHEN COALESCE(v_ready, false) THEN 'release_credited' ELSE 'release_pending_payout_setup' END,
      'bounty_id',      NEW.bounty_id,
      'bountyId',       NEW.bounty_id,
      'amount',         v_amount,
      'transaction_id', NEW.id),
    NEW.bounty_id::text);

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_payee_on_release failed for tx %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_notify_payee_on_release() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_wallet_tx_notify_unready_payee ON public.wallet_transactions;
DROP TRIGGER IF EXISTS trg_wallet_tx_notify_unready_payee_on_promote ON public.wallet_transactions;
DROP TRIGGER IF EXISTS trg_wallet_tx_notify_payee ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_notify_payee
  AFTER INSERT ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.type = 'release' AND NEW.status = 'completed')
  EXECUTE FUNCTION public.fn_notify_payee_on_release();
DROP TRIGGER IF EXISTS trg_wallet_tx_notify_payee_on_promote ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_notify_payee_on_promote
  AFTER UPDATE ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.type = 'release' AND NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed')
  EXECUTE FUNCTION public.fn_notify_payee_on_release();
DROP FUNCTION IF EXISTS public.fn_notify_unready_payee_on_release();

-- ---------------------------------------------------------------------------
-- 2. The work was approved, or changes were asked for
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_completion_review_notification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  b       public.bounties%ROWTYPE;
  v_title text;
  v_name  text;
  v_body  text;
BEGIN
  IF OLD.status IS NOT DISTINCT FROM NEW.status
     OR NEW.hunter_id IS NULL
     OR NEW.status NOT IN ('approved', 'revision_requested')
  THEN
    RETURN NEW;
  END IF;

  -- A notice that can't be written must never undo the review itself.
  BEGIN
    SELECT * INTO b FROM public.bounties WHERE id = NEW.bounty_id;
    v_title := left(COALESCE(NULLIF(btrim(b.title), ''), 'your bounty'), 80);

    IF NEW.status = 'approved' THEN
      -- Paid into their balance: fn_notify_payee_on_release told them, with the
      -- amount. Decided in a dispute: the dispute notice told them.
      IF EXISTS (SELECT 1 FROM public.wallet_transactions w
                  WHERE w.bounty_id = NEW.bounty_id AND w.type::text = 'release' AND w.status::text = 'completed')
         OR EXISTS (SELECT 1 FROM public.bounty_disputes d
                     WHERE d.bounty_id = NEW.bounty_id AND d.status IN ('resolved', 'resolved_hunter_wins'))
      THEN
        RETURN NEW;
      END IF;

      v_name := COALESCE(public.fn_job_poster_first_name(NEW.bounty_id), 'The poster');
      v_body := CASE
        WHEN COALESCE(b.is_for_honor, false)
          THEN '"' || v_title || '" is done. Thank you for helping.'
        WHEN public.fn_bounty_payment_sent(NEW.bounty_id)
          THEN 'Your payment for "' || v_title || '" is on its way.'
        ELSE 'Your payment for "' || v_title || '" is still held by Bounty. We''ll tell you when it''s sent.'
      END;
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      VALUES (
        jsonb_build_array(NEW.hunter_id),
        v_name || ' approved your work',
        v_body,
        jsonb_build_object(
          'type', 'completion',
          'subtype', 'approval',
          'bounty_id', NEW.bounty_id,
          'bountyId', NEW.bounty_id,
          'submission_id', NEW.id
        ),
        NEW.bounty_id::text
      );

    ELSE
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      VALUES (
        jsonb_build_array(NEW.hunter_id),
        'Revision Requested',
        'The poster requested changes to "' || v_title || '". Check the feedback and resubmit.',
        jsonb_build_object(
          'type', 'completion',
          'subtype', 'revision_requested',
          'isRevision', true,
          'feedback', NEW.poster_feedback,
          'bounty_id', NEW.bounty_id,
          'bountyId', NEW.bounty_id,
          'submission_id', NEW.id
        ),
        NEW.bounty_id::text
      );
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'handle_completion_review_notification: notice skipped for submission %: %', NEW.id, SQLERRM;
  END;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_completion_review_notification() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Ask for a rating later, and only if there isn't one
-- ---------------------------------------------------------------------------
ALTER TABLE public.completion_submissions
  ADD COLUMN IF NOT EXISTS hunter_rating_prompt_sent_at timestamptz;
COMMENT ON COLUMN public.completion_submissions.hunter_rating_prompt_sent_at IS
  'When the helper was asked to rate the poster. Server-owned: fn_remind_pending_hunter_ratings.';

CREATE OR REPLACE FUNCTION public.fn_remind_pending_hunter_ratings()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
BEGIN
  -- FOR UPDATE OF cs ... SKIP LOCKED claims each eligible submission for the
  -- duration of this function's transaction. Without it, two overlapping
  -- cron invocations (this runs every 15 minutes, so overlap is possible if
  -- a run is ever slow) could both select the same NULL-sent_at row before
  -- either UPDATE below commits, and both enqueue a "rate your hunter"
  -- notification for it. SKIP LOCKED makes the second invocation simply skip
  -- any row the first has already locked, rather than block and duplicate.
  FOR r IN
    SELECT cs.id AS submission_id, cs.bounty_id, cs.hunter_id,
           COALESCE(b.poster_id, b.user_id) AS poster_id,
           b.title AS bounty_title, p.username AS hunter_username
    FROM public.completion_submissions cs
    JOIN public.bounties b ON b.id = cs.bounty_id
    LEFT JOIN public.profiles p ON p.id = cs.hunter_id
    WHERE cs.status = 'approved'
      AND cs.reviewed_at IS NOT NULL
      AND cs.reviewed_at < now() - interval '24 hours'
      AND cs.poster_rating_reminder_sent_at IS NULL
      AND COALESCE(b.poster_id, b.user_id) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.ratings rt
        WHERE rt.bounty_id = cs.bounty_id
          AND rt.from_user_id = COALESCE(b.poster_id, b.user_id)
          AND rt.to_user_id = cs.hunter_id
      )
    FOR UPDATE OF cs SKIP LOCKED
  LOOP
    BEGIN
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      VALUES (
        jsonb_build_array(r.poster_id),
        'Rate your hunter',
        'How did ' || COALESCE(r.hunter_username, 'your hunter') || ' do on "' || left(COALESCE(r.bounty_title, 'your bounty'), 80) || '"? A quick rating helps other posters.',
        jsonb_build_object(
          'type', 'rating_reminder',
          'bounty_id', r.bounty_id,
          'bountyId', r.bounty_id,
          'hunter_id', r.hunter_id,
          'hunterId', r.hunter_id,
          'submission_id', r.submission_id
        ),
        r.bounty_id::text
      );

      UPDATE public.completion_submissions
      SET poster_rating_reminder_sent_at = now()
      WHERE id = r.submission_id;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'fn_remind_pending_hunter_ratings: skipping submission % after error: %', r.submission_id, SQLERRM;
    END;
  END LOOP;

  -- The helper's turn, an hour after approval and only if they haven't rated:
  -- it used to arrive in the same second as the news that they were paid.
  -- Nobody approved more than a day ago is asked, so a first run is quiet.
  FOR r IN
    SELECT cs.id AS submission_id, cs.bounty_id, cs.hunter_id,
           b.title AS bounty_title, public.fn_job_poster_first_name(b.id) AS poster_name
    FROM public.completion_submissions cs
    JOIN public.bounties b ON b.id = cs.bounty_id
    WHERE cs.status = 'approved'
      AND cs.reviewed_at < now() - interval '1 hour'
      AND cs.reviewed_at > now() - interval '24 hours'
      AND cs.hunter_rating_prompt_sent_at IS NULL
      AND cs.hunter_id IS NOT NULL
      AND b.status::text = 'completed'
      AND b.accepted_by = cs.hunter_id
      AND COALESCE(b.poster_id, b.user_id) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.ratings rt
        WHERE rt.bounty_id = cs.bounty_id
          AND rt.from_user_id = cs.hunter_id
          AND rt.to_user_id = COALESCE(b.poster_id, b.user_id)
      )
    FOR UPDATE OF cs SKIP LOCKED
  LOOP
    BEGIN
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      VALUES (
        jsonb_build_array(r.hunter_id),
        CASE WHEN r.poster_name IS NULL THEN 'How did the job go?' ELSE 'How was working with ' || r.poster_name || '?' END,
        'Leave a quick rating for "' || left(COALESCE(NULLIF(btrim(r.bounty_title), ''), 'your job'), 80)
          || '". It helps the next person who is asked to help.',
        jsonb_build_object(
          'type', 'completion',
          'subtype', 'rating_prompt',
          'bounty_id', r.bounty_id,
          'bountyId', r.bounty_id,
          'submission_id', r.submission_id
        ),
        r.bounty_id::text
      );

      UPDATE public.completion_submissions
      SET hunter_rating_prompt_sent_at = now()
      WHERE id = r.submission_id;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'fn_remind_pending_hunter_ratings: skipping helper prompt for submission % after error: %', r.submission_id, SQLERRM;
    END;
  END LOOP;
END;
$$;

-- Only the schedule runs this. Any signed-in person could (#1218).
REVOKE ALL ON FUNCTION public.fn_remind_pending_hunter_ratings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_remind_pending_hunter_ratings() TO service_role;

-- ---------------------------------------------------------------------------
-- 4. A payment our team is checking
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_notify_release_review()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_job    text;
  v_poster text;
  v_helper text;
  v_data   jsonb := jsonb_build_object('type', 'payment', 'bounty_id', NEW.bounty_id, 'bountyId', NEW.bounty_id);
BEGIN
  SELECT '"' || left(COALESCE(NULLIF(btrim(b.title), ''), 'your job'), 80) || '"' INTO v_job
    FROM public.bounties b WHERE b.id = NEW.bounty_id;
  v_job    := COALESCE(v_job, 'your job');
  v_poster := COALESCE(public.fn_job_poster_first_name(NEW.bounty_id), 'The poster');
  v_helper := public.get_display_name(NEW.hunter_id);

  IF NEW.status = 'release_pending' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES
      (jsonb_build_array(NEW.poster_id), 'We''re checking this payment',
       'You approved ' || v_job || '. Our team checks some payments before they go out, and this is one of them. '
         || 'Your money is still held, and you don''t need to do anything.',
       v_data || jsonb_build_object('kind', 'release_held'), NEW.bounty_id::text),
      (jsonb_build_array(NEW.hunter_id), v_poster || ' approved your work',
       'Our team checks some payments before they go out, and yours for ' || v_job
         || ' is one of them. You don''t need to do anything. We''ll tell you when it''s sent.',
       v_data || jsonb_build_object('kind', 'release_held'), NEW.bounty_id::text);

  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'rejected' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES
      (jsonb_build_array(NEW.poster_id), 'This payment was stopped',
       'Our team didn''t approve the payment for ' || v_job
         || '. Your money is still held. Contact Bounty support and we''ll work out what happens next.',
       v_data || jsonb_build_object('kind', 'release_rejected'), NEW.bounty_id::text),
      (jsonb_build_array(NEW.hunter_id), 'Your payment was stopped',
       'Our team didn''t approve the payment for ' || v_job
         || '. The money is still held. Contact Bounty support and we''ll work out what happens next.',
       v_data || jsonb_build_object('kind', 'release_rejected'), NEW.bounty_id::text);

  -- Let through. The helper hears it from the payment itself.
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'approved' AND NEW.released_at IS NOT NULL AND OLD.released_at IS NULL THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.poster_id), 'Your payment went out',
      'We finished checking, and your payment for ' || v_job || ' is on its way to ' || v_helper || '.',
      v_data || jsonb_build_object('kind', 'release_sent'), NEW.bounty_id::text);
  END IF;

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_release_review: notice skipped for review %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_notify_release_review() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_release_reviews_notify ON public.release_reviews;
CREATE TRIGGER trg_release_reviews_notify
  AFTER INSERT OR UPDATE OF status, released_at ON public.release_reviews
  FOR EACH ROW EXECUTE FUNCTION public.fn_notify_release_review();

-- ---------------------------------------------------------------------------
-- 5. Don't chase a poster who already said yes
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_process_completion_review_window()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_policy     public.completion_review_policy%ROWTYPE;
  r            record;
  v_due        timestamptz;
  v_t1         timestamptz;
  v_t2         timestamptz;
  v_hunter     text;
  v_title      text;
  v_blockers   text[];
  v_item       uuid;
  v_legacy     boolean;
  v_reminded   integer := 0;
  v_escalated  integer := 0;
  v_legacy_esc integer := 0;
  v_closed     integer := 0;
  v_errors     integer := 0;
  v_new_items  jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO v_policy FROM public.completion_review_policy WHERE id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'completion_review_policy row missing';
  END IF;

  -- ── A. Close queue items whose outcome has been decided ────────────────
  WITH decided AS (
    SELECT q.id,
           CASE
             WHEN cs.status = 'approved'           THEN 'poster_approved'
             WHEN cs.status = 'revision_requested' THEN 'poster_requested_revision'
             WHEN cs.status = 'rejected'           THEN 'poster_rejected'
             WHEN EXISTS (SELECT 1 FROM public.bounty_disputes d
                           WHERE d.bounty_id = q.bounty_id AND d.created_at >= q.opened_at AT TIME ZONE 'UTC')
                                                   THEN 'disputed'
             WHEN b.id IS NULL OR b.status::text <> 'in_progress' THEN 'bounty_closed'
           END AS resolution
    FROM public.trust_review_queue q
    LEFT JOIN public.completion_submissions cs ON cs.id = q.submission_id
    LEFT JOIN public.bounties b ON b.id = q.bounty_id
    WHERE q.kind = 'completion_review_overdue' AND q.status <> 'resolved'
    UNION ALL
    SELECT q.id,
           CASE
             WHEN d.id IS NULL OR d.status IN ('open', 'under_review') THEN NULL
             WHEN d.status = 'resolved_poster_wins' THEN 'dispute_resolved_poster'
             WHEN d.status = 'resolved_hunter_wins' THEN 'dispute_resolved_hunter'
             ELSE 'dispute_closed'
           END
    FROM public.trust_review_queue q
    LEFT JOIN public.bounty_disputes d ON d.id = q.dispute_id
    WHERE q.kind = 'dispute' AND q.status <> 'resolved'
  )
  UPDATE public.trust_review_queue q
     SET status = 'resolved', resolution = decided.resolution, resolution_source = 'system',
         resolved_at = now(), updated_at = now()
    FROM decided
   WHERE q.id = decided.id AND decided.resolution IS NOT NULL;
  GET DIAGNOSTICS v_closed = ROW_COUNT;

  -- ── B. Reminders and escalation ────────────────────────────────────────
  FOR r IN
    SELECT cs.id AS submission_id, cs.bounty_id, cs.hunter_id, cs.submitted_at,
           cs.review_reminder_24h_sent_at AS r24, cs.review_reminder_48h_sent_at AS r48,
           COALESCE(b.poster_id, b.user_id) AS poster_id, b.title, b.amount, b.is_for_honor
    FROM public.completion_submissions cs
    JOIN public.bounties b ON b.id = cs.bounty_id
    WHERE cs.status = 'pending'
      AND cs.review_escalated_at IS NULL
      AND cs.submitted_at <= now() - make_interval(hours => v_policy.first_reminder_hours)
      AND b.status::text = 'in_progress'
      AND b.accepted_by = cs.hunter_id
      AND COALESCE(b.poster_id, b.user_id) IS NOT NULL
      -- Support already owns a disputed bounty.
      AND NOT EXISTS (SELECT 1 FROM public.bounty_disputes d
                       WHERE d.bounty_id = cs.bounty_id AND d.status IN ('open', 'under_review'))
      -- The poster already said yes: the payment is with our team to check, or
      -- a person is helping it through. Reminding them to review, or telling the
      -- helper they went quiet, would be wrong.
      AND NOT EXISTS (SELECT 1 FROM public.release_reviews rr
                       WHERE rr.bounty_id = cs.bounty_id AND rr.status IN ('release_pending', 'approved', 'rejected'))
      AND NOT EXISTS (SELECT 1 FROM public.support_cases sc
                       WHERE sc.bounty_id = cs.bounty_id AND sc.kind = 'release_blocked' AND sc.status <> 'resolved')
      -- Only the latest submission on the bounty runs a clock.
      AND NOT EXISTS (SELECT 1 FROM public.completion_submissions n
                       WHERE n.bounty_id = cs.bounty_id AND n.submitted_at > cs.submitted_at)
    ORDER BY cs.submitted_at
    FOR UPDATE OF cs SKIP LOCKED
  LOOP
    BEGIN
      v_due := r.submitted_at + make_interval(hours => v_policy.window_hours);
      v_t1  := r.submitted_at + make_interval(hours => v_policy.first_reminder_hours);
      v_t2  := r.submitted_at + make_interval(hours => v_policy.second_reminder_hours);
      v_hunter := public.get_display_name(r.hunter_id);
      v_title  := left(COALESCE(NULLIF(btrim(r.title), ''), 'your bounty'), 80);

      IF now() >= v_due THEN
        -- ── 72h: hand it to a human ──
        v_legacy   := v_due < v_policy.rollout_at;
        v_blockers := public.fn_completion_auto_release_blockers(r.submission_id);

        INSERT INTO public.trust_review_queue
          (kind, bounty_id, submission_id, poster_id, hunter_id, due_at, facts,
           auto_release_eligible, auto_release_blockers)
        VALUES
          ('completion_review_overdue', r.bounty_id, r.submission_id, r.poster_id, r.hunter_id, v_due,
           COALESCE(public.fn_bounty_party_activity(r.bounty_id), '{}'::jsonb)
             || jsonb_build_object('legacy', v_legacy, 'submitted_at', r.submitted_at,
                                   'reminders_sent', (r.r24 IS NOT NULL)::int + (r.r48 IS NOT NULL)::int),
           cardinality(v_blockers) = 0, v_blockers)
        ON CONFLICT (submission_id) WHERE kind = 'completion_review_overdue' DO NOTHING
        RETURNING id INTO v_item;

        UPDATE public.completion_submissions SET review_escalated_at = now() WHERE id = r.submission_id;

        PERFORM public.record_bounty_event(
          'completion_review_overdue:' || r.submission_id::text,
          'completion_review_overdue', 'system', r.bounty_id, NULL, v_due, r.amount,
          r.submission_id::text,
          jsonb_build_object('submission_id', r.submission_id, 'hunter_id', r.hunter_id,
                             'poster_id', r.poster_id, 'legacy', v_legacy,
                             'auto_release_eligible', cardinality(v_blockers) = 0,
                             'auto_release_blockers', to_jsonb(v_blockers),
                             'queue_item_id', v_item));

        IF v_legacy THEN
          v_legacy_esc := v_legacy_esc + 1;
        ELSE
          v_escalated := v_escalated + 1;
          INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
          VALUES (
            jsonb_build_array(r.poster_id),
            'Bounty support is reviewing',
            'You didn''t respond to ' || v_hunter || '''s work on "' || v_title
              || '" within ' || v_policy.window_hours || ' hours, so Bounty support is reviewing it now. '
              || 'You can still approve it or report a problem in the app.',
            jsonb_build_object('type', 'review_needed', 'subtype', 'review_escalated',
                               'bounty_id', r.bounty_id, 'bountyId', r.bounty_id,
                               'submission_id', r.submission_id, 'hunter_id', r.hunter_id,
                               'hunterId', r.hunter_id),
            r.bounty_id::text);
          INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
          VALUES (
            jsonb_build_array(r.hunter_id),
            'Bounty support is following up',
            'The poster hasn''t responded to your work on "' || v_title || '" in '
              || v_policy.window_hours || ' hours. Bounty support is reviewing it now and will let you know what happens.',
            jsonb_build_object('type', 'completion', 'subtype', 'review_escalated',
                               'bounty_id', r.bounty_id, 'bountyId', r.bounty_id,
                               'submission_id', r.submission_id),
            r.bounty_id::text);
        END IF;

        IF v_item IS NOT NULL THEN
          v_new_items := v_new_items || jsonb_build_object(
            'queueItemId', v_item, 'bountyId', r.bounty_id, 'title', v_title,
            'legacy', v_legacy, 'shadowEligible', cardinality(v_blockers) = 0);
        END IF;

      ELSIF now() >= v_t2 AND r.r48 IS NULL THEN
        -- ── 48h: last day. Notify only if the threshold passed after rollout. ──
        IF v_t2 >= v_policy.rollout_at THEN
          INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
          VALUES (
            jsonb_build_array(r.poster_id),
            'Last day to review',
            'Approve ' || v_hunter || '''s work on "' || v_title
              || '" or report a problem within 24 hours. After that, Bounty support reviews it.',
            jsonb_build_object('type', 'review_needed', 'subtype', 'review_reminder', 'stage', 'final',
                               'due_at', v_due, 'bounty_id', r.bounty_id, 'bountyId', r.bounty_id,
                               'submission_id', r.submission_id, 'hunter_id', r.hunter_id,
                               'hunterId', r.hunter_id),
            r.bounty_id::text);
          v_reminded := v_reminded + 1;
        END IF;
        -- One reminder per run: a late cron never sends 24h and 48h together.
        UPDATE public.completion_submissions
           SET review_reminder_48h_sent_at = now(),
               review_reminder_24h_sent_at = COALESCE(review_reminder_24h_sent_at, now())
         WHERE id = r.submission_id;

      ELSIF now() >= v_t1 AND r.r24 IS NULL THEN
        -- ── 24h ──
        IF v_t1 >= v_policy.rollout_at THEN
          INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
          VALUES (
            jsonb_build_array(r.poster_id),
            v_hunter || ' is waiting on your review',
            'Approve the work on "' || v_title || '" or report a problem within '
              || (v_policy.window_hours - v_policy.first_reminder_hours)
              || ' hours. After that, Bounty support reviews it.',
            jsonb_build_object('type', 'review_needed', 'subtype', 'review_reminder', 'stage', 'first',
                               'due_at', v_due, 'bounty_id', r.bounty_id, 'bountyId', r.bounty_id,
                               'submission_id', r.submission_id, 'hunter_id', r.hunter_id,
                               'hunterId', r.hunter_id),
            r.bounty_id::text);
          v_reminded := v_reminded + 1;
        END IF;
        UPDATE public.completion_submissions SET review_reminder_24h_sent_at = now()
         WHERE id = r.submission_id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_errors := v_errors + 1;
      RAISE WARNING 'fn_process_completion_review_window: submission % skipped: %', r.submission_id, SQLERRM;
    END;
  END LOOP;

  -- ── C. One page per run for whatever was newly escalated ───────────────
  IF jsonb_array_length(v_new_items) > 0 THEN
    PERFORM public.fn_trust_review_page_admins(
      '[Support] ' || jsonb_array_length(v_new_items) || ' review'
        || CASE WHEN jsonb_array_length(v_new_items) = 1 THEN '' ELSE 's' END
        || ' passed the ' || v_policy.window_hours || 'h window',
      (SELECT string_agg('"' || (i ->> 'title') || '"'
                         || CASE WHEN (i ->> 'legacy')::boolean THEN ' (pre-rollout)' ELSE '' END, ', ')
         FROM jsonb_array_elements(v_new_items) AS i),
      jsonb_build_object('items', v_new_items));
  END IF;

  RETURN jsonb_build_object(
    'reminders_sent', v_reminded, 'escalated', v_escalated, 'escalated_legacy', v_legacy_esc,
    'queue_items_closed', v_closed, 'errors', v_errors);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_process_completion_review_window() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_process_completion_review_window() TO service_role;
