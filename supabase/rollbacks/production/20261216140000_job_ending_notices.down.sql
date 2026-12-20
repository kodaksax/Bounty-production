-- Rollback (production) of 20261216140000_job_ending_notices.sql.
-- Puts back the previous status notice. Run 20261216140100's rollback first: its
-- functions use fn_bounty_payment_sent.

BEGIN;

DROP TRIGGER IF EXISTS trg_bounty_disputes_notify_helper_outcome ON public.bounty_disputes;
DROP FUNCTION IF EXISTS public.fn_notify_helper_of_dispute_outcome();
DROP TRIGGER IF EXISTS trg_bounty_cancellations_notify_answer ON public.bounty_cancellations;
DROP FUNCTION IF EXISTS public.fn_notify_cancellation_answer();

CREATE OR REPLACE FUNCTION public.handle_bounty_status_notification()
RETURNS TRIGGER AS $$
BEGIN
  -- Scenario B: General Status Update (Notify Hunter via accepted_by)
  --   'completed'   -> excluded: the hunter gets the dedicated "Work Approved!"
  --                    from trg_completion_review_notification instead.
  --   'in_progress' -> excluded: the hunter gets the dedicated "Bounty
  --                    Accepted!" from handle_bounty_request_notification for
  --                    this same acceptance.
  IF (
    OLD.status != NEW.status
    AND NEW.status NOT IN ('completed', 'in_progress')
    AND NEW.accepted_by IS NOT NULL
  ) THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.accepted_by),
      'Bounty Update',
      'Bounty "' || NEW.title || '" status is now: ' || NEW.status,
      jsonb_build_object('bounty_id', NEW.id, 'type', 'update'),
      NEW.id::text
    );
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP FUNCTION IF EXISTS public.fn_bounty_payment_sent(uuid);

COMMIT;
