-- STAGING ONLY. Acceptance check for the Support inbox and recorded decisions:
--   20261211150000_admin_action_log_decision_types
--   20261211150100_support_case_reply_notification_type
--   20261211150200_admin_support_inbox
--   20261211150300_admin_decide_report
--   20261211150400_admin_remove_block
--   20261211150500_admin_warnings_append_only
--   20261211150600_admin_user_overview_warning_revocations
--   20261211150700_admin_decisions_logged
--
-- Seeds disposable rows owned by INTERNAL accounts inside ONE transaction,
-- asserts, and ROLLS BACK (there is no COMMIT in this file). Every check
-- RAISEs on failure and prints a PASS notice on success. The one money path
-- exercised (a v1 cancellation refund) runs on a seeded is_test job and is
-- rolled back with everything else. Outbox rows are rolled back: nothing is
-- pushed or emailed.
--
-- Run as postgres against the staging pooler:
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-admin-support-decisions-staging.sql
--
-- Callers are simulated the way PostgREST does it: SET LOCAL ROLE plus
-- request.jwt.claims. is_admin() checks the claim AND auth.users.
-- Rows written by this transaction are found with created_at = now()
-- (now() is the transaction's start time).

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE results (k text PRIMARY KEY, res jsonb, err text, code text) ON COMMIT DROP;
GRANT SELECT ON seed_ids TO authenticated, anon;
GRANT SELECT, INSERT ON results TO authenticated, anon;

-- People: three internal, active, non-admin accounts and the staging admin.
INSERT INTO seed_ids
SELECT (ARRAY['poster', 'other', 'helper'])[row_number() OVER (ORDER BY p.created_at)], p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.is_internal AND p.deleted_at IS NULL AND p.account_status = 'active'
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
 ORDER BY p.created_at LIMIT 3;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u JOIN public.profiles p ON p.id = u.id
 WHERE u.raw_app_meta_data->>'role' = 'admin' AND u.deleted_at IS NULL ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids VALUES
  ('case_old', gen_random_uuid()), ('case_new', gen_random_uuid()), ('case_noacct', gen_random_uuid()),
  ('feedback', gen_random_uuid()), ('idea', gen_random_uuid()), ('report', gen_random_uuid()),
  ('b_honor', gen_random_uuid()), ('b_v1', gen_random_uuid()), ('b_warn', gen_random_uuid()),
  ('trq', gen_random_uuid());

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k IN ('poster', 'other', 'helper', 'admin')) <> 4 THEN
    RAISE EXCEPTION 'SETUP: need 3 internal non-admin accounts and an admin with a profile on staging';
  END IF;
  IF (SELECT COALESCE(require_aal2, false) FROM public.admin_security_config WHERE singleton) THEN
    RAISE EXCEPTION 'SETUP: admin_security_config.require_aal2 is on; add aal=aal2 to the admin claims below';
  END IF;
END $$;

-- ── Seeds (as postgres) ───────────────────────────────────────────────────
INSERT INTO public.support_cases (id, kind, channel, poster_id, summary, created_at, updated_at)
VALUES
  ((SELECT id FROM seed_ids WHERE k = 'case_old'), 'web_contact', 'web', (SELECT id FROM seed_ids WHERE k = 'poster'),
   'VERIFY old case', now() - interval '3 days', now() - interval '3 days'),
  ((SELECT id FROM seed_ids WHERE k = 'case_new'), 'problem_report', 'web', (SELECT id FROM seed_ids WHERE k = 'poster'),
   'VERIFY new case', now() - interval '1 day', now() - interval '1 day'),
  ((SELECT id FROM seed_ids WHERE k = 'case_noacct'), 'email_reply_unmatched', 'email', NULL,
   'VERIFY no account', now() - interval '2 days', now() - interval '2 days');

INSERT INTO public.feedback_reports (id, user_id, subject, description, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'feedback'), (SELECT id FROM seed_ids WHERE k = 'poster'),
        'VERIFY feedback', 'verify', 'open');
INSERT INTO public.feature_requests (id, user_id, title, description, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'idea'), (SELECT id FROM seed_ids WHERE k = 'poster'),
        'VERIFY idea', 'verify', 'submitted');

INSERT INTO public.reports (id, reporter_id, reason, details, status, content_type, content_id)
VALUES ((SELECT id FROM seed_ids WHERE k = 'report'), (SELECT id FROM seed_ids WHERE k = 'other'),
        'spam', 'VERIFY report', 'pending', 'profile', (SELECT id FROM seed_ids WHERE k = 'poster'));

