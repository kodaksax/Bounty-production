-- STAGING ONLY. Acceptance check for admin nudges:
--   20261211130000_admin_nudge_notification_type
--   20261211130100_admin_send_nudge
--
-- Seeds disposable jobs owned by INTERNAL accounts inside ONE transaction,
-- asserts, and ROLLS BACK (there is no COMMIT in this file). Every check
-- RAISEs on failure and prints a PASS notice on success. Nothing here moves
-- money. Outbox rows created here are rolled back, so nothing is pushed.
--
-- Run as postgres against the staging pooler:
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-admin-nudge-staging.sql
--
-- Callers are simulated the way PostgREST does it: SET LOCAL ROLE plus
-- request.jwt.claims. is_admin() checks the claim AND auth.users.

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE results (k text PRIMARY KEY, res jsonb, err text, code text) ON COMMIT DROP;
GRANT SELECT ON seed_ids TO authenticated, anon;
GRANT SELECT, INSERT ON results TO authenticated, anon;

-- People: three internal, active, non-admin accounts (poster, helper, other)
-- and the staging admin.
INSERT INTO seed_ids
SELECT (ARRAY['poster', 'helper', 'other'])[row_number() OVER (ORDER BY p.created_at)], p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.is_internal AND p.deleted_at IS NULL AND p.account_status = 'active'
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
 ORDER BY p.created_at LIMIT 3;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u
 WHERE u.raw_app_meta_data->>'role' = 'admin' AND u.deleted_at IS NULL ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids VALUES
  ('b_offers', gen_random_uuid()), ('b_none', gen_random_uuid()), ('b_review', gen_random_uuid()),
  ('b_silent', gen_random_uuid()), ('b_cancel', gen_random_uuid());

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k IN ('poster', 'helper', 'other', 'admin')) <> 4 THEN
    RAISE EXCEPTION 'SETUP: need 3 internal non-admin accounts and an admin on staging';
  END IF;
  IF (SELECT COALESCE(require_aal2, false) FROM public.admin_security_config WHERE singleton) THEN
    RAISE EXCEPTION 'SETUP: admin_security_config.require_aal2 is on; add aal=aal2 to the admin claims below';
  END IF;
END $$;

-- ── Seeds ─────────────────────────────────────────────────────────────────
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT s.id, p.id, p.id, t.title, 'verify nudges', 20, 'open', now() - interval '6 days', true, 'at_accept'
  FROM seed_ids p
  JOIN (VALUES ('b_offers', 'VERIFY nudge offers'), ('b_none', 'VERIFY nudge none'),
               ('b_review', 'VERIFY nudge review'), ('b_silent', 'VERIFY nudge silent'),
               ('b_cancel', 'VERIFY nudge cancel')) t(k, title) ON true
  JOIN seed_ids s ON s.k = t.k
 WHERE p.k = 'poster';

-- b_offers: two pending offers the poster never opened.
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_offers'), (SELECT id FROM seed_ids WHERE k = 'poster'), h.id,
       'pending', now() - interval '20 hours'
  FROM seed_ids h WHERE h.k IN ('helper', 'other');

-- b_review / b_silent / b_cancel: the helper is hired.
SET LOCAL session_replication_role = replica;  -- the funding guard refuses a hire without escrow
UPDATE public.bounties SET status = 'in_progress', accepted_by = (SELECT id FROM seed_ids WHERE k = 'helper')
 WHERE id IN (SELECT id FROM seed_ids WHERE k IN ('b_review', 'b_silent', 'b_cancel'));
UPDATE public.bounties SET status = 'cancellation_requested'
 WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_cancel');
SET LOCAL session_replication_role = origin;

INSERT INTO public.completion_submissions (bounty_id, hunter_id, message, status, submitted_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_review'), (SELECT id FROM seed_ids WHERE k = 'helper'),
       'verify nudge work', 'pending', now() - interval '80 hours';

-- The helper asked to cancel; the poster has to answer.
INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requester_type, reason, status)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_cancel'), (SELECT id FROM seed_ids WHERE k = 'helper'),
       'hunter', 'verify nudge cancel', 'pending';

