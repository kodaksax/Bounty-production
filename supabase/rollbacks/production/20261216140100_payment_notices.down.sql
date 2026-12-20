-- Rollback (production) of 20261216140100_payment_notices.sql.
-- Puts back the previous five behaviours. completion_submissions
-- .hunter_rating_prompt_sent_at is kept: dropping it would forget who was asked.

BEGIN;

DROP TRIGGER IF EXISTS trg_release_reviews_notify ON public.release_reviews;
DROP FUNCTION IF EXISTS public.fn_notify_release_review();

DROP TRIGGER IF EXISTS trg_wallet_tx_notify_payee ON public.wallet_transactions;
DROP TRIGGER IF EXISTS trg_wallet_tx_notify_payee_on_promote ON public.wallet_transactions;
DROP FUNCTION IF EXISTS public.fn_notify_payee_on_release();

CREATE OR REPLACE FUNCTION public.fn_notify_unready_payee_on_release()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ready   boolean;
  v_amount  numeric;
BEGIN
  IF NEW.user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(stripe_connect_account_id IS NOT NULL
                  AND COALESCE(stripe_connect_payouts_enabled, false), false)
    INTO v_ready
  FROM public.profiles
  WHERE id = NEW.user_id;

  -- Payout-ready hunters need no prompt: the money behaves as they expect.
  IF COALESCE(v_ready, false) THEN
    RETURN NULL;
  END IF;

  v_amount := ABS(COALESCE(NEW.amount, 0));

  INSERT INTO public.notifications_outbox (recipients, title, body, data)
  VALUES (
    jsonb_build_array(NEW.user_id),
    'Payment added to your balance',
    '$' || TO_CHAR(v_amount, 'FM999999990.00')
        || ' is in your Bounty balance. Finish payout setup to move it to your bank account.',
    jsonb_build_object(
      'kind',        'release_pending_payout_setup',
      'bounty_id',   NEW.bounty_id,
      'amount',      v_amount,
      'transaction_id', NEW.id
    )
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- A notification failure must never roll back a release that already moved
  -- money in the ledger. Warn loudly and let the release stand: the same
  -- fail-open discipline the reconciliation alerting uses.
  RAISE WARNING 'fn_notify_unready_payee_on_release failed for tx %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_wallet_tx_notify_unready_payee ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_notify_unready_payee
  AFTER INSERT ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.type = 'release' AND NEW.status = 'completed')
  EXECUTE FUNCTION public.fn_notify_unready_payee_on_release();
DROP TRIGGER IF EXISTS trg_wallet_tx_notify_unready_payee_on_promote ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_notify_unready_payee_on_promote
  AFTER UPDATE ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.type = 'release' AND NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed')
  EXECUTE FUNCTION public.fn_notify_unready_payee_on_release();

CREATE OR REPLACE FUNCTION public.handle_completion_review_notification()
RETURNS TRIGGER AS $$
DECLARE
  v_title    text;
  v_body     text;
BEGIN
  -- Only act on a real status transition into a reviewed state.
  IF OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;

  IF NEW.hunter_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(NULLIF(TRIM(b.title), ''), 'your bounty')
    INTO v_title
    FROM public.bounties b
   WHERE b.id = NEW.bounty_id;

  v_title := left(COALESCE(v_title, 'your bounty'), 80);

  IF NEW.status = 'approved' THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.hunter_id),
      'Work Approved! 🎉',
      'Your work on "' || v_title || '" was approved. Payment is on its way.',
      jsonb_build_object(
        'type', 'completion',
        'subtype', 'approval',
        'bounty_id', NEW.bounty_id,
        'bountyId', NEW.bounty_id,
        'submission_id', NEW.id
      ),
      NEW.bounty_id::text
    );

    -- Rating prompt, previously enqueued by the poster's review screens via
    -- approveAndRelease(notifyFn). Timing shifts slightly: it now fires on
    -- approval rather than after the escrow release call returns.
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.hunter_id),
      'Please rate the poster',
      'Please rate your experience for "' || v_title || '".',
      jsonb_build_object(
        'type', 'completion',
        'subtype', 'rating_prompt',
        'bounty_id', NEW.bounty_id,
        'bountyId', NEW.bounty_id,
        'submission_id', NEW.id
      ),
      NEW.bounty_id::text
    );

  ELSIF NEW.status = 'revision_requested' THEN
    v_body := 'The poster requested changes to "' || v_title || '". Check the feedback and resubmit.';

    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.hunter_id),
      'Revision Requested',
      v_body,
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

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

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
END;
$$;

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

COMMIT;