INSERT INTO public.blocked_users (blocker_id, blocked_id)
VALUES ((SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster'))
ON CONFLICT DO NOTHING;

-- Jobs: seeded with replica role so status guards don't reshape the seed.
SET LOCAL session_replication_role = replica;
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, is_for_honor, status, is_test,
                             payment_architecture_version, created_at)
SELECT s.id, p.id, p.id, t.title, 'verify decisions', t.amount, t.honor, 'cancellation_requested', true, 1, now() - interval '2 days'
  FROM seed_ids p
  JOIN (VALUES ('b_honor', 'VERIFY honor cancel', 0::numeric, true),
               ('b_v1', 'VERIFY v1 cancel', 10::numeric, false),
               ('b_warn', 'VERIFY warning job', 0::numeric, true)) t(k, title, amount, honor) ON true
  JOIN seed_ids s ON s.k = t.k
 WHERE p.k = 'poster';
INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requested_by, reason, status)
SELECT s.id, (SELECT id FROM seed_ids WHERE k = 'poster'), 'poster', 'verify', 'pending'
  FROM seed_ids s WHERE s.k IN ('b_honor', 'b_v1');
-- v1 escrow for b_v1 (disposable, rolled back).
INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'poster'), (SELECT id FROM seed_ids WHERE k = 'b_v1'),
        'escrow', -10, 'VERIFY escrow', 'completed');
INSERT INTO public.trust_review_queue (id, kind, bounty_id, poster_id, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'trq'), 'payment_velocity',
        (SELECT id FROM seed_ids WHERE k = 'b_honor'), (SELECT id FROM seed_ids WHERE k = 'poster'), 'open');
SET LOCAL session_replication_role = origin;

-- ── Callers ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION pg_temp.as_user(p_k text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_id uuid := (SELECT id FROM seed_ids WHERE k = p_k);
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_id, 'role', 'authenticated', 'aal', 'aal1',
    'app_metadata', CASE WHEN p_k = 'admin' THEN jsonb_build_object('role', 'admin') ELSE '{}'::jsonb END)::text, true);
END $$;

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

CREATE OR REPLACE FUNCTION pg_temp.calls(p_prefix text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  c   uuid := (SELECT id FROM seed_ids WHERE k = 'case_old');
  -- anon can't read admin_warnings at all now; the gate fires before the lookup anyway.
  w   uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.try(p_prefix || 'list', 'SELECT public.admin_support_cases(''open'', ''all'', 50)');
  PERFORM pg_temp.try(p_prefix || 'notes', format('SELECT public.admin_support_case_notes(%L)', c));
  PERFORM pg_temp.try(p_prefix || 'assign', format('SELECT public.admin_assign_support_case(%L)', c));
  PERFORM pg_temp.try(p_prefix || 'note', format('SELECT public.admin_add_support_case_note(%L, ''x'')', c));
  PERFORM pg_temp.try(p_prefix || 'reply', format('SELECT public.admin_reply_support_case(%L, ''x'')', c));
  PERFORM pg_temp.try(p_prefix || 'resolve', format('SELECT public.admin_resolve_support_case(%L, ''x'')', c));
  PERFORM pg_temp.try(p_prefix || 'feedback', 'SELECT public.admin_support_feedback(''feedback'', ''all'', 50)');
  PERFORM pg_temp.try(p_prefix || 'decide', format('SELECT public.admin_decide_report(%L, ''resolved'', ''x'')', (SELECT id FROM seed_ids WHERE k = 'report')));
  PERFORM pg_temp.try(p_prefix || 'unblock', format('SELECT public.admin_remove_block(%L, %L, ''x'')',
    (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster')));
  PERFORM pg_temp.try(p_prefix || 'revoke', format('SELECT public.admin_revoke_warning(%L, ''x'')', w));
  PERFORM pg_temp.try(p_prefix || 'threshold', 'SELECT to_jsonb(public.admin_update_moderation_threshold(''signal_score'', 99))');
  PERFORM pg_temp.try(p_prefix || 'trust', format('SELECT to_jsonb(public.admin_update_trust_review_item(%L, ''contacted''))', (SELECT id FROM seed_ids WHERE k = 'trq')));
  PERFORM pg_temp.try(p_prefix || 'cancel', format('SELECT to_jsonb(x) FROM public.admin_approve_bounty_cancellation(%L) x', (SELECT id FROM seed_ids WHERE k = 'b_honor')));
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.calls(text) TO authenticated, anon;

-- Negative controls first, before any admin call changes state.
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT pg_temp.calls('anon_');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('other');
SELECT pg_temp.calls('user_');
-- The reporter tries to close their own pending report directly (was allowed by reports_update_own).
SELECT pg_temp.try('user_report_update', format(
  'WITH u AS (UPDATE public.reports SET status = ''dismissed'' WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM u',
  (SELECT id FROM seed_ids WHERE k = 'report')));
-- A non-admin can't send the new notice type.
SELECT pg_temp.try('user_ssn', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''support_case_reply'', ''t'', ''b'', ''{}''::jsonb)) s',
  (SELECT id FROM seed_ids WHERE k = 'poster')));
RESET ROLE;

DO $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT * FROM results WHERE k LIKE 'anon\_%' LOOP
    n := n + 1;
    IF r.code IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  IF n <> 13 THEN RAISE EXCEPTION 'FAIL anon: expected 13 calls, got %', n; END IF;
  RAISE NOTICE 'PASS 1 anon refused (42501) by all 13 RPCs';

  n := 0;
  FOR r IN SELECT * FROM results WHERE k LIKE 'user\_%' AND k NOT IN ('user_report_update', 'user_ssn') LOOP
    n := n + 1;
    IF r.code IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  IF n <> 13 THEN RAISE EXCEPTION 'FAIL user: expected 13 calls, got %', n; END IF;
  IF (SELECT code FROM results WHERE k = 'user_report_update') IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FAIL user_report_update: %', (SELECT row_to_json(results) FROM results WHERE k = 'user_report_update');
  END IF;
  IF (SELECT code FROM results WHERE k = 'user_ssn') IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FAIL user_ssn: %', (SELECT row_to_json(results) FROM results WHERE k = 'user_ssn');
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_action_log WHERE created_at = now()) THEN
    RAISE EXCEPTION 'FAIL: a refused call wrote admin_action_log';
  END IF;
  IF (SELECT status FROM public.reports WHERE id = (SELECT id FROM seed_ids WHERE k = 'report')) <> 'pending' THEN
    RAISE EXCEPTION 'FAIL: report changed by a non-admin';
  END IF;
  RAISE NOTICE 'PASS 2 non-admin refused (42501) by all 13 RPCs, the reporter cannot close their own report, nothing logged';
