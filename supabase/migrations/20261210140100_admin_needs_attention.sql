-- admin_needs_attention(): the admin Today inbox (Admin Operations Audit
-- 2026-12-01: OPS-01, OPS-09 "waiting on", OPS-12 hired-but-silent).
--
-- Read-only. One row per thing an admin should look at, plus one row per
-- source it checked:
--
--   row_kind = 'item'    bucket, urgency, bounty_id / user_id, waiting_on
--                        (poster | helper | admin | system), since, age_hours,
--                        due_at, amount, a one-line reason, a suggested action,
--                        snoozed_until / snooze_note when snoozed.
--   row_kind = 'source'  source, source_ok, source_error. One per source, so
--                        a failed read is shown as "couldn't check <source>"
--                        and the empty state can list every source checked.
--
-- p_class: 'external' (default) | 'internal' | 'unknown' | 'all', the
-- definitions of fn_admin_bounty_classes() (20261208025750). is_test bounties
-- are 'internal', so the default excludes them. B10 queue items are classed by
-- their bounty when they have one, otherwise by the person (is_internal);
-- a report on a message is classed by the message's sender.
--
-- Buckets (urgency in brackets):
--   B1 [now]       cancelled / archived / deleted bounty still holding money
--                  (fn_admin_held_money(): v1 escrow minus release/fee/refund,
--                  v2 captured or authorized and not refunded, v3 held).
--   B2 [now]       pending offers the poster never opened, closing within 24h
--                  (same filter and clock as fn_expire_bounty_requests). One
--                  row per job. Also shows offers past their close time that
--                  the expiry job has not closed yet.
--   B3 [now]       work submitted 72h+ ago, still pending the poster.
--   B4 [today]     helper hired, no work submitted and no message from the
--                  helper for 7+ days (system lines sent in the helper's name,
--                  such as "Applied to this bounty.", do not count). The audit's "job_health" for this is
--                  not a table: job_health_* holds cron heartbeats, so this is
--                  computed from messages and completion_submissions.
--   B5 [today]     cancellation requested. Waiting on the other party for
--                  48h, then on an admin.
--   B6 [today]     zombie listing: open 14+ days, poster not seen for 7+ days.
--   B7 [this_week] open 5+ days with no offers (and not already in B6).
--   B8 [this_week] hired, marked completed or approved, not honor, and
--                  fn_admin_bounty_facts().paid is false: the payment cannot be
--                  verified. After 20261211200000, paid means release proof, so
--                  an unconfirmed or reversed transfer counts. Dead jobs are B1.
--   B9 [watch]     contradictions: completed / in progress with no helper,
--                  helper is the poster, open with a helper set, pending
--                  offers on a job that is no longer open.
--   B10 [watch]    queue counts with a link: moderation, reports, disputes,
--                  ID reviews, support cases, earnings holds (the Review Queue
--                  kind not covered by B3 or disputes). Omitted when 0.
--
-- No row moves money or changes anything. B1 links to the bounty only.
--
-- DOWN:
--   DROP FUNCTION IF EXISTS public.admin_needs_attention(text);

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_needs_attention(p_class text DEFAULT 'external')
RETURNS TABLE (
  row_kind         text,
  source           text,
  source_ok        boolean,
  source_error     text,
  item_key         text,
  bucket           text,
  urgency          text,
  bounty_id        uuid,
  user_id          uuid,
  poster_id        uuid,
  helper_id        uuid,
  title            text,
  cls              text,
  waiting_on       text,
  since            timestamptz,
  age_hours        numeric,
  due_at           timestamptz,
  amount           numeric,
  item_count       integer,
  reason           text,
  suggested_action text,
  queue            text,
  facts            jsonb,
  snoozed_until    timestamptz,
  snooze_note      text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_items        jsonb := '[]'::jsonb;
  v_sources      jsonb := '[]'::jsonb;
  v_snoozes      jsonb := '{}'::jsonb;
  v_expiry_hours integer;
  v_enabled_at   timestamptz;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_class IS NULL OR p_class NOT IN ('external', 'internal', 'unknown', 'all') THEN
    RAISE EXCEPTION 'p_class must be external, internal, unknown or all' USING ERRCODE = '22023';
  END IF;

  -- ── B1 money on a dead job ───────────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B1:' || b.id AS item_key, 'B1' AS bucket, 'now' AS urgency, 'held_money' AS source,
               b.id AS bounty_id, NULL::uuid AS user_id, b.poster_id, b.accepted_by AS helper_id,
               b.title, h.cls, 'admin' AS waiting_on,
               COALESCE((SELECT max(e.occurred_at) FROM public.bounty_events e
                          WHERE e.bounty_id = b.id
                            AND e.event_type IN ('bounty.cancelled', 'bounty.status_changed', 'admin.status_changed')),
                        b.updated_at) AS since,
               NULL::timestamptz AS due_at, h.held AS amount, NULL::integer AS item_count,
               format('%s still held; the job is %s (%s)',
                      to_char(h.held, 'FM$999,999,990.00'), b.status,
                      concat_ws(' + ',
                        CASE WHEN h.v1 > 0 THEN 'wallet ' || to_char(h.v1, 'FM$999,999,990.00') END,
                        CASE WHEN h.v2 + h.v3 > 0 THEN 'Stripe ' || to_char(h.v2 + h.v3, 'FM$999,999,990.00') END)) AS reason,
               'Open the job and settle the money from the money screens. Nothing is refunded from here.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('status', b.status, 'escrow_reason', h.reason,
                                  'wallet', h.v1, 'stripe_v2', h.v2, 'stripe_v3', h.v3) AS facts
          FROM public.fn_admin_held_money() h
          JOIN public.bounties b ON b.id = h.bounty_id
         WHERE b.status::text IN ('cancelled', 'archived', 'deleted')
           AND h.held > 0
           AND (p_class = 'all' OR h.cls = p_class)
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'held_money', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'held_money', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B2 offers about to close unopened ────────────────────────────────────
  BEGIN
    SELECT COALESCE(c.request_expiry_hours, 72), COALESCE(c.request_lifecycle_enabled_at, now())
      INTO v_expiry_hours, v_enabled_at
      FROM public.posting_policy_config c WHERE c.id = true;
    v_expiry_hours := COALESCE(v_expiry_hours, 72);
    v_enabled_at   := COALESCE(v_enabled_at, now());

    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B2:' || g.id AS item_key, 'B2' AS bucket, 'now' AS urgency, 'offers' AS source,
               g.id AS bounty_id, g.poster_id AS user_id, g.poster_id, NULL::uuid AS helper_id,
               g.title, g.cls, 'poster' AS waiting_on,
               g.first_at AS since, g.due AS due_at,
               CASE WHEN g.is_for_honor THEN NULL ELSE g.amount END AS amount, g.n::integer AS item_count,
               CASE
                 WHEN g.due <= now() THEN
                   format('%s unopened offer%s should have closed %sh ago; the expiry job may be behind',
                          g.n, CASE WHEN g.n = 1 THEN '' ELSE 's' END,
                          floor(extract(epoch FROM now() - g.due) / 3600)::int)
                 ELSE
                   format('%s offer%s in %sh; the poster hasn''t opened %s',
                          g.n, CASE WHEN g.n = 1 THEN ' closes' ELSE 's close' END,
                          ceil(extract(epoch FROM g.due - now()) / 3600)::int,
                          CASE WHEN g.n = 1 THEN 'it' ELSE 'them' END)
               END AS reason,
               'Get the poster to answer the offers before they close.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('offers_closing', g.n, 'expiry_hours', v_expiry_hours,
                                  'is_for_honor', g.is_for_honor) AS facts
          FROM (
            SELECT b.id, b.title, b.amount, COALESCE(b.is_for_honor, false) AS is_for_honor,
                   b.poster_id, c.cls, count(*) AS n, min(r.created_at) AS first_at,
                   min(r.created_at) + make_interval(hours => v_expiry_hours) AS due
              FROM public.bounty_requests r
              JOIN public.bounties b ON b.id = r.bounty_id
              JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
             WHERE r.status = 'pending'
               AND r.accepted_at IS NULL
               AND r.rejected_at IS NULL
               AND r.hunter_id IS NOT NULL
               AND r.poster_interacted_at IS NULL
               AND r.created_at >= v_enabled_at
               AND r.created_at + make_interval(hours => v_expiry_hours) <= now() + interval '24 hours'
               AND b.status = 'open'
               AND b.accepted_by IS NULL
               AND b.accepted_request_id IS NULL
               AND (p_class = 'all' OR c.cls = p_class)
             GROUP BY b.id, b.title, b.amount, b.is_for_honor, b.poster_id, c.cls
          ) g
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'offers', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'offers', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B3 work awaiting review 72h+ ─────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B3:' || b.id AS item_key, 'B3' AS bucket, 'now' AS urgency, 'submitted_work' AS source,
               b.id AS bounty_id, b.poster_id AS user_id, b.poster_id, cs.hunter_id AS helper_id,
               b.title, c.cls, 'poster' AS waiting_on,
               cs.submitted_at AS since, cs.submitted_at + interval '72 hours' AS due_at,
               CASE WHEN COALESCE(b.is_for_honor, false) THEN NULL ELSE b.amount END AS amount,
               NULL::integer AS item_count,
               format('Work submitted %s days ago; the poster hasn''t reviewed it%s',
                      floor(extract(epoch FROM now() - cs.submitted_at) / 86400)::int,
                      CASE WHEN cs.review_escalated_at IS NOT NULL THEN ' (escalated)'
                           WHEN cs.review_reminder_48h_sent_at IS NOT NULL THEN ' (48h reminder sent)'
                           WHEN cs.review_reminder_24h_sent_at IS NOT NULL THEN ' (24h reminder sent)'
                           ELSE '' END) AS reason,
               'Get the poster to approve the work or ask for changes.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('submission_id', cs.id,
                                  'review_reminder_24h_sent_at', cs.review_reminder_24h_sent_at,
                                  'review_reminder_48h_sent_at', cs.review_reminder_48h_sent_at,
                                  'review_escalated_at', cs.review_escalated_at,
                                  'trust_review_item_id', (SELECT q.id FROM public.trust_review_queue q
                                                            WHERE q.submission_id = cs.id AND q.status <> 'resolved'
                                                            ORDER BY q.opened_at DESC LIMIT 1)) AS facts
          FROM public.bounties b
          JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
          JOIN LATERAL (
            SELECT s.* FROM public.completion_submissions s
             WHERE s.bounty_id = b.id AND s.status = 'pending'
             ORDER BY s.submitted_at DESC LIMIT 1
          ) cs ON true
         WHERE b.status = 'in_progress'
           AND cs.submitted_at <= now() - interval '72 hours'
           AND (p_class = 'all' OR c.cls = p_class)
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'submitted_work', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'submitted_work', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B4 silent helper ─────────────────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B4:' || a.id AS item_key, 'B4' AS bucket, 'today' AS urgency, 'hired_jobs' AS source,
               a.id AS bounty_id, a.accepted_by AS user_id, a.poster_id, a.accepted_by AS helper_id,
               a.title, a.cls, 'helper' AS waiting_on,
               a.last_activity AS since, a.last_activity + interval '7 days' AS due_at,
               CASE WHEN a.is_for_honor THEN NULL ELSE a.amount END AS amount, NULL::integer AS item_count,
               format('Hired %s days ago; %s',
                      floor(extract(epoch FROM now() - a.hired_at) / 86400)::int,
                      CASE
                        WHEN a.last_msg IS NULL AND a.last_sub IS NULL THEN 'the helper has never messaged or sent work'
                        ELSE format('nothing from the helper for %s days',
                                    floor(extract(epoch FROM now() - a.last_activity) / 86400)::int)
                      END) AS reason,
               'Check in with the helper; if the job is dead, the poster can ask to cancel.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('hired_at', a.hired_at, 'hire_time_known', a.hire_known,
                                  'helper_last_message_at', a.last_msg,
                                  'last_submission_at', a.last_sub) AS facts
          FROM (
            SELECT h.*,
                   GREATEST(h.hired_at, h.last_msg, h.last_sub) AS last_activity
              FROM (
                SELECT b.id, b.title, b.amount, COALESCE(b.is_for_honor, false) AS is_for_honor,
                       b.poster_id, b.accepted_by, c.cls,
                       COALESCE(
                         (SELECT min(r.accepted_at) AT TIME ZONE 'UTC' FROM public.bounty_requests r
                           WHERE r.bounty_id = b.id AND r.status = 'accepted'),
                         (SELECT min(e.occurred_at) FROM public.bounty_events e
                           WHERE e.bounty_id = b.id AND e.event_type = 'bounty.accepted'),
                         b.created_at) AS hired_at,
                       (EXISTS (SELECT 1 FROM public.bounty_requests r
                                 WHERE r.bounty_id = b.id AND r.status = 'accepted' AND r.accepted_at IS NOT NULL)
                        OR EXISTS (SELECT 1 FROM public.bounty_events e
                                    WHERE e.bounty_id = b.id AND e.event_type = 'bounty.accepted')) AS hire_known,
                       (SELECT max(m.created_at) FROM public.messages m
                          JOIN public.conversations cv ON cv.id = m.conversation_id
                         WHERE cv.bounty_id = b.id AND m.sender_id = b.accepted_by
                           AND m.deleted_at IS NULL
                           -- System lines ("Applied to this bounty.") carry the
                           -- helper as sender but are not the helper talking.
                           AND m.message_type::text <> 'system') AS last_msg,
                       (SELECT max(s.submitted_at) FROM public.completion_submissions s
                         WHERE s.bounty_id = b.id) AS last_sub
                  FROM public.bounties b
                  JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
                 WHERE b.status = 'in_progress'
                   AND b.accepted_by IS NOT NULL
                   AND b.accepted_by IS DISTINCT FROM b.poster_id
                   -- Pending work waits on the poster (B3), not the helper.
                   AND NOT EXISTS (SELECT 1 FROM public.completion_submissions s
                                    WHERE s.bounty_id = b.id AND s.status = 'pending')
                   AND (p_class = 'all' OR c.cls = p_class)
              ) h
          ) a
         WHERE a.last_activity <= now() - interval '7 days'
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'hired_jobs', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'hired_jobs', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B5 cancellation requested ────────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B5:' || k.id AS item_key, 'B5' AS bucket, 'today' AS urgency, 'cancellations' AS source,
               k.id AS bounty_id,
               CASE WHEN k.waiting = 'poster' THEN k.poster_id WHEN k.waiting = 'helper' THEN k.accepted_by END AS user_id,
               k.poster_id, k.accepted_by AS helper_id, k.title, k.cls, k.waiting AS waiting_on,
               k.asked_at AS since, k.asked_at + interval '48 hours' AS due_at,
               CASE WHEN k.is_for_honor THEN NULL ELSE k.amount END AS amount, NULL::integer AS item_count,
               format('%s asked to cancel %s days ago%s',
                      CASE k.asker WHEN 'poster' THEN 'The poster' WHEN 'helper' THEN 'The helper' ELSE 'Someone' END,
                      floor(extract(epoch FROM now() - k.asked_at) / 86400)::int,
                      CASE WHEN NULLIF(btrim(k.why), '') IS NOT NULL
                           THEN ': "' || left(btrim(k.why), 80) || CASE WHEN length(btrim(k.why)) > 80 THEN '…' ELSE '' END || '"'
                           ELSE '' END) AS reason,
               CASE WHEN k.waiting = 'admin'
                    THEN 'The other side hasn''t answered in 48h: decide the cancellation on the job.'
                    ELSE 'Waiting for the other side to answer the cancellation request.' END AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('cancellation_id', k.cancellation_id, 'requested_by', k.asker,
                                  'cancellation_status', k.cstatus) AS facts
          FROM (
            SELECT b.id, b.title, b.amount, COALESCE(b.is_for_honor, false) AS is_for_honor,
                   b.poster_id, b.accepted_by, c.cls,
                   bc.id AS cancellation_id, bc.status AS cstatus, bc.reason AS why,
                   COALESCE(bc.requested_at AT TIME ZONE 'UTC', bc.created_at, b.updated_at) AS asked_at,
                   CASE WHEN bc.requester_id IS NOT NULL AND bc.requester_id = b.poster_id THEN 'poster'
                        WHEN bc.requester_id IS NOT NULL AND bc.requester_id = b.accepted_by THEN 'helper'
                        ELSE 'unknown' END AS asker,
                   CASE
                     WHEN COALESCE(bc.requested_at AT TIME ZONE 'UTC', bc.created_at, b.updated_at) <= now() - interval '48 hours'
                       THEN 'admin'
                     WHEN bc.requester_id IS NOT NULL AND bc.requester_id = b.poster_id AND b.accepted_by IS NOT NULL THEN 'helper'
                     WHEN bc.requester_id IS NOT NULL AND bc.requester_id = b.accepted_by THEN 'poster'
                     ELSE 'admin'
                   END AS waiting
              FROM public.bounties b
              JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
              LEFT JOIN LATERAL (
                SELECT x.* FROM public.bounty_cancellations x
                 WHERE x.bounty_id = b.id
                 ORDER BY x.created_at DESC NULLS LAST LIMIT 1
              ) bc ON true
             WHERE b.status = 'cancellation_requested'
               AND (p_class = 'all' OR c.cls = p_class)
          ) k
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'cancellations', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'cancellations', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B6 zombie listing / B7 no offers ─────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT CASE WHEN z.zombie THEN 'B6:' ELSE 'B7:' END || z.id AS item_key,
               CASE WHEN z.zombie THEN 'B6' ELSE 'B7' END AS bucket,
               CASE WHEN z.zombie THEN 'today' ELSE 'this_week' END AS urgency,
               'open_listings' AS source,
               z.id AS bounty_id, CASE WHEN z.zombie THEN z.poster_id END AS user_id,
               z.poster_id, NULL::uuid AS helper_id, z.title, z.cls,
               CASE WHEN z.zombie THEN 'poster' ELSE 'system' END AS waiting_on,
               CASE WHEN z.zombie THEN COALESCE(z.last_seen, z.created_at) ELSE z.created_at END AS since,
               NULL::timestamptz AS due_at,
               CASE WHEN z.is_for_honor THEN NULL ELSE z.amount END AS amount, NULL::integer AS item_count,
               CASE WHEN z.zombie THEN
                 format('Open %s days; %s; %s offer%s, %s waiting',
                        floor(extract(epoch FROM now() - z.created_at) / 86400)::int,
                        CASE WHEN z.cls = 'unknown' THEN 'poster account deleted'
                             WHEN z.last_seen IS NULL THEN 'poster never seen since posting'
                             ELSE format('poster last seen %s days ago', floor(extract(epoch FROM now() - z.last_seen) / 86400)::int) END,
                        z.offers, CASE WHEN z.offers = 1 THEN '' ELSE 's' END, z.pending)
               ELSE
                 format('Open %s days with no offers%s',
                        floor(extract(epoch FROM now() - z.created_at) / 86400)::int,
                        CASE WHEN z.no_location THEN '; no location set' ELSE '' END)
               END AS reason,
               CASE WHEN z.zombie
                    THEN 'Ask the poster whether the job is still wanted; archive it if not.'
                    ELSE 'Check the listing: location, price and wording.' END AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('offers', z.offers, 'pending_offers', z.pending,
                                  'poster_last_seen_at', z.last_seen, 'no_location', z.no_location) AS facts
          FROM (
            SELECT b.id, b.title, b.amount, COALESCE(b.is_for_honor, false) AS is_for_honor,
                   b.poster_id, b.created_at, c.cls,
                   (b.geom IS NULL) AS no_location,
                   GREATEST(p.last_session_at, p.last_seen_at AT TIME ZONE 'UTC') AS last_seen,
                   (SELECT count(*) FROM public.bounty_requests r WHERE r.bounty_id = b.id) AS offers,
                   (SELECT count(*) FROM public.bounty_requests r WHERE r.bounty_id = b.id AND r.status = 'pending') AS pending,
                   (b.created_at <= now() - interval '14 days'
                    AND COALESCE(GREATEST(p.last_session_at, p.last_seen_at AT TIME ZONE 'UTC'), '-infinity'::timestamptz)
                        <= now() - interval '7 days') AS zombie
              FROM public.bounties b
              JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
              LEFT JOIN public.profiles p ON p.id = b.poster_id
             WHERE b.status = 'open'
               AND (p_class = 'all' OR c.cls = p_class)
          ) z
         WHERE z.zombie
            OR (z.created_at <= now() - interval '5 days' AND z.offers = 0)
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'open_listings', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'open_listings', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B8 payment can't be verified ─────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B8:' || b.id AS item_key, 'B8' AS bucket, 'this_week' AS urgency, 'payments' AS source,
               b.id AS bounty_id, NULL::uuid AS user_id, b.poster_id, b.accepted_by AS helper_id,
               b.title, f.cls, 'admin' AS waiting_on,
               COALESCE(f.approved_at, b.completed_at AT TIME ZONE 'UTC', b.updated_at) AS since,
               NULL::timestamptz AS due_at, b.amount, NULL::integer AS item_count,
               format('%s, but the release isn''t proven',
                      CASE WHEN f.status = 'completed' THEN 'Marked completed' ELSE 'Work approved' END) AS reason,
               'Open the job and check where the helper''s payment went.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('status', f.status, 'approved', f.approved,
                                  'payment_architecture_version', b.payment_architecture_version) AS facts
          FROM public.fn_admin_bounty_facts() f
          JOIN public.bounties b ON b.id = f.bounty_id
         WHERE f.hired
           AND (f.status = 'completed' OR f.approved)
           AND f.status NOT IN ('cancelled', 'archived', 'deleted')
           AND NOT f.honor
           AND NOT f.paid
           AND (p_class = 'all' OR f.cls = p_class)
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'payments', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'payments', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B9 data contradictions ───────────────────────────────────────────────
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B9:' || d.id AS item_key, 'B9' AS bucket, 'watch' AS urgency, 'data_checks' AS source,
               d.id AS bounty_id, NULL::uuid AS user_id, d.poster_id, d.accepted_by AS helper_id,
               d.title, d.cls, 'admin' AS waiting_on,
               d.updated_at AS since, NULL::timestamptz AS due_at,
               CASE WHEN d.is_for_honor THEN NULL ELSE d.amount END AS amount, NULL::integer AS item_count,
               array_to_string(d.problems, '; ') AS reason,
               'Open the job''s timeline and find out which record is wrong. Nothing is repaired automatically.' AS suggested_action,
               NULL::text AS queue,
               jsonb_build_object('status', d.status, 'problems', to_jsonb(d.problems)) AS facts
          FROM (
            SELECT b.id, b.title, b.amount, COALESCE(b.is_for_honor, false) AS is_for_honor,
                   b.poster_id, b.accepted_by, b.updated_at, b.status::text AS status, c.cls,
                   array_remove(ARRAY[
                     CASE WHEN b.status = 'completed' AND b.accepted_by IS NULL THEN
                       CASE WHEN EXISTS (SELECT 1 FROM public.wallet_transactions w
                                          WHERE w.bounty_id = b.id AND w.type::text = 'release' AND w.status::text = 'completed')
                                 OR EXISTS (SELECT 1 FROM public.bounty_payments bp
                                             WHERE bp.bounty_id = b.id AND bp.stripe_transfer_id IS NOT NULL)
                            THEN 'Completed and paid, but no helper is recorded'
                            ELSE 'Completed, but no helper is recorded' END END,
                     CASE WHEN b.status IN ('in_progress', 'cancellation_requested') AND b.accepted_by IS NULL
                          THEN 'In progress, but no helper is recorded' END,
                     CASE WHEN b.accepted_by IS NOT NULL AND b.accepted_by = b.poster_id
                          THEN 'The helper is the poster' END,
                     CASE WHEN b.status = 'open' AND b.accepted_by IS NOT NULL
                          THEN 'Open, but a helper is already set' END,
                     CASE WHEN b.status <> 'open'
                           AND EXISTS (SELECT 1 FROM public.bounty_requests r
                                        WHERE r.bounty_id = b.id AND r.status = 'pending')
                          THEN format('Pending offers on a %s job', b.status) END
                   ], NULL) AS problems
              FROM public.bounties b
              JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = b.id
             WHERE (p_class = 'all' OR c.cls = p_class)
          ) d
         WHERE cardinality(d.problems) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'data_checks', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'data_checks', 'ok', false, 'error', SQLERRM);
  END;

  -- ── B10 queues: one block per queue so each can fail on its own ──────────
  -- moderation
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:moderation' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'moderation' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'Moderation queue' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(COALESCE(m.flagged_at, m.created_at)) AS since, NULL::timestamptz AS due_at,
               NULL::numeric AS amount, count(*)::integer AS item_count,
               format('%s flagged listing%s waiting for a decision', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'Open the moderation queue.' AS suggested_action, 'moderation' AS queue, '{}'::jsonb AS facts
          FROM public.bounty_moderation m
          JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = m.bounty_id
         WHERE m.state IN ('flagged', 'under_review')
           AND (p_class = 'all' OR c.cls = p_class)
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'moderation', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'moderation', 'ok', false, 'error', SQLERRM);
  END;

  -- reports
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:reports' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'reports' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'Reports' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(r.created_at) AS since, NULL::timestamptz AS due_at,
               NULL::numeric AS amount, count(*)::integer AS item_count,
               format('%s report%s waiting for review', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'Open the reports queue.' AS suggested_action, 'reports' AS queue, '{}'::jsonb AS facts
          FROM public.reports r
          LEFT JOIN public.fn_admin_bounty_classes() bc
                 ON r.content_type = 'bounty' AND bc.bounty_id = r.content_id
          LEFT JOIN public.messages msg
                 ON r.content_type = 'message' AND msg.id = r.content_id
          LEFT JOIN public.profiles pp
                 ON pp.id = CASE WHEN r.content_type IN ('profile', 'user') THEN r.content_id
                                 WHEN r.content_type = 'message' THEN msg.sender_id END
         WHERE r.status = 'pending'
           AND (p_class = 'all'
                OR p_class = COALESCE(bc.cls,
                                      CASE WHEN pp.id IS NULL THEN 'unknown'
                                           WHEN COALESCE(pp.is_internal, false) THEN 'internal'
                                           ELSE 'external' END))
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'reports', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'reports', 'ok', false, 'error', SQLERRM);
  END;

  -- disputes (same open statuses as admin_overview)
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:disputes' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'disputes' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'Disputes' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(d.created_at AT TIME ZONE 'UTC') AS since, NULL::timestamptz AS due_at,
               sum(d.hold_amount) AS amount, count(*)::integer AS item_count,
               format('%s open dispute%s', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'Open the disputes queue.' AS suggested_action, 'disputes' AS queue, '{}'::jsonb AS facts
          FROM public.bounty_disputes d
          LEFT JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = d.bounty_id
         WHERE d.status::text IN ('open', 'pending', 'under_review', 'escalated')
           AND (p_class = 'all' OR COALESCE(c.cls, 'unknown') = p_class)
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'disputes', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'disputes', 'ok', false, 'error', SQLERRM);
  END;

  -- ID reviews (same rule as admin_overview and admin-verifications-list)
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:id_reviews' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'id_reviews' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'ID reviews' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(COALESCE(p.id_submitted_at, p.updated_at)) AS since, NULL::timestamptz AS due_at,
               NULL::numeric AS amount, count(*)::integer AS item_count,
               format('%s ID submission%s waiting for review', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'Open ID reviews.' AS suggested_action, 'id_reviews' AS queue, '{}'::jsonb AS facts
          FROM public.profiles p
         WHERE p.id_verification_status = 'pending'
           AND (p_class = 'all'
                OR p_class = CASE WHEN COALESCE(p.is_internal, false) THEN 'internal' ELSE 'external' END)
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'id_reviews', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'id_reviews', 'ok', false, 'error', SQLERRM);
  END;

  -- support cases
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:support_cases' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'support_cases' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'Support cases' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(s.created_at) AS since, NULL::timestamptz AS due_at,
               NULL::numeric AS amount, count(*)::integer AS item_count,
               format('%s support case%s open', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'There is no support case screen yet; open the jobs from Bounties.' AS suggested_action,
               'support_cases' AS queue,
               jsonb_build_object('kinds', (SELECT jsonb_object_agg(k.kind, k.n) FROM (
                  SELECT s2.kind, count(*) AS n FROM public.support_cases s2
                   WHERE s2.status <> 'resolved' GROUP BY s2.kind) k)) AS facts
          FROM public.support_cases s
          LEFT JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = s.bounty_id
          LEFT JOIN public.profiles pp ON pp.id = s.poster_id
         WHERE s.status <> 'resolved'
           AND (p_class = 'all'
                OR p_class = COALESCE(c.cls,
                                      CASE WHEN pp.id IS NULL THEN 'unknown'
                                           WHEN COALESCE(pp.is_internal, false) THEN 'internal'
                                           ELSE 'external' END))
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'support_cases', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'support_cases', 'ok', false, 'error', SQLERRM);
  END;

  -- earnings holds: the one Review Queue kind no other bucket covers
  BEGIN
    v_items := v_items || COALESCE((
      SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT 'B10:earnings_holds' AS item_key, 'B10' AS bucket, 'watch' AS urgency, 'earnings_holds' AS source,
               NULL::uuid AS bounty_id, NULL::uuid AS user_id, NULL::uuid AS poster_id, NULL::uuid AS helper_id,
               'Earnings holds' AS title, p_class AS cls, 'admin' AS waiting_on,
               min(q.opened_at) AS since, NULL::timestamptz AS due_at,
               NULL::numeric AS amount, count(*)::integer AS item_count,
               format('%s helper payment%s held until someone checks the accounts', count(*), CASE WHEN count(*) = 1 THEN '' ELSE 's' END) AS reason,
               'Open the review actions to allow cash out or record what happened.' AS suggested_action,
               'earnings_holds' AS queue, '{}'::jsonb AS facts
          FROM public.trust_review_queue q
          LEFT JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = q.bounty_id
         WHERE q.kind = 'wallet_earnings_hold'
           AND q.status <> 'resolved'
           AND (p_class = 'all' OR COALESCE(c.cls, 'unknown') = p_class)
        HAVING count(*) > 0
      ) x), '[]'::jsonb);
    v_sources := v_sources || jsonb_build_object('source', 'earnings_holds', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_sources := v_sources || jsonb_build_object('source', 'earnings_holds', 'ok', false, 'error', SQLERRM);
  END;

  -- ── snoozes ──────────────────────────────────────────────────────────────
  BEGIN
    SELECT COALESCE(jsonb_object_agg(s.item_key, jsonb_build_object('until', s.snoozed_until, 'note', s.note)), '{}'::jsonb)
      INTO v_snoozes
      FROM (
        SELECT DISTINCT ON (z.item_key) z.item_key, z.snoozed_until, z.note
          FROM public.admin_attention_snoozes z
         WHERE z.snoozed_until > now()
         ORDER BY z.item_key, z.snoozed_until DESC
      ) s;
    v_sources := v_sources || jsonb_build_object('source', 'snoozes', 'ok', true);
  EXCEPTION WHEN OTHERS THEN
    v_snoozes := '{}'::jsonb;
    v_sources := v_sources || jsonb_build_object('source', 'snoozes', 'ok', false, 'error', SQLERRM);
  END;

  RETURN QUERY
  SELECT 'item'::text, i.source, NULL::boolean, NULL::text,
         i.item_key, i.bucket, i.urgency, i.bounty_id, i.user_id, i.poster_id, i.helper_id,
         i.title, i.cls, i.waiting_on, i.since,
         round((extract(epoch FROM now() - i.since) / 3600.0)::numeric, 1),
         i.due_at, i.amount, i.item_count, i.reason, i.suggested_action, i.queue, i.facts,
         (v_snoozes -> i.item_key ->> 'until')::timestamptz,
         v_snoozes -> i.item_key ->> 'note'
    FROM jsonb_to_recordset(v_items) AS i(
           item_key text, bucket text, urgency text, source text, bounty_id uuid, user_id uuid,
           poster_id uuid, helper_id uuid, title text, cls text, waiting_on text, since timestamptz,
           due_at timestamptz, amount numeric, item_count integer, reason text,
           suggested_action text, queue text, facts jsonb)
  UNION ALL
  SELECT 'source'::text, s.source, s.ok, s.error,
         NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM jsonb_to_recordset(v_sources) AS s(source text, ok boolean, error text);
END;
$$;

COMMENT ON FUNCTION public.admin_needs_attention(text) IS
  'Admin Today inbox: read-only rows by bucket B1-B10 plus one source row per check. Default class external (excludes is_test / is_internal). See 20261210140100.';

-- Supabase grants EXECUTE to anon on new functions by default; REVOKE FROM
-- PUBLIC alone leaves that grant in place.
REVOKE ALL ON FUNCTION public.admin_needs_attention(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_needs_attention(text) TO authenticated;

COMMIT;