-- ── Callers ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION pg_temp.as_user(p_k text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_id uuid := (SELECT id FROM seed_ids WHERE k = p_k);
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_id, 'role', 'authenticated', 'aal', 'aal1',
    'app_metadata', CASE WHEN p_k = 'admin' THEN jsonb_build_object('role', 'admin') ELSE '{}'::jsonb END)::text, true);
END $$;

-- Every call records its result or its error, so the asserts run as postgres.
CREATE OR REPLACE FUNCTION pg_temp.try(p_k text, p_sql text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  EXECUTE p_sql INTO v;
  INSERT INTO results VALUES (p_k, v, NULL, NULL);
EXCEPTION WHEN OTHERS THEN
  INSERT INTO results VALUES (p_k, NULL, SQLERRM, SQLSTATE);
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.try(text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(text) TO authenticated, anon;

-- anon: no EXECUTE at all.
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT pg_temp.try('anon_send', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('anon_options', format('SELECT public.admin_nudge_options(%L)', (SELECT id FROM seed_ids WHERE k = 'b_none')));
SELECT pg_temp.try('anon_history', format('SELECT public.admin_nudge_history(ARRAY[%L]::uuid[])', (SELECT id FROM seed_ids WHERE k = 'b_none')));
RESET ROLE;

-- A signed-in non-admin.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('other');
SELECT pg_temp.try('user_send', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('user_options', format('SELECT public.admin_nudge_options(%L)', (SELECT id FROM seed_ids WHERE k = 'b_none')));
SELECT pg_temp.try('user_history', format('SELECT public.admin_nudge_history(ARRAY[%L]::uuid[])', (SELECT id FROM seed_ids WHERE k = 'b_none')));
SELECT pg_temp.try('user_compose', format(
  'SELECT public.fn_admin_nudge_compose(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
-- The guarded path itself refuses the new type from a non-admin.
SELECT pg_temp.try('user_ssn', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''admin_nudge'', ''t'', ''b'', %L::jsonb)) s',
  (SELECT id FROM seed_ids WHERE k = 'poster'),
  jsonb_build_object('bountyId', (SELECT id FROM seed_ids WHERE k = 'b_none'))));
RESET ROLE;

-- The admin.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('opt_offers', format('SELECT public.admin_nudge_options(%L)', (SELECT id FROM seed_ids WHERE k = 'b_offers')));
SELECT pg_temp.try('opt_none', format('SELECT public.admin_nudge_options(%L)', (SELECT id FROM seed_ids WHERE k = 'b_none')));
SELECT pg_temp.try('opt_cancel', format('SELECT public.admin_nudge_options(%L)', (SELECT id FROM seed_ids WHERE k = 'b_cancel')));
SELECT pg_temp.try('send_offers', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_unopened_offers'', ''From Today: Offers about to close'')',
  (SELECT id FROM seed_ids WHERE k = 'b_offers'), (SELECT id FROM seed_ids WHERE k = 'poster')));
-- Same job, same person, inside 24h, even with another template: refused.
SELECT pg_temp.try('send_offers_again', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_offers'), (SELECT id FROM seed_ids WHERE k = 'poster')));
-- Someone not on the job.
SELECT pg_temp.try('send_stranger', format(
  'SELECT public.admin_send_nudge(%L, %L, ''helper_silent'')',
  (SELECT id FROM seed_ids WHERE k = 'b_offers'), (SELECT id FROM seed_ids WHERE k = 'other')));
-- A template that doesn't fit the job.
SELECT pg_temp.try('send_wrong_state', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_unopened_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('send_none', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('send_review', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_review_waiting'')',
  (SELECT id FROM seed_ids WHERE k = 'b_review'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('send_review_helper', format(
  'SELECT public.admin_send_nudge(%L, %L, ''helper_silent'')',
  (SELECT id FROM seed_ids WHERE k = 'b_review'), (SELECT id FROM seed_ids WHERE k = 'helper')));
SELECT pg_temp.try('send_silent', format(
  'SELECT public.admin_send_nudge(%L, %L, ''helper_silent'')',
  (SELECT id FROM seed_ids WHERE k = 'b_silent'), (SELECT id FROM seed_ids WHERE k = 'helper')));
SELECT pg_temp.try('send_cancel_requester', format(
  'SELECT public.admin_send_nudge(%L, %L, ''cancel_request'')',
  (SELECT id FROM seed_ids WHERE k = 'b_cancel'), (SELECT id FROM seed_ids WHERE k = 'helper')));
SELECT pg_temp.try('send_cancel', format(
  'SELECT public.admin_send_nudge(%L, %L, ''cancel_request'')',
  (SELECT id FROM seed_ids WHERE k = 'b_cancel'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('history', format('SELECT public.admin_nudge_history(%L::uuid[])',
  (SELECT array_agg(id) FROM seed_ids WHERE k LIKE 'b\_%')));
RESET ROLE;

-- A pending submission on a job that is no longer in progress is not work to
-- review. Put the status back before the later asserts.
DO $$
DECLARE
  v_job    uuid := (SELECT id FROM seed_ids WHERE k = 'b_review');
  v_poster uuid := (SELECT id FROM seed_ids WHERE k = 'poster');
  v_c      jsonb;
BEGIN
  BEGIN
    UPDATE public.bounties SET status = 'cancelled' WHERE id = v_job;
    v_c := public.fn_admin_nudge_compose(v_job, v_poster, 'poster_review_waiting');
    IF (v_c ->> 'eligible')::boolean OR v_c ->> 'refusal' <> 'This job isn''t in progress now.' THEN
      RAISE EXCEPTION 'FAIL dead job still offers the review reminder: %', v_c;
    END IF;
    RAISE EXCEPTION 'undo_status' USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN
    RAISE NOTICE 'PASS review reminder refused on a job that is not in progress';
  END;
END $$;

-- The 24h window ends: age the b_none nudge to 25h and send again.
UPDATE public.admin_nudges SET created_at = now() - interval '25 hours'
 WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_none');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('send_none_after_24h', format(
  'SELECT public.admin_send_nudge(%L, %L, ''poster_no_offers'')',
  (SELECT id FROM seed_ids WHERE k = 'b_none'), (SELECT id FROM seed_ids WHERE k = 'poster')));
RESET ROLE;

-- ── Asserts ───────────────────────────────────────────────────────────────
DO $$
DECLARE
  r       record;
  v       jsonb;
  v_offers uuid := (SELECT id FROM seed_ids WHERE k = 'b_offers');
  v_poster uuid := (SELECT id FROM seed_ids WHERE k = 'poster');
  v_admin  uuid := (SELECT id FROM seed_ids WHERE k = 'admin');
  v_nudge  uuid;
  n        integer;
BEGIN
  -- 1. anon: permission denied on all three RPCs.
  FOR r IN SELECT * FROM results WHERE k LIKE 'anon\_%' LOOP
    IF r.code <> '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  RAISE NOTICE 'PASS 1 anon cannot call admin_send_nudge / admin_nudge_options / admin_nudge_history (42501)';

  -- 2. non-admin: refused by admin_assert_role, the internals and the guarded path.
  FOR r IN SELECT * FROM results WHERE k IN ('user_send', 'user_options', 'user_history', 'user_compose', 'user_ssn') LOOP
    IF r.code <> '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  IF (SELECT err FROM results WHERE k = 'user_ssn') NOT LIKE '%reserved for Bounty staff%' THEN
    RAISE EXCEPTION 'FAIL user_ssn: %', (SELECT err FROM results WHERE k = 'user_ssn');
  END IF;
  RAISE NOTICE 'PASS 2 non-admin refused (42501) by all RPCs, the internal composer and send_system_notification(admin_nudge)';

  -- 3. Previews: the right template fits, with the count in the copy.
  v := (SELECT res FROM results WHERE k = 'opt_offers');
  IF v IS NULL THEN RAISE EXCEPTION 'FAIL opt_offers: %', (SELECT err FROM results WHERE k = 'opt_offers'); END IF;
  SELECT o INTO v FROM jsonb_array_elements(v -> 'options') o WHERE o ->> 'template' = 'poster_unopened_offers';
  IF NOT (v ->> 'eligible')::boolean OR v ->> 'title' <> '2 people offered to help with "VERIFY nudge offers"' THEN
    RAISE EXCEPTION 'FAIL opt_offers preview: %', v;
  END IF;
  SELECT o INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'opt_offers') -> 'options') o
   WHERE o ->> 'template' = 'poster_no_offers';
  IF (v ->> 'eligible')::boolean OR v ->> 'refusal' <> 'This job already has offers.' THEN
    RAISE EXCEPTION 'FAIL opt_offers no_offers should not fit: %', v;
  END IF;
  SELECT o INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'opt_cancel') -> 'options') o
   WHERE o ->> 'template' = 'cancel_request' AND o ->> 'role' = 'poster';
  IF NOT (v ->> 'eligible')::boolean OR v ->> 'title' <> 'Your helper asked to cancel "VERIFY nudge cancel"' THEN
    RAISE EXCEPTION 'FAIL opt_cancel poster preview: %', v;
  END IF;
  RAISE NOTICE 'PASS 3 admin_nudge_options previews: "%"', (
    SELECT o ->> 'title' FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'opt_offers') -> 'options') o
     WHERE o ->> 'template' = 'poster_unopened_offers');

  -- 4. The send: notification row, outbox row with the bounty id, nudge row, log row.
  v := (SELECT res FROM results WHERE k = 'send_offers');
  IF v IS NULL THEN RAISE EXCEPTION 'FAIL send_offers: %', (SELECT err FROM results WHERE k = 'send_offers'); END IF;
  v_nudge := (v ->> 'nudge_id')::uuid;
  SELECT count(*) INTO n FROM public.notifications nt
   WHERE nt.id = (v ->> 'notification_id')::uuid AND nt.user_id = v_poster AND nt.type = 'admin_nudge'
     AND nt.category = 'marketplace' AND nt.read = false
     AND nt.data ->> 'bountyId' = v_offers::text AND nt.data ->> 'template' = 'poster_unopened_offers'
     AND nt.data ->> 'nudgeId' = v_nudge::text
     AND nt.title = '2 people offered to help with "VERIFY nudge offers"';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL notification row: %', v; END IF;
  SELECT count(*) INTO n FROM public.notifications_outbox o
   WHERE o.id = (v ->> 'outbox_id')::uuid AND o.recipients = jsonb_build_array(v_poster)
     AND o.data ->> 'bountyId' = v_offers::text AND o.data ->> 'type' = 'admin_nudge'
     AND o.data ->> 'template' = 'poster_unopened_offers' AND (o.data ->> 'skipInApp')::boolean
     AND o.status = 'pending';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL outbox row: %', v; END IF;
  SELECT count(*) INTO n FROM public.admin_nudges an
   WHERE an.id = v_nudge AND an.bounty_id = v_offers AND an.user_id = v_poster AND an.role = 'poster'
     AND an.admin_id = v_admin AND an.notification_id = (v ->> 'notification_id')::uuid
     AND an.outbox_id = (v ->> 'outbox_id')::uuid AND an.note = 'From Today: Offers about to close';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL admin_nudges row: %', v; END IF;
  SELECT count(*) INTO n FROM public.admin_action_log l
   WHERE l.action_type = 'admin_nudge_sent' AND l.admin_user_id = v_admin AND l.target_bounty_id = v_offers
     AND l.target_user_id = v_poster AND l.result = 'success' AND l.metadata ->> 'nudge_id' = v_nudge::text
     AND l.metadata ->> 'outbox_id' = v ->> 'outbox_id';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL admin_action_log row: %', v; END IF;
  RAISE NOTICE 'PASS 4 send: notification % (marketplace, data.bountyId), outbox % (pending, data.bountyId), admin_nudges, admin_action_log',
    v ->> 'notification_id', v ->> 'outbox_id';

  -- 5. Second nudge inside 24h: BN429 with a readable message; nothing written.
  SELECT * INTO r FROM results WHERE k = 'send_offers_again';
  IF r.code <> 'BN429' OR r.err NOT LIKE 'Already nudged about this job%the next can go after%UTC.' THEN
    RAISE EXCEPTION 'FAIL send_offers_again: % %', r.code, r.err;
  END IF;
  IF (SELECT count(*) FROM public.admin_nudges WHERE bounty_id = v_offers) <> 1
     OR (SELECT count(*) FROM public.notifications WHERE type = 'admin_nudge' AND data ->> 'bountyId' = v_offers::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL: the refused nudge wrote rows';
  END IF;
  RAISE NOTICE 'PASS 5 second nudge refused: % "%"', r.code, r.err;

  -- 6. Refusals for the wrong person and the wrong state (55000).
  SELECT * INTO r FROM results WHERE k = 'send_stranger';
  IF r.code <> '55000' OR r.err <> 'This person isn''t the poster or the hired helper on this job.' THEN
    RAISE EXCEPTION 'FAIL send_stranger: % %', r.code, r.err; END IF;
  SELECT * INTO r FROM results WHERE k = 'send_wrong_state';
  IF r.code <> '55000' OR r.err <> 'There are no unopened offers on this job now.' THEN
    RAISE EXCEPTION 'FAIL send_wrong_state: % %', r.code, r.err; END IF;
  SELECT * INTO r FROM results WHERE k = 'send_review_helper';
  IF r.code <> '55000' OR r.err NOT LIKE 'The helper already sent the work%' THEN
    RAISE EXCEPTION 'FAIL send_review_helper: % %', r.code, r.err; END IF;
  SELECT * INTO r FROM results WHERE k = 'send_cancel_requester';
  IF r.code <> '55000' OR r.err NOT LIKE 'This person asked to cancel%' THEN
    RAISE EXCEPTION 'FAIL send_cancel_requester: % %', r.code, r.err; END IF;
  RAISE NOTICE 'PASS 6 wrong person / wrong state refused with 55000 and plain reasons';

  -- 7. Every template sends where it fits.
  FOR r IN SELECT * FROM results WHERE k IN ('send_none', 'send_review', 'send_silent', 'send_cancel') LOOP
    IF r.res IS NULL THEN RAISE EXCEPTION 'FAIL %: % %', r.k, r.code, r.err; END IF;
  END LOOP;
  RAISE NOTICE 'PASS 7 sent: "%", "%", "%", "%"',
    (SELECT res ->> 'title' FROM results WHERE k = 'send_none'),
    (SELECT res ->> 'title' FROM results WHERE k = 'send_review'),
    (SELECT res ->> 'title' FROM results WHERE k = 'send_silent'),
    (SELECT res ->> 'title' FROM results WHERE k = 'send_cancel');

  -- 8. Preview == sent copy.
  SELECT o INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'opt_none') -> 'options') o
   WHERE o ->> 'template' = 'poster_no_offers';
  IF v ->> 'title' <> (SELECT res ->> 'title' FROM results WHERE k = 'send_none')
     OR v ->> 'body' <> (SELECT res ->> 'body' FROM results WHERE k = 'send_none') THEN
    RAISE EXCEPTION 'FAIL preview differs from sent: % vs %', v, (SELECT res FROM results WHERE k = 'send_none');
  END IF;
  RAISE NOTICE 'PASS 8 preview copy equals sent copy';

  -- 9. History: latest per job and person, with an honest outcome.
  v := (SELECT res FROM results WHERE k = 'history');
  IF v IS NULL OR jsonb_array_length(v) <> 5 THEN RAISE EXCEPTION 'FAIL history: % %', v, (SELECT err FROM results WHERE k = 'history'); END IF;
  SELECT h INTO v FROM jsonb_array_elements(v) h WHERE h ->> 'bounty_id' = v_offers::text;
  IF v -> 'outcome' ->> 'state' <> 'queued' OR (v -> 'outcome' ->> 'seen')::boolean
     OR (v ->> 'next_allowed_at')::timestamptz <> (v ->> 'sent_at')::timestamptz + interval '24 hours' THEN
    RAISE EXCEPTION 'FAIL history outcome: %', v;
  END IF;
  RAISE NOTICE 'PASS 9 history: 5 rows; b_offers outcome %', v -> 'outcome';

  -- 10. After 24h the next nudge goes.
  IF (SELECT res FROM results WHERE k = 'send_none_after_24h') IS NULL THEN
    RAISE EXCEPTION 'FAIL send_none_after_24h: %', (SELECT err FROM results WHERE k = 'send_none_after_24h');
  END IF;
  RAISE NOTICE 'PASS 10 a nudge 25h after the last one is allowed';