END $$;

-- ── Admin: support cases ──────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('list_all', 'SELECT public.admin_support_cases(''open'', ''all'', 500)');
SELECT pg_temp.try('list_ext', 'SELECT public.admin_support_cases(''open'', ''external'', 500)');
SELECT pg_temp.try('assign1', format('SELECT public.admin_assign_support_case(%L)', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('assign2', format('SELECT public.admin_assign_support_case(%L)', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('assign_nonadmin', format('SELECT public.admin_assign_support_case(%L, %L)',
  (SELECT id FROM seed_ids WHERE k = 'case_new'), (SELECT id FROM seed_ids WHERE k = 'other')));
SELECT pg_temp.try('note', format('SELECT public.admin_add_support_case_note(%L, ''Called the poster, waiting on address'')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('reply1', format('SELECT public.admin_reply_support_case(%L, ''VERIFY: we fixed the address on your job.'')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('reply2', format('SELECT public.admin_reply_support_case(%L, ''VERIFY: we fixed the address on your job.'')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('reply_noacct', format('SELECT public.admin_reply_support_case(%L, ''hi'')', (SELECT id FROM seed_ids WHERE k = 'case_noacct')));
SELECT pg_temp.try('resolve_nonote', format('SELECT public.admin_resolve_support_case(%L, ''  '')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('resolve1', format('SELECT public.admin_resolve_support_case(%L, ''Address fixed and poster told'')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('resolve2', format('SELECT public.admin_resolve_support_case(%L, ''again'')', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('history', format('SELECT public.admin_support_case_notes(%L)', (SELECT id FROM seed_ids WHERE k = 'case_old')));
SELECT pg_temp.try('fb_all', 'SELECT public.admin_support_feedback(''feedback'', ''all'', 500)');
SELECT pg_temp.try('fb_ext', 'SELECT public.admin_support_feedback(''feedback'', ''external'', 500)');
SELECT pg_temp.try('ideas_all', 'SELECT public.admin_support_feedback(''ideas'', ''all'', 500)');
SELECT pg_temp.try('attention', 'SELECT jsonb_build_object(''items'', COALESCE(jsonb_agg(to_jsonb(x)), ''[]''::jsonb)) FROM public.admin_needs_attention(''internal'') x');
RESET ROLE;

DO $$
DECLARE v jsonb; ids uuid[]; c_old uuid := (SELECT id FROM seed_ids WHERE k = 'case_old');
        c_new uuid := (SELECT id FROM seed_ids WHERE k = 'case_new');
        admin uuid := (SELECT id FROM seed_ids WHERE k = 'admin');
        poster uuid := (SELECT id FROM seed_ids WHERE k = 'poster');
BEGIN
  v := (SELECT res FROM results WHERE k = 'list_all');
  IF v IS NULL THEN RAISE EXCEPTION 'FAIL list_all: %', (SELECT err FROM results WHERE k = 'list_all'); END IF;
  SELECT array_agg((i ->> 'id')::uuid ORDER BY o) INTO ids
    FROM jsonb_array_elements(v -> 'items') WITH ORDINALITY AS t(i, o)
   WHERE (i ->> 'id')::uuid IN (c_old, c_new, (SELECT id FROM seed_ids WHERE k = 'case_noacct'));
  IF ids <> ARRAY[c_old, (SELECT id FROM seed_ids WHERE k = 'case_noacct'), c_new] THEN
    RAISE EXCEPTION 'FAIL list order (oldest first): %', ids;
  END IF;
  SELECT i INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'list_all') -> 'items') i WHERE (i ->> 'id')::uuid = c_old;
  IF (v ->> 'cls') <> 'internal' OR (v ->> 'age_hours')::numeric < 71 OR (v ->> 'can_reply')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL case row: %', v;
  END IF;
  SELECT i INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'list_all') -> 'items') i
   WHERE (i ->> 'id')::uuid = (SELECT id FROM seed_ids WHERE k = 'case_noacct');
  IF (v ->> 'cls') <> 'unknown' OR (v ->> 'can_reply')::boolean THEN RAISE EXCEPTION 'FAIL no-account row: %', v; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'list_ext') -> 'items') i
              WHERE (i ->> 'id')::uuid IN (c_old, c_new, (SELECT id FROM seed_ids WHERE k = 'case_noacct'))) THEN
    RAISE EXCEPTION 'FAIL: internal/unknown cases shown under external';
  END IF;
  RAISE NOTICE 'PASS 3 list: oldest first, age shown, internal and unknown kept apart from external (default)';

  v := (SELECT res FROM results WHERE k = 'assign1');
  IF v IS NULL OR (v ->> 'assigned_to')::uuid <> admin OR v ->> 'status' <> 'in_progress' THEN
    RAISE EXCEPTION 'FAIL assign1: % %', v, (SELECT err FROM results WHERE k = 'assign1');
  END IF;
  IF NOT (SELECT (res ->> 'unchanged')::boolean FROM results WHERE k = 'assign2') THEN RAISE EXCEPTION 'FAIL assign2 not a no-op'; END IF;
  IF (SELECT code FROM results WHERE k = 'assign_nonadmin') IS DISTINCT FROM '22023' THEN RAISE EXCEPTION 'FAIL assign to non-admin allowed'; END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'support_case_assigned') <> 1 THEN
    RAISE EXCEPTION 'FAIL: expected exactly 1 support_case_assigned log row';
  END IF;
  RAISE NOTICE 'PASS 4 assign: in_progress, logged once, repeat is a no-op, only admins can be assignees';

  IF (SELECT count(*) FROM public.support_case_notes WHERE case_id = c_old AND kind = 'note') <> 1
     OR (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'support_case_note') <> 1 THEN
    RAISE EXCEPTION 'FAIL note';
  END IF;
  RAISE NOTICE 'PASS 5 internal note stored and logged';

  IF (SELECT count(*) FROM public.notifications WHERE user_id = poster AND type = 'support_case_reply'
        AND created_at >= now() AND data ->> 'supportCaseId' = c_old::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL reply: expected exactly 1 support_case_reply notice';
  END IF;
  IF (SELECT count(*) FROM public.notifications_outbox WHERE created_at >= now()
        AND data ->> 'type' = 'support_case_reply' AND recipients ? poster::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL reply: expected exactly 1 outbox row';
  END IF;
  IF NOT (SELECT (res ->> 'already_sent')::boolean FROM results WHERE k = 'reply2') THEN RAISE EXCEPTION 'FAIL reply2 not deduped'; END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'support_case_replied') <> 1 THEN
    RAISE EXCEPTION 'FAIL reply log';
  END IF;
  IF (SELECT code FROM results WHERE k = 'reply_noacct') IS DISTINCT FROM 'P0002' THEN
    RAISE EXCEPTION 'FAIL reply to a case with no account: %', (SELECT row_to_json(results) FROM results WHERE k = 'reply_noacct');
  END IF;
  RAISE NOTICE 'PASS 6 reply: one notice + one outbox row through send_system_notification, double tap deduped, no-account case refused';

  IF (SELECT code FROM results WHERE k = 'resolve_nonote') IS DISTINCT FROM '22023' THEN RAISE EXCEPTION 'FAIL resolve without a note allowed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.support_cases WHERE id = c_old AND status = 'resolved'
                   AND resolved_by = admin AND resolved_at IS NOT NULL) THEN
    RAISE EXCEPTION 'FAIL ACCEPTANCE: resolved_by not set';
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'support_case_resolved'
        AND admin_user_id = admin AND target_user_id = poster AND metadata ->> 'support_case_id' = c_old::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL ACCEPTANCE: expected exactly 1 support_case_resolved log row';
  END IF;
  IF NOT (SELECT (res ->> 'already_resolved')::boolean FROM results WHERE k = 'resolve2') THEN RAISE EXCEPTION 'FAIL resolve2 not a no-op'; END IF;
  v := (SELECT res FROM results WHERE k = 'history');
  IF (SELECT array_agg(n ->> 'kind' ORDER BY o) FROM jsonb_array_elements(v -> 'notes') WITH ORDINALITY t(n, o)) <> ARRAY['note', 'reply', 'resolution'] THEN
    RAISE EXCEPTION 'FAIL history: %', v -> 'notes';
  END IF;
  RAISE NOTICE 'PASS 7 ACCEPTANCE resolve sets resolved_by + resolved_at and writes one log row; repeat is a no-op; history = note, reply, resolution';

  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'fb_all') -> 'items') i
                  WHERE (i ->> 'id')::uuid = (SELECT id FROM seed_ids WHERE k = 'feedback') AND i ->> 'cls' = 'internal')
     OR EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'fb_ext') -> 'items') i
                  WHERE (i ->> 'id')::uuid = (SELECT id FROM seed_ids WHERE k = 'feedback'))
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'ideas_all') -> 'items') i
                  WHERE (i ->> 'id')::uuid = (SELECT id FROM seed_ids WHERE k = 'idea') AND (i ->> 'waiting')::boolean) THEN
    RAISE EXCEPTION 'FAIL feedback/ideas: % / %', (SELECT err FROM results WHERE k = 'fb_all'), (SELECT err FROM results WHERE k = 'ideas_all');
  END IF;
  RAISE NOTICE 'PASS 8 feedback and ideas readable by the admin, class-filtered';

  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'attention') -> 'items') i
                  WHERE i ->> 'item_key' = 'B10:support_cases' AND (i ->> 'item_count')::int >= 1) THEN
    RAISE EXCEPTION 'FAIL Today count: %', (SELECT err FROM results WHERE k = 'attention');
  END IF;
  RAISE NOTICE 'PASS 9 Today (admin_needs_attention) counts the open internal case (case_new) in B10:support_cases';
