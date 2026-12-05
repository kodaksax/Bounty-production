-- =====================================================================
-- "The story so far" for the two people on a job (Whole-Job Test).
--
-- WHY
--   The poster's job page rebuilds the story from the job's own timestamps
--   (posted, chosen, first message) because public.bounty_events is
--   admin-only (bounty_events_select_admin). The helper's page has no story
--   at all. The ledger already records the rest: offers, the hire, money
--   held, work sent and sent back, approval, the release and reports.
--
-- WHAT THIS ADDS
--   public.get_job_story(p_bounty_id uuid): one read, SECURITY DEFINER, that
--   returns a fixed vocabulary of story rows for ONE job and only to:
--     * the poster (COALESCE(poster_id, user_id) = auth.uid());
--     * the chosen helper (bounties.accepted_by = auth.uid());
--     * a helper who made an offer but was not chosen, who gets their own
--       offer and what happened to it, and nothing else.
--   Anyone else (and anon) gets zero rows. Admins use admin_bounty_timeline.
--
--   A row carries: seq, kind, occurred_at, actor ('you' | 'poster' |
--   'helper' | NULL), amount (only where listed below), revision, and
--   is_estimate (the ledger reconstructed the time; source = 'inferred').
--   It NEVER carries an event id, a request / submission / dispute id, a
--   Stripe id, metadata, a report or dispute reason, or another helper's
--   identity. Another helper's offer on the poster's side has actor NULL.
--
--   kind            from bounty_events                         who sees it
--   posted          bounty.posted (or bounties.created_at)     poster, chosen
--   offer           application.submitted                      poster: every offer
--                                                              helpers: their own
--   offer_closed    application.closed / .rejected, own offer  not-chosen helper
--   chosen          application.accepted for accepted_by       poster, chosen
--   card_held       payment.record_authorized                  poster, chosen
--   paid_in         payment.escrow_funded (ledger completed)   poster, chosen
--                   or payment.record_captured
--   submitted       completion.submitted (per revision)        poster, chosen
--   sent_back       completion.revision_requested              poster, chosen
--   approved        completion.approved                        poster, chosen
--   paid            payment.released (ledger completed)        poster, chosen
--                   or payment.record_released
--   reported        dispute.opened                             poster, chosen
--   reported_job    moderation.report_filed by the caller      the filer only
--   cancelled       bounty.cancelled                           poster, chosen
--   refunded        payment.refunded (ledger completed)        poster, chosen
--                   or payment.record_refunded
--
--   amount: card_held / paid_in (the amount the ledger recorded as held);
--   paid, to the helper only and only from the wallet release (the amount
--   the ledger recorded for them; the v2 bounty_payments row is the gross,
--   so it is NULL there); refunded, to the poster only. Everything else NULL.
--   Money rows reconstructed by a backfill (source = 'inferred') are left
--   out: money is described only as the server recorded it.
--
--   "Messages started" is NOT here: the ledger has no message events, and
--   the page already reads the job's thread through messages RLS with the
--   person-message rule (lib/utils/hired-phase.ts). Copying that rule into
--   SQL would fork it.
--
-- NOT CHANGED
--   bounty_events and its policy, grants and producers; every other table.
--   This is read-only: it writes nothing and moves no money.
--
-- ROLLBACK: supabase/rollbacks/staging/20261129120000_participant_job_story.down.sql
-- TESTS:    node scripts/verify-participant-job-story-pglite.mjs
-- =====================================================================

