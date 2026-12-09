-- Reopen a bounty for other hunters after its hunter asks to cancel (#1112).
--
-- WHY
-- ---
-- Only the accepted hunter can file a cancellation request, and the poster's
-- one way to say yes was acceptCancellation: refund 100% of the escrow and set
-- the bounty to 'cancelled'. fn_bounties_guard_lifecycle (20261001120100) then
-- refuses any direct client write that takes a once-hired bounty back to
-- 'open', on purpose: a poster must never be able to put a committed bounty
-- back on the market behind its hunter's back. So the job was over, and the
-- poster had to post it again from scratch.
--
-- This adds the missing server path instead of loosening that guard. The
-- hunter asked to leave, so releasing them is their own request, not the
-- poster overriding them.
--
-- reopen_bounty_after_hunter_cancellation(cancellation, message)
--   Poster only, pending hunter-filed request only, bounty in
--   'cancellation_requested'. Under the bounty row lock, in one transaction:
--     * the request is answered 'accepted' with refund_amount 0;
--     * the hunter's accepted application leaves 'accepted' (one accepted
--       application per bounty) as rejected / 'system_hunter_cancelled';
--     * the bounty goes back to 'open' with accepted_by and
--       accepted_request_id cleared;
--     * the escrow stays exactly where it is;
--     * a bounty.reopened row is written to bounty_events and the hunter is
--       told they were released. It sits beside the generic
--       bounty.status_changed row the bounties trigger writes, and carries
--       what that one can't: the cancellation and the departed hunter.
--
-- MONEY
-- -----
-- Only a v1 wallet-funded bounty whose escrow is still held
-- (fn_bounty_unsettled_escrow_reason = 'wallet_escrow_held') can reopen.
-- That escrow is not tied to a hunter, and the next hire reuses it:
-- fn_reserve_escrow_for_acceptance returns early for at_post, and for at_accept
-- apply_escrow is idempotent on (bounty_id, escrow, completed), so nobody is
-- charged twice. Stripe-native bounties (v2/v3) hold money per payment intent
-- and some states are tied to the hired hunter, so they are refused and keep
-- the accept-and-refund path. Also refused: an open dispute, an owner refund
-- already claimed (fn_claim_owner_refund), and any work already submitted (the
-- app reads the latest submission per bounty, so the next hunter would inherit
-- this one's).
--
-- Once reopened the bounty is an ordinary never-hired open bounty to every
-- existing rule: the lifecycle guard and fn_owner_refund_block_reason both see
-- accepted_by IS NULL, so the poster can edit, hire, or cancel and be refunded
-- as with any open bounty.
--
-- DEFAULTS (decide before production)
-- -----------------------------------
--   * Earlier applicants do not come back. Their offers were closed as
--     'system_bounty_closed' when this hunter was hired and stay closed.
--     UNIQUE (bounty_id, hunter_id) also means they cannot apply again.
--   * The departing hunter cannot apply again, for the same reason.
--
-- 'system_hunter_cancelled' uses the system_ prefix because every reader of
-- rejection_source (trg_bounty_events_from_requests, bounty_request_outcomes,
-- the app's application copy) treats system_* as "no poster decision", which
-- is true here: the hunter left.
--
-- Rollback: supabase/rollbacks/production/20261209120000_reopen_bounty_after_hunter_cancellation.down.sql
-- Not applied anywhere yet. Staging first, then production with a go.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. rejection_source: the hunter left after being hired
-- ---------------------------------------------------------------------------
ALTER TABLE public.bounty_requests
  DROP CONSTRAINT IF EXISTS bounty_requests_rejection_source_check;
ALTER TABLE public.bounty_requests
  ADD CONSTRAINT bounty_requests_rejection_source_check
  CHECK (rejection_source IS NULL OR rejection_source IN (
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent',
    'system_hunter_cancelled'
  ));

-- ---------------------------------------------------------------------------
-- 2. bounty_request_outcomes: name that outcome
-- ---------------------------------------------------------------------------
-- Body is 20260925220000's with one added WHEN. Without it the row would fall
-- through to 'legacy_unknown', since accepted_request_id is cleared on reopen.
CREATE OR REPLACE VIEW public.bounty_request_outcomes
WITH (security_invoker = true)
AS
SELECT
  br.id          AS request_id,
  br.bounty_id,
  br.poster_id,
  br.hunter_id,
  br.created_at,
  CASE
    WHEN br.status::text = 'accepted'                                THEN 'accepted'
    WHEN br.status::text = 'pending'                                 THEN 'pending'
    WHEN br.rejection_source = 'poster'                              THEN 'poster_declined'
    WHEN br.rejection_source = 'system_expiry'                       THEN 'expired_no_response'
    WHEN br.rejection_source = 'system_poster_absent'                THEN 'closed_poster_absent'
    WHEN br.rejection_source = 'system_bounty_closed'                THEN 'closed_bounty_gone'
    WHEN br.rejection_source = 'system_hunter_cancelled'             THEN 'hunter_cancelled'
    -- Pre-watermark rejections carry no source. The only decision path that
    -- existed then was accepting a sibling, so a filled bounty is attributable.
    WHEN b.accepted_request_id IS NOT NULL AND b.accepted_request_id <> br.id THEN 'not_selected'
    ELSE 'legacy_unknown'
  END AS outcome,
  CASE
    WHEN br.status::text = 'accepted' OR br.rejection_source = 'poster' THEN 'poster'
    WHEN br.rejection_source LIKE 'system\_%'                           THEN 'system'
    WHEN br.status::text = 'rejected'
         AND b.accepted_request_id IS NOT NULL AND b.accepted_request_id <> br.id THEN 'poster'
    ELSE NULL
  END AS outcome_by,
  CASE
    WHEN br.status::text = 'accepted' THEN br.accepted_at AT TIME ZONE 'UTC'
    WHEN br.status::text = 'rejected' THEN br.rejected_at AT TIME ZONE 'UTC'
  END AS outcome_at,
  (COALESCE(pp.is_internal, false) OR COALESCE(hp.is_internal, false) OR COALESCE(b.is_test, false)) AS involves_internal,
  (NOT COALESCE(pp.is_internal, false)
   AND NOT COALESCE(hp.is_internal, false)
   AND NOT COALESCE(b.is_test, false)
   AND COALESCE(pp.account_status, 'active') = 'active'
   AND NOT EXISTS (SELECT 1 FROM public.bounty_moderation bm
                   WHERE bm.bounty_id = br.bounty_id AND bm.state = 'removed')) AS is_legitimate_external
FROM public.bounty_requests br
JOIN public.bounties b ON b.id = br.bounty_id
LEFT JOIN public.profiles pp ON pp.id = br.poster_id
LEFT JOIN public.profiles hp ON hp.id = br.hunter_id;

-- ---------------------------------------------------------------------------
-- 3. The reopen
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reopen_bounty_after_hunter_cancellation(
  p_cancellation_id  UUID,
  p_response_message TEXT DEFAULT NULL
)
RETURNS SETOF public.bounty_cancellations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_caller    UUID := auth.uid();
  v_bounty_id UUID;
  v_bounty    public.bounties%rowtype;
  v_cancel    public.bounty_cancellations%rowtype;
  v_hold      TEXT;
  v_poster    TEXT;
  v_title     TEXT;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT bounty_id INTO v_bounty_id
    FROM public.bounty_cancellations WHERE id = p_cancellation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancellation % not found', p_cancellation_id USING ERRCODE = 'P0002';
  END IF;

  -- The same row lock the accept RPCs and fn_claim_owner_refund take, so a
  -- concurrent hire, refund claim or second answer waits and then re-checks.
  SELECT * INTO v_bounty FROM public.bounties WHERE id = v_bounty_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bounty % not found', v_bounty_id USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_cancel FROM public.bounty_cancellations WHERE id = p_cancellation_id FOR UPDATE;

  IF v_caller IS DISTINCT FROM COALESCE(v_bounty.poster_id, v_bounty.user_id) THEN
    RAISE EXCEPTION 'only the poster may reopen this bounty' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_account_active(v_caller);

  IF v_cancel.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'cancellation_not_pending' USING ERRCODE = 'P0001';
  END IF;

  IF v_bounty.status::text <> 'cancellation_requested'
     OR v_cancel.requester_type IS DISTINCT FROM 'hunter'
     OR v_cancel.requester_id IS DISTINCT FROM v_bounty.accepted_by
  THEN
    RAISE EXCEPTION 'reopen_requires_hunter_cancellation' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.bounty_disputes d
     WHERE d.bounty_id = v_bounty.id
       AND d.status IN ('open', 'under_review')
  ) THEN
    RAISE EXCEPTION 'reopen_blocked_by_open_dispute' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (SELECT 1 FROM public.bounty_owner_refund_claims c WHERE c.bounty_id = v_bounty.id) THEN
    RAISE EXCEPTION 'reopen_blocked_refund_in_progress' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (SELECT 1 FROM public.completion_submissions cs WHERE cs.bounty_id = v_bounty.id) THEN
    RAISE EXCEPTION 'reopen_blocked_work_submitted' USING ERRCODE = 'P0001';
  END IF;

  IF COALESCE(v_bounty.payment_architecture_version, 1) <> 1 THEN
    RAISE EXCEPTION 'reopen_not_supported_for_card_payment' USING ERRCODE = 'P0001';
  END IF;

  v_hold := public.fn_bounty_unsettled_escrow_reason(v_bounty.id);
  IF v_hold IS DISTINCT FROM 'wallet_escrow_held' THEN
    RAISE EXCEPTION 'reopen_requires_held_escrow'
      USING ERRCODE = 'P0001', DETAIL = COALESCE(v_hold, 'no_escrow_held');
  END IF;

  UPDATE public.bounty_cancellations
     SET status           = 'accepted',
         responder_id     = v_caller,
         response_message = NULLIF(btrim(p_response_message), ''),
         refund_amount    = 0,
         resolved_at      = now()
   WHERE id = p_cancellation_id;

  UPDATE public.bounty_requests
     SET status           = 'rejected',
         rejection_source = 'system_hunter_cancelled',
         rejected_at      = now()
   WHERE bounty_id = v_bounty.id
     AND status::text = 'accepted';

  UPDATE public.bounties
     SET status              = 'open',
         accepted_by         = NULL,
         accepted_request_id = NULL,
         updated_at          = now()
   WHERE id = v_bounty.id;

  -- Observability and a courtesy notice: neither may undo the reopen.
  BEGIN
    PERFORM public.record_bounty_event(
      'bounty.reopened:' || p_cancellation_id,
      'bounty.reopened',
      'app',
      v_bounty.id,
      v_caller,
      now(),
      NULL,
      NULL,
      jsonb_build_object(
        'reason', 'hunter_cancellation',
        'cancellation_id', p_cancellation_id,
        'previous_hunter_id', v_bounty.accepted_by,
        'previous_request_id', v_bounty.accepted_request_id,
        'escrow', 'kept'
      )
    );

    v_poster := COALESCE(public.fn_job_poster_first_name(v_bounty.id), 'The poster');
    v_title  := NULLIF(btrim(v_bounty.title), '');
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (
      jsonb_build_array(v_bounty.accepted_by),
      COALESCE(v_title, 'Cancellation accepted'),
      v_poster || ' accepted your cancellation'
        || CASE WHEN v_title IS NULL THEN '' ELSE ' for ''' || v_title || '''' END
        || '. You''re off the job, and it''s open to other hunters again.',
      jsonb_build_object(
        'type', 'cancellation_accepted',
        'bounty_id', v_bounty.id,
        'bountyId', v_bounty.id,
        'reopened', true
      ),
      v_bounty.id::text
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'reopen_bounty_after_hunter_cancellation: event/notice skipped for bounty %: %',
      v_bounty.id, SQLERRM;
  END;

  RETURN QUERY SELECT * FROM public.bounty_cancellations WHERE id = p_cancellation_id;
END;
$$;

COMMENT ON FUNCTION public.reopen_bounty_after_hunter_cancellation(UUID, TEXT) IS
  'Poster answers a hunter''s pending cancellation by releasing the hunter and putting the bounty back to open with its v1 wallet escrow kept (#1112). Refuses Stripe-native funding, open disputes, claimed refunds and submitted work.';

REVOKE ALL ON FUNCTION public.reopen_bounty_after_hunter_cancellation(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_bounty_after_hunter_cancellation(UUID, TEXT)
  TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