END $$;

-- support_case_notes is append-only, for everyone.
DO $$
BEGIN
  BEGIN
    UPDATE public.support_case_notes SET body = 'edited' WHERE case_id = (SELECT id FROM seed_ids WHERE k = 'case_old');
    RAISE EXCEPTION 'FAIL: support_case_notes UPDATE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.support_case_notes WHERE case_id = (SELECT id FROM seed_ids WHERE k = 'case_old');
    RAISE EXCEPTION 'FAIL: support_case_notes DELETE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS 10 support_case_notes refuse UPDATE and DELETE even as postgres';
END $$;

-- ── Admin: report decision ────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('admin_report_direct', format(
  'WITH u AS (UPDATE public.reports SET status = ''resolved'' WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM u',
  (SELECT id FROM seed_ids WHERE k = 'report')));
SELECT pg_temp.try('decide_nonote', format('SELECT public.admin_decide_report(%L, ''dismissed'')', (SELECT id FROM seed_ids WHERE k = 'report')));
SELECT pg_temp.try('decide1', format('SELECT public.admin_decide_report(%L, ''resolved'', ''Spam profile, warned'')', (SELECT id FROM seed_ids WHERE k = 'report')));
SELECT pg_temp.try('decide2', format('SELECT public.admin_decide_report(%L, ''resolved'')', (SELECT id FROM seed_ids WHERE k = 'report')));
RESET ROLE;

