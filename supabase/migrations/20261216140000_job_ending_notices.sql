-- What the hired helper is told when a job ends early (#1188, #1189).
--
-- Until now every status change except "completed" and "in progress" sent the
-- helper the raw enum value: `Bounty "X" status is now: cancellation_requested`.
-- The helper who had just asked to cancel got that about their own tap, and a
-- helper who had been paid got "status is now: deleted" when the poster tidied
-- up. Meanwhile the two answers they were waiting for, "no, please finish" and
-- the outcome of a dispute the poster opened, were never sent at all.
--
-- 1. fn_bounty_payment_sent            has this bounty's money gone to the helper
-- 2. handle_bounty_status_notification plain words, and only when a job they were
--                                      hired for ends early and nothing else
--                                      tells them
-- 3. fn_notify_cancellation_answer     the answer to their request to cancel, with
--                                      what the poster wrote
-- 4. fn_notify_helper_of_dispute_outcome  the decision, when someone else opened
--                                      the dispute
--
-- Notices only. Nothing here changes a job, a request, a dispute or money, and a
-- failure to write one never undoes what it describes.
--
-- Rollback: supabase/rollbacks/production/20261216140000_job_ending_notices.down.sql

-- ---------------------------------------------------------------------------
-- 1. Has the payment gone out?
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_bounty_payment_sent(p_bounty_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
           SELECT 1 FROM public.wallet_transactions w
            WHERE w.bounty_id = p_bounty_id
              AND w.type::text = 'release'
              AND w.status::text = 'completed')
      OR EXISTS (
           SELECT 1 FROM public.bounty_payments bp
            WHERE bp.bounty_id = p_bounty_id
              AND bp.status IN ('release_pending', 'released')
              AND bp.stripe_transfer_id IS NOT NULL)
      OR EXISTS (
           SELECT 1 FROM public.bounty_v3_funding f
            WHERE f.bounty_id = p_bounty_id
              AND f.state IN ('capturing', 'released')
              AND f.stripe_transfer_id IS NOT NULL);
$function$;

COMMENT ON FUNCTION public.fn_bounty_payment_sent(uuid) IS
  'True once this bounty''s money has gone to the helper: credited to their balance, or a Stripe transfer exists. Server use only.';

REVOKE ALL ON FUNCTION public.fn_bounty_payment_sent(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_bounty_payment_sent(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. A job they were hired for ended early
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_bounty_status_notification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_poster uuid;
  v_name   text;
  v_title  text;
  v_verb   text;
  v_who    text;
  v_body   text;
BEGIN
  -- Only a job that was under way and stopped being one. Archiving or deleting
  -- a finished job is housekeeping, "in progress" and "completed" have their
  -- own notices, and nobody is told about what they did themselves.
  IF NEW.accepted_by IS NULL
     OR NEW.status::text NOT IN ('cancelled', 'archived', 'deleted')
     OR OLD.status::text NOT IN ('in_progress', 'cancellation_requested')
     OR auth.uid() IS NOT DISTINCT FROM NEW.accepted_by
  THEN
    RETURN NEW;
  END IF;

  BEGIN
    -- They asked to leave and the answer was yes: fn_notify_cancellation_answer.
    IF OLD.status::text = 'cancellation_requested' AND EXISTS (
         SELECT 1 FROM public.bounty_cancellations c
          WHERE c.bounty_id = NEW.id
            AND c.requester_id = NEW.accepted_by
            AND c.status = 'accepted'
            AND NOT EXISTS (SELECT 1 FROM public.bounty_cancellations n
                             WHERE n.bounty_id = c.bounty_id AND n.created_at > c.created_at))
    THEN
      RETURN NEW;
    END IF;

    -- A dispute was decided in this same transaction: the dispute notices.
    IF EXISTS (
         SELECT 1 FROM public.bounty_disputes d
          WHERE d.bounty_id = NEW.id
            AND d.status IN ('resolved', 'resolved_hunter_wins', 'resolved_poster_wins')
            AND d.updated_at >= now())
    THEN
      RETURN NEW;
    END IF;

    -- They were paid, so for them it is finished, whatever the row says.
    IF public.fn_bounty_payment_sent(NEW.id) THEN
      RETURN NEW;
    END IF;

    v_poster := COALESCE(NEW.poster_id, NEW.user_id);
    v_name   := public.fn_job_poster_first_name(NEW.id);
    v_title  := left(COALESCE(NULLIF(btrim(NEW.title), ''), 'your job'), 80);
    v_verb   := CASE WHEN NEW.status::text = 'cancelled' THEN 'cancelled' ELSE 'closed' END;
    v_who    := CASE
                  WHEN auth.uid() = v_poster THEN COALESCE(v_name, 'The poster')
                  WHEN auth.uid() IS NOT NULL AND public.is_admin() THEN 'Bounty support'
                END;

    v_body := CASE
                WHEN v_who IS NULL THEN '"' || v_title || '" was ' || v_verb || '.'
                ELSE v_who || ' ' || v_verb || ' "' || v_title || '".'
              END
      || ' Please stop work on it.'
      || CASE
           WHEN COALESCE(NEW.is_for_honor, false) THEN ''
           WHEN EXISTS (SELECT 1 FROM public.wallet_transactions w
                         WHERE w.bounty_id = NEW.id AND w.type::text = 'refund' AND w.status::text = 'completed')
             OR EXISTS (SELECT 1 FROM public.bounty_payments bp
                         WHERE bp.bounty_id = NEW.id AND bp.status IN ('refund_pending', 'refunded'))
             THEN ' The payment went back to ' || COALESCE(v_name, 'the poster') || '.'
           ELSE ''
         END
      || ' If you''ve already done some of it, contact Bounty support.';

    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.accepted_by),
      CASE WHEN v_verb = 'cancelled' THEN 'Job cancelled' ELSE 'Job closed' END,
      v_body,
      jsonb_build_object('type', 'update', 'subtype', 'job_ended', 'bounty_id', NEW.id, 'bountyId', NEW.id),
      NEW.id::text);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'handle_bounty_status_notification: notice skipped for bounty %: %', NEW.id, SQLERRM;
  END;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_bounty_status_notification() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. The answer to their request to cancel
-- ---------------------------------------------------------------------------
-- Deferred to the end of the transaction, because accepting can mean two things
-- and only the finished job says which. When the poster puts the job back on the
-- market, reopen_bounty_after_hunter_cancellation tells the helper itself.
CREATE OR REPLACE FUNCTION public.fn_notify_cancellation_answer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  b           public.bounties%ROWTYPE;
  v_poster    uuid;
  v_name      text;
  v_title     text;
  v_who       text;
  v_note      text := '';
  v_money     text := '';
  v_by_poster boolean;
BEGIN
  IF NEW.requester_id IS NULL OR NEW.requester_type::text IS DISTINCT FROM 'hunter' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO b FROM public.bounties WHERE id = NEW.bounty_id;
  IF NOT FOUND OR (NEW.status = 'accepted' AND b.status::text = 'open') THEN
    RETURN NULL;
  END IF;

  v_poster    := COALESCE(b.poster_id, b.user_id);
  v_by_poster := NEW.responder_id IS NOT DISTINCT FROM v_poster;
  v_name      := public.fn_job_poster_first_name(b.id);
  v_title     := left(COALESCE(NULLIF(btrim(b.title), ''), 'your job'), 80);
  v_who       := CASE WHEN v_by_poster THEN COALESCE(v_name, 'The poster') ELSE 'Bounty support' END;

  -- Only what the poster wrote. Support's note is for the record, not for them.
  IF v_by_poster AND NULLIF(btrim(COALESCE(NEW.response_message, '')), '') IS NOT NULL THEN
    v_note := ' ' || v_who || ' said: "' || left(btrim(NEW.response_message), 200) || '"';
  END IF;

  IF NEW.status = 'accepted' THEN
    IF COALESCE(NEW.refund_amount, 0) > 0 THEN
      v_money := ' The payment went back to ' || COALESCE(v_name, 'the poster') || '.';
    END IF;
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.requester_id),
      v_who || ' accepted your cancellation',
      'You''re off "' || v_title || '".' || v_money || v_note,
      jsonb_build_object('type', 'cancellation_accepted', 'bounty_id', b.id, 'bountyId', b.id,
                         'cancellation_id', NEW.id, 'cancellationId', NEW.id),
      b.id::text);

    -- Support answered for the poster, who has heard nothing.
    IF NOT v_by_poster AND v_poster IS NOT NULL THEN
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      VALUES (
        jsonb_build_array(v_poster),
        'Bounty support cancelled your job',
        public.get_display_name(NEW.requester_id) || ' asked to leave "' || v_title || '", and support agreed.'
          || CASE
               WHEN COALESCE(NEW.refund_amount, 0) > 0 AND COALESCE(b.payment_architecture_version, 1) = 1
                 THEN ' Your $' || to_char(NEW.refund_amount, 'FM999999990.00') || ' is back in your Bounty balance.'
               ELSE ''
             END,
        jsonb_build_object('type', 'cancellation_accepted', 'bounty_id', b.id, 'bountyId', b.id,
                           'cancellation_id', NEW.id, 'cancellationId', NEW.id),
        b.id::text);
    END IF;
  ELSE
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(NEW.requester_id),
      v_who || ' wants you to finish the job',
      '"' || v_title || '" is still yours'
        || CASE WHEN COALESCE(b.is_for_honor, false) THEN '.' ELSE ', and your payment is still held.' END
        || ' If you can''t finish it, contact Bounty support.' || v_note,
      jsonb_build_object('type', 'cancellation_rejected', 'bounty_id', b.id, 'bountyId', b.id,
                         'cancellation_id', NEW.id, 'cancellationId', NEW.id),
      b.id::text);
  END IF;

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_cancellation_answer: notice skipped for cancellation %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_notify_cancellation_answer() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_bounty_cancellations_notify_answer ON public.bounty_cancellations;
CREATE CONSTRAINT TRIGGER trg_bounty_cancellations_notify_answer
  AFTER UPDATE ON public.bounty_cancellations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.status = 'pending' AND NEW.status IN ('accepted', 'rejected'))
  EXECUTE FUNCTION public.fn_notify_cancellation_answer();