CREATE OR REPLACE FUNCTION public.get_job_story(p_bounty_id uuid)
RETURNS TABLE (
  seq         integer,
  kind        text,
  occurred_at timestamptz,
  actor       text,
  amount      numeric,
  revision    integer,
  is_estimate boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_uid     uuid := auth.uid();
  v_poster  uuid;
  v_helper  uuid;
  v_created timestamptz;
  v_side    text;
BEGIN
  IF v_uid IS NULL OR p_bounty_id IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(b.poster_id, b.user_id), b.accepted_by, b.created_at
    INTO v_poster, v_helper, v_created
  FROM public.bounties b
  WHERE b.id = p_bounty_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_side := CASE
    WHEN v_uid = v_poster THEN 'poster'
    WHEN v_helper IS NOT NULL AND v_uid = v_helper THEN 'helper'
    ELSE 'other'
  END;

  RETURN QUERY
  WITH ev AS (
    SELECT
      e.event_type,
      e.source,
      e.actor_id,
      e.occurred_at,
      e.created_at,
      e.amount,
      CASE WHEN (e.metadata ->> 'hunter_id') ~* '^[0-9a-f-]{36}$'
           THEN (e.metadata ->> 'hunter_id')::uuid END AS m_hunter,
      e.metadata ->> 'ledger_status' AS ledger_status,
      CASE
        WHEN e.event_type = 'completion.submitted'
             AND (e.metadata ->> 'revision') ~ '^[0-9]+$'
          THEN (e.metadata ->> 'revision')::integer
        -- Status events key as 'completion.<status>:<submission>:<revision>'.
        WHEN e.event_type LIKE 'completion.%'
             AND split_part(e.event_key, ':', 3) ~ '^[0-9]+$'
          THEN split_part(e.event_key, ':', 3)::integer
      END AS rev
    FROM public.bounty_events e
    WHERE e.bounty_id = p_bounty_id
  ),
  mapped AS (
    SELECT
      CASE
        WHEN ev.event_type = 'bounty.posted' THEN 'posted'
        WHEN ev.event_type = 'application.submitted' THEN 'offer'
        WHEN ev.event_type IN ('application.closed', 'application.rejected') THEN 'offer_closed'
        WHEN ev.event_type = 'application.accepted' THEN 'chosen'
        WHEN ev.event_type = 'payment.record_authorized' THEN 'card_held'
        WHEN ev.event_type = 'payment.escrow_funded' AND ev.ledger_status = 'completed' THEN 'paid_in'
        WHEN ev.event_type = 'payment.record_captured' THEN 'paid_in'
        WHEN ev.event_type = 'completion.submitted' THEN 'submitted'
        WHEN ev.event_type = 'completion.revision_requested' THEN 'sent_back'
        WHEN ev.event_type = 'completion.approved' THEN 'approved'
        WHEN ev.event_type = 'payment.released' AND ev.ledger_status = 'completed' THEN 'paid'
        WHEN ev.event_type = 'payment.record_released' THEN 'paid'
        WHEN ev.event_type = 'dispute.opened' THEN 'reported'
        WHEN ev.event_type = 'moderation.report_filed' THEN 'reported_job'
        WHEN ev.event_type = 'bounty.cancelled' THEN 'cancelled'
        WHEN ev.event_type = 'payment.refunded' AND ev.ledger_status = 'completed' THEN 'refunded'
        WHEN ev.event_type = 'payment.record_refunded' THEN 'refunded'
      END AS kind,
      ev.*
    FROM ev
  ),
  visible AS (
    SELECT m.*
    FROM mapped m
    WHERE m.kind IS NOT NULL
      AND NOT (m.source = 'inferred'
               AND m.kind IN ('card_held', 'paid_in', 'paid', 'refunded'))
      AND CASE v_side
        WHEN 'other' THEN
          (m.kind = 'offer' AND m.actor_id = v_uid)
          OR (m.kind = 'offer_closed' AND m.m_hunter = v_uid)
        WHEN 'helper' THEN
          CASE m.kind
            WHEN 'offer'        THEN m.actor_id = v_uid
            WHEN 'offer_closed' THEN false
            WHEN 'chosen'       THEN m.m_hunter = v_helper
            WHEN 'reported_job' THEN m.actor_id = v_uid
            ELSE true
          END
        ELSE -- poster
          CASE m.kind
            WHEN 'offer_closed' THEN false
            -- The current hire; if the job no longer names one, the poster's
            -- own choice still happened.
            WHEN 'chosen'       THEN v_helper IS NULL OR m.m_hunter = v_helper
            WHEN 'reported_job' THEN m.actor_id = v_uid
            ELSE true
          END
      END
  ),
  -- One row per thing that happened. Offers, reports and the submit / send
  -- back loop are per occurrence; the rest happen once per job. Prefer what
  -- the app recorded over a backfill's reconstruction, then the earliest.
  deduped AS (
    SELECT DISTINCT ON (
      v.kind,
      CASE WHEN v.kind IN ('submitted', 'sent_back') THEN v.rev END,
      CASE WHEN v.kind IN ('offer', 'offer_closed', 'reported', 'reported_job')
           THEN v.occurred_at::text || ':' || COALESCE(v.m_hunter::text, v.actor_id::text, '') END
    )
      v.kind,
      v.occurred_at,
      v.event_type,
      v.source,
      v.actor_id,
      v.amount,
      v.rev
    FROM visible v
    ORDER BY
      v.kind,
      CASE WHEN v.kind IN ('submitted', 'sent_back') THEN v.rev END,
      CASE WHEN v.kind IN ('offer', 'offer_closed', 'reported', 'reported_job')
           THEN v.occurred_at::text || ':' || COALESCE(v.m_hunter::text, v.actor_id::text, '') END,
      (v.source = 'inferred'),
      v.occurred_at,
      v.created_at
  ),
  -- A job always has a posted line for its two people: older jobs predate
  -- the ledger's backfill, and created_at is the server's own timestamp.
  with_posted AS (
    SELECT d.* FROM deduped d
    UNION ALL
    SELECT 'posted', v_created, 'bounty.posted', 'app', v_poster, NULL::numeric, NULL::integer
    WHERE v_side IN ('poster', 'helper')
      AND v_created IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM deduped d WHERE d.kind = 'posted')
  ),
  -- Approving writes the release a moment BEFORE the approval (staging, job
  -- of 2026-11-25: release 09:10:38, approved 09:10:39), and a cancel can
  -- log its refund first. The story never says "paid" before "approved":
  -- those rows sort after the step that caused them. occurred_at is kept.
  ordered AS (
    SELECT
      wp.*,
      CASE wp.kind
        WHEN 'paid' THEN GREATEST(wp.occurred_at,
          max(CASE WHEN wp.kind = 'approved' THEN wp.occurred_at END) OVER ())
        WHEN 'refunded' THEN GREATEST(wp.occurred_at,
          max(CASE WHEN wp.kind = 'cancelled' THEN wp.occurred_at END) OVER ())
        ELSE wp.occurred_at
      END AS sort_at
    FROM with_posted wp
  )
  SELECT
    (row_number() OVER (
      ORDER BY w.sort_at,
        -- Same-instant rows (a hire writes several in one transaction) keep
        -- the order they happen in.
        array_position(ARRAY['posted', 'offer', 'offer_closed', 'chosen', 'card_held', 'paid_in',
                             'submitted', 'sent_back', 'approved', 'paid', 'reported',
                             'reported_job', 'cancelled', 'refunded'], w.kind),
        w.rev
    ))::integer AS seq,
    w.kind,
    w.occurred_at,
    CASE
      WHEN w.actor_id IS NULL THEN NULL
      WHEN w.actor_id = v_uid THEN 'you'
      WHEN w.actor_id = v_poster THEN 'poster'
      WHEN w.actor_id = v_helper THEN 'helper'
      ELSE NULL
    END AS actor,
    CASE
      WHEN w.kind IN ('card_held', 'paid_in') THEN w.amount
      WHEN w.kind = 'paid' AND v_side = 'helper' AND w.event_type = 'payment.released' THEN w.amount
      WHEN w.kind = 'refunded' AND v_side = 'poster' THEN w.amount
      ELSE NULL
    END AS amount,
    CASE WHEN w.kind IN ('submitted', 'sent_back') THEN w.rev END AS revision,
    (w.source = 'inferred') AS is_estimate
  FROM ordered w
  ORDER BY 1;
END;
$$;

COMMENT ON FUNCTION public.get_job_story(uuid) IS
  'The story of one job for its poster and chosen helper (a not-chosen helper sees only their own offer). Fixed kinds, no ids, no metadata. Read-only.';

-- Supabase grants EXECUTE on new public functions to anon directly, so
-- revoking from PUBLIC alone leaves anon able to call it.
REVOKE ALL ON FUNCTION public.get_job_story(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_job_story(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_job_story(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_job_story(uuid) TO service_role;