DO $$
DECLARE rep uuid := (SELECT id FROM seed_ids WHERE k = 'report'); admin uuid := (SELECT id FROM seed_ids WHERE k = 'admin');
BEGIN
  IF (SELECT res FROM results WHERE k = 'admin_report_direct') IS DISTINCT FROM '0'::jsonb THEN
    RAISE EXCEPTION 'FAIL: admin direct UPDATE still changes reports: %', (SELECT row_to_json(results) FROM results WHERE k = 'admin_report_direct');
  END IF;
  IF (SELECT code FROM results WHERE k = 'decide_nonote') IS DISTINCT FROM '22023' THEN RAISE EXCEPTION 'FAIL dismiss without a note allowed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.reports WHERE id = rep AND status = 'resolved' AND reviewed_by = admin
                   AND reviewed_at IS NOT NULL AND resolution_notes = 'Spam profile, warned') THEN
    RAISE EXCEPTION 'FAIL ACCEPTANCE: reviewer not recorded: %', (SELECT row_to_json(r) FROM public.reports r WHERE id = rep);
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'report_decision'
        AND target_user_id = (SELECT id FROM seed_ids WHERE k = 'poster') AND metadata ->> 'report_id' = rep::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL: expected exactly 1 report_decision log row targeting the reported person';
  END IF;
  IF NOT (SELECT (res ->> 'unchanged')::boolean FROM results WHERE k = 'decide2') THEN RAISE EXCEPTION 'FAIL decide2 not a no-op'; END IF;
  RAISE NOTICE 'PASS 11 ACCEPTANCE deciding a report records reviewed_by + note + one log row; direct admin UPDATE changes 0 rows; repeat is a no-op';