-- ---------------------------------------------------------------------------
-- 4. The outcome of a dispute someone else opened
-- ---------------------------------------------------------------------------
-- The admin screen tells the person who opened the dispute, the poster, and
-- whoever asked to cancel. A helper whose poster opened it is none of those, so
-- the one who could lose the money heard nothing.
CREATE OR REPLACE FUNCTION public.fn_notify_helper_of_dispute_outcome()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  b        public.bounties%ROWTYPE;
  v_won    boolean;
  v_title  text;
BEGIN
  -- The same reading of the outcome as trg_fn_cascade_dispute_resolution.
  IF NEW.status = 'resolved_hunter_wins' OR (NEW.status = 'resolved' AND NEW.resolution = 'hunter') THEN
    v_won := true;
  ELSIF NEW.status = 'resolved_poster_wins' OR (NEW.status = 'resolved' AND NEW.resolution = 'poster') THEN
    v_won := false;
  ELSE
    RETURN NULL;
  END IF;

  SELECT * INTO b FROM public.bounties WHERE id = NEW.bounty_id;
  IF NOT FOUND OR b.accepted_by IS NULL
     OR b.accepted_by IS NOT DISTINCT FROM NEW.initiator_id
     OR EXISTS (SELECT 1 FROM public.bounty_cancellations c
                 WHERE c.id = NEW.cancellation_id AND c.requester_id = b.accepted_by)
  THEN
    RETURN NULL;
  END IF;

  v_title := left(COALESCE(NULLIF(btrim(b.title), ''), 'your job'), 80);
  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(b.accepted_by),
    CASE WHEN v_won THEN 'Dispute decided in your favor' ELSE 'Dispute decided' END,
    CASE
      WHEN v_won THEN 'Bounty support decided the dispute on "' || v_title || '" in your favor.'
        || CASE WHEN COALESCE(b.is_for_honor, false) THEN '' ELSE ' We''ll tell you when the payment is sent.' END
      ELSE 'Bounty support decided the dispute on "' || v_title || '" in '
        || COALESCE(public.fn_job_poster_first_name(b.id) || '''s', 'the poster''s')
        || ' favor, so the job is closed. Contact support if you have questions.'
    END,
    jsonb_build_object('type', 'dispute_resolved', 'bounty_id', b.id, 'bountyId', b.id,
                       'disputeId', NEW.id, 'winner', CASE WHEN v_won THEN 'hunter' ELSE 'poster' END),
    b.id::text);

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_notify_helper_of_dispute_outcome: notice skipped for dispute %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_notify_helper_of_dispute_outcome() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_bounty_disputes_notify_helper_outcome ON public.bounty_disputes;
CREATE TRIGGER trg_bounty_disputes_notify_helper_outcome
  AFTER UPDATE OF status ON public.bounty_disputes
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.fn_notify_helper_of_dispute_outcome();