END $$;

-- 11. Outcomes the worker would write. Staging's outbox never drains (no
--     service key in the vault), so the worker's updates are simulated here.
DO $$
DECLARE
  v_n  public.admin_nudges%ROWTYPE;
  v_st text;
BEGIN
  SELECT * INTO v_n FROM public.admin_nudges
   WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_silent');

  UPDATE public.notifications_outbox SET status = 'sent' WHERE id = v_n.outbox_id;
  v_st := public.fn_admin_nudge_outcome(v_n.notification_id, v_n.outbox_id, v_n.user_id) ->> 'state';
  IF v_st <> 'sent' THEN RAISE EXCEPTION 'FAIL outcome sent: %', v_st; END IF;

  UPDATE public.notifications_outbox
     SET delivery_errors = jsonb_build_array(jsonb_build_object(
           'user_id', v_n.user_id, 'channel', 'push', 'reason', 'no_deliverable_token'))
   WHERE id = v_n.outbox_id;
  IF public.fn_admin_nudge_outcome(v_n.notification_id, v_n.outbox_id, v_n.user_id) ->> 'push_error' <> 'no_deliverable_token'
     OR public.fn_admin_nudge_outcome(v_n.notification_id, v_n.outbox_id, v_n.user_id) ->> 'state' <> 'sent_push_failed' THEN
    RAISE EXCEPTION 'FAIL outcome push failed';
  END IF;

  UPDATE public.notifications_outbox SET status = 'failed', last_error = 'boom' WHERE id = v_n.outbox_id;
  IF public.fn_admin_nudge_outcome(v_n.notification_id, v_n.outbox_id, v_n.user_id) ->> 'state' <> 'failed' THEN
    RAISE EXCEPTION 'FAIL outcome failed';
  END IF;

  UPDATE public.notifications SET read = true WHERE id = v_n.notification_id;
  IF NOT (public.fn_admin_nudge_outcome(v_n.notification_id, v_n.outbox_id, v_n.user_id) ->> 'seen')::boolean THEN
    RAISE EXCEPTION 'FAIL outcome seen';
  END IF;

  IF public.fn_admin_nudge_outcome(v_n.notification_id, NULL, v_n.user_id) ->> 'state' <> 'in_app_only' THEN
    RAISE EXCEPTION 'FAIL outcome in_app_only';
  END IF;
  RAISE NOTICE 'PASS 11 outcomes: sent, sent_push_failed (no_deliverable_token), failed, seen, in_app_only';
END $$;

-- What the seeds left behind is rolled back.
ROLLBACK;