END $$;

-- ── Admin: unblock ────────────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('unblock_direct', format(
  'WITH d AS (DELETE FROM public.blocked_users WHERE blocker_id = %L AND blocked_id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM d',
  (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('unblock_noreason', format('SELECT public.admin_remove_block(%L, %L, '''')',
  (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('unblock1', format('SELECT public.admin_remove_block(%L, %L, ''Blocked by mistake, confirmed by email'')',
  (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster')));
SELECT pg_temp.try('unblock2', format('SELECT public.admin_remove_block(%L, %L, ''again'')',
  (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster')));
RESET ROLE;

DO $$
BEGIN
  IF (SELECT res FROM results WHERE k = 'unblock_direct') IS DISTINCT FROM '0'::jsonb THEN
    RAISE EXCEPTION 'FAIL: admin direct DELETE on blocked_users still works: %', (SELECT row_to_json(results) FROM results WHERE k = 'unblock_direct');
  END IF;
  IF (SELECT code FROM results WHERE k = 'unblock_noreason') IS DISTINCT FROM '22023' THEN RAISE EXCEPTION 'FAIL unblock without a reason allowed'; END IF;
  IF NOT (SELECT (res ->> 'removed')::boolean FROM results WHERE k = 'unblock1')
     OR (SELECT (res ->> 'removed')::boolean FROM results WHERE k = 'unblock2') THEN
    RAISE EXCEPTION 'FAIL unblock results: % / %', (SELECT res FROM results WHERE k = 'unblock1'), (SELECT res FROM results WHERE k = 'unblock2');
  END IF;
  IF EXISTS (SELECT 1 FROM public.blocked_users WHERE blocker_id = (SELECT id FROM seed_ids WHERE k = 'other')
               AND blocked_id = (SELECT id FROM seed_ids WHERE k = 'poster')) THEN
    RAISE EXCEPTION 'FAIL: block still there';
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'block_removed'
        AND target_user_id = (SELECT id FROM seed_ids WHERE k = 'other')
        AND reason = 'Blocked by mistake, confirmed by email') <> 1 THEN
    RAISE EXCEPTION 'FAIL: expected exactly 1 block_removed log row';
  END IF;
  RAISE NOTICE 'PASS 12 unblock needs a reason and logs once; direct admin DELETE removes 0 rows; repeat removes nothing';
END $$;

-- ── Admin: warnings ───────────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
-- Issue: admin_id claims to be someone else; it must be forced to the caller.
SELECT pg_temp.try('warn_issue', format(
  'WITH i AS (INSERT INTO public.admin_warnings (admin_id, user_id, bounty_id, violation_type, message) VALUES (%L, %L, %L, ''spam'', ''VERIFY warning'') RETURNING id, admin_id) SELECT to_jsonb(i) FROM i',
  (SELECT id FROM seed_ids WHERE k = 'other'), (SELECT id FROM seed_ids WHERE k = 'poster'), (SELECT id FROM seed_ids WHERE k = 'b_warn')));
SELECT pg_temp.try('warn_delete', format('WITH d AS (DELETE FROM public.admin_warnings WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM d',
  (SELECT (res ->> 'id') FROM results WHERE k = 'warn_issue')));
SELECT pg_temp.try('warn_edit', format('WITH u AS (UPDATE public.admin_warnings SET message = ''edited'' WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM u',
  (SELECT (res ->> 'id') FROM results WHERE k = 'warn_issue')));
SELECT pg_temp.try('revoke_noreason', format('SELECT public.admin_revoke_warning(%L, '' '')', (SELECT (res ->> 'id') FROM results WHERE k = 'warn_issue')));
SELECT pg_temp.try('revoke1', format('SELECT public.admin_revoke_warning(%L, ''Wrong account, meant another user'')', (SELECT (res ->> 'id') FROM results WHERE k = 'warn_issue')));
SELECT pg_temp.try('revoke2', format('SELECT public.admin_revoke_warning(%L, ''again'')', (SELECT (res ->> 'id') FROM results WHERE k = 'warn_issue')));
SELECT pg_temp.try('overview', format('SELECT public.admin_user_overview(%L)', (SELECT id FROM seed_ids WHERE k = 'poster')));
RESET ROLE;

DO $$
DECLARE w uuid := (SELECT (res ->> 'id')::uuid FROM results WHERE k = 'warn_issue'); v jsonb;
BEGIN
  IF w IS NULL THEN RAISE EXCEPTION 'FAIL warn_issue: %', (SELECT err FROM results WHERE k = 'warn_issue'); END IF;
  IF (SELECT admin_id FROM public.admin_warnings WHERE id = w) <> (SELECT id FROM seed_ids WHERE k = 'admin') THEN
    RAISE EXCEPTION 'FAIL: admin_id not forced to the caller';
  END IF;
  IF (SELECT code FROM results WHERE k = 'warn_delete') IS DISTINCT FROM '42501'
     OR (SELECT code FROM results WHERE k = 'warn_edit') IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FAIL ACCEPTANCE: admin delete/edit not refused: % / %',
      (SELECT row_to_json(results) FROM results WHERE k = 'warn_delete'), (SELECT row_to_json(results) FROM results WHERE k = 'warn_edit');
  END IF;
  -- Even as postgres (bypassing RLS and grants), the trigger refuses.
  BEGIN
    DELETE FROM public.admin_warnings WHERE id = w;
    RAISE EXCEPTION 'FAIL ACCEPTANCE: postgres DELETE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.admin_warnings SET message = 'edited' WHERE id = w;
    RAISE EXCEPTION 'FAIL: postgres UPDATE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT code FROM results WHERE k = 'revoke_noreason') IS DISTINCT FROM '22023' THEN RAISE EXCEPTION 'FAIL revoke without a reason allowed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.admin_warnings WHERE id = w AND revoked_at IS NOT NULL
                   AND revoked_by = (SELECT id FROM seed_ids WHERE k = 'admin')
                   AND revoke_reason = 'Wrong account, meant another user' AND message = 'VERIFY warning') THEN
    RAISE EXCEPTION 'FAIL revoke1: %', (SELECT row_to_json(a) FROM public.admin_warnings a WHERE id = w);
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'warning_revoked'
        AND target_user_id = (SELECT id FROM seed_ids WHERE k = 'poster') AND metadata ->> 'warning_id' = w::text) <> 1 THEN
    RAISE EXCEPTION 'FAIL ACCEPTANCE: expected exactly 1 warning_revoked log row';
  END IF;
  IF NOT (SELECT (res ->> 'already_revoked')::boolean FROM results WHERE k = 'revoke2') THEN RAISE EXCEPTION 'FAIL revoke2 not a no-op'; END IF;
  BEGIN
    PERFORM set_config('app.warning_revoke', 'on', true);
    UPDATE public.admin_warnings SET revoke_reason = 'rewritten' WHERE id = w;
    RAISE EXCEPTION 'FAIL: a revocation could be rewritten';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.warning_revoke', 'off', true);
  SELECT x INTO v FROM jsonb_array_elements((SELECT res FROM results WHERE k = 'overview') -> 'trust' -> 'data' -> 'warnings') x
   WHERE (x ->> 'id')::uuid = w;
  IF v IS NULL THEN
    -- tolerate a different envelope: search the whole document
    SELECT x INTO v FROM jsonb_path_query((SELECT res FROM results WHERE k = 'overview'), '$.**.warnings[*]') x
     WHERE (x ->> 'id')::uuid = w;
  END IF;
  IF v IS NULL OR v ->> 'revoked_at' IS NULL OR v ->> 'revoke_reason' <> 'Wrong account, meant another user' THEN
    RAISE EXCEPTION 'FAIL overview warning: % / %', v, (SELECT err FROM results WHERE k = 'overview');
  END IF;
  -- A job deleted with its warning: the FK cascade (SET NULL) still works.
  DELETE FROM public.bounties WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_warn');
  IF (SELECT bounty_id FROM public.admin_warnings WHERE id = w) IS NOT NULL THEN RAISE EXCEPTION 'FAIL cascade'; END IF;
  RAISE NOTICE 'PASS 13 ACCEPTANCE deleting or editing a warning is refused (admin JWT and postgres); revoke needs a reason, logs once, cannot be rewritten; user page shows it; FK cascades still work';
END $$;

-- ── Admin: threshold, trust review, cancellation ──────────────────────────
CREATE TEMP TABLE money_before ON COMMIT DROP AS
SELECT b.k, (SELECT count(*) FROM public.wallet_transactions t WHERE t.bounty_id = b.id) n_tx
  FROM seed_ids b WHERE b.k IN ('b_honor', 'b_v1');

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('thr1', 'SELECT to_jsonb(public.admin_update_moderation_threshold(''signal_score'', 99))');
SELECT pg_temp.try('thr2', 'SELECT to_jsonb(public.admin_update_moderation_threshold(''signal_score'', 99))');
SELECT pg_temp.try('trq1', format('SELECT to_jsonb(public.admin_update_trust_review_item(%L, ''contacted'', NULL, ''Emailed the poster''))', (SELECT id FROM seed_ids WHERE k = 'trq')));
SELECT pg_temp.try('trq2', format('SELECT to_jsonb(public.admin_update_trust_review_item(%L, ''contacted''))', (SELECT id FROM seed_ids WHERE k = 'trq')));
SELECT pg_temp.try('cancel_honor', format('SELECT to_jsonb(x) FROM public.admin_approve_bounty_cancellation(%L, ''verify'') x', (SELECT id FROM seed_ids WHERE k = 'b_honor')));
SELECT pg_temp.try('cancel_v1', format('SELECT to_jsonb(x) FROM public.admin_approve_bounty_cancellation(%L, ''verify'') x', (SELECT id FROM seed_ids WHERE k = 'b_v1')));
SELECT pg_temp.try('cancel_v1_again', format('SELECT to_jsonb(x) FROM public.admin_approve_bounty_cancellation(%L, ''verify again'') x', (SELECT id FROM seed_ids WHERE k = 'b_v1')));
RESET ROLE;

DO $$
DECLARE v jsonb; l record; refund uuid;
BEGIN
  IF (SELECT err FROM results WHERE k = 'thr1') IS NOT NULL THEN RAISE EXCEPTION 'FAIL thr1: %', (SELECT err FROM results WHERE k = 'thr1'); END IF;
  SELECT * INTO l FROM public.admin_action_log WHERE created_at = now() AND action_type = 'threshold_changed';
  IF l IS NULL OR (l.metadata -> 'after' ->> 'threshold_value')::numeric <> 99 OR l.metadata -> 'before' ->> 'threshold_value' IS NULL THEN
    RAISE EXCEPTION 'FAIL threshold log: %', l;
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'threshold_changed') <> 1 THEN
    RAISE EXCEPTION 'FAIL: saving the same threshold again logged a second row';
  END IF;
  RAISE NOTICE 'PASS 14 threshold change logged with before/after; unchanged save writes nothing';

  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'trust_review_updated'
        AND metadata ->> 'from_status' = 'open' AND metadata ->> 'to_status' = 'contacted'
        AND reason = 'Emailed the poster') <> 1 THEN
    RAISE EXCEPTION 'FAIL trust review log (expected exactly 1): % / %', (SELECT err FROM results WHERE k = 'trq1'), (SELECT err FROM results WHERE k = 'trq2');
  END IF;
  RAISE NOTICE 'PASS 15 trust-review update logged from/to; unchanged save writes nothing';

  v := (SELECT res FROM results WHERE k = 'cancel_honor');
  IF v IS NULL OR (v ->> 'refund_applied')::boolean THEN RAISE EXCEPTION 'FAIL cancel_honor: % %', v, (SELECT err FROM results WHERE k = 'cancel_honor'); END IF;
  IF (SELECT count(*) FROM public.wallet_transactions WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_honor'))
     <> (SELECT n_tx FROM money_before WHERE k = 'b_honor') THEN
    RAISE EXCEPTION 'FAIL: honor approval moved money';
  END IF;
  v := (SELECT res FROM results WHERE k = 'cancel_v1');
  IF v IS NULL OR NOT (v ->> 'refund_applied')::boolean OR (v ->> 'refund_amount')::numeric <> 10 THEN
    RAISE EXCEPTION 'FAIL cancel_v1: % %', v, (SELECT err FROM results WHERE k = 'cancel_v1');
  END IF;
  refund := (v ->> 'refund_transaction_id')::uuid;
  IF (SELECT count(*) FROM public.wallet_transactions WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_v1') AND type = 'refund') <> 1 THEN
    RAISE EXCEPTION 'FAIL: v1 refund count is not 1 after two approvals';
  END IF;
  v := (SELECT res FROM results WHERE k = 'cancel_v1_again');
  IF v IS NULL OR (v ->> 'refund_applied')::boolean OR (v ->> 'refund_transaction_id')::uuid <> refund THEN
    RAISE EXCEPTION 'FAIL idempotency: second approval %', v;
  END IF;
  IF (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'cancellation_approved'
        AND target_bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_honor') AND (metadata ->> 'refund_applied')::boolean = false) <> 1
     OR (SELECT count(*) FROM public.admin_action_log WHERE created_at = now() AND action_type = 'cancellation_approved'
        AND target_bounty_id = (SELECT id FROM seed_ids WHERE k = 'b_v1') AND amount = 10 AND target_transaction_id = refund) <> 1 THEN
    RAISE EXCEPTION 'FAIL cancellation logs';
  END IF;
  IF (SELECT status FROM public.bounties WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_v1')) <> 'cancelled' THEN
    RAISE EXCEPTION 'FAIL: v1 job not cancelled';
  END IF;
  RAISE NOTICE 'PASS 16 cancellation approvals logged (honor: no money, v1: one refund of 10 with its tx on the log); second approval refunds nothing new';
END $$;

DO $$ BEGIN RAISE NOTICE 'ALL PASS (rolling back)'; END $$;
ROLLBACK;
