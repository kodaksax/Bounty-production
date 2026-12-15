-- STAGING ONLY. Acceptance check for the admin user page and People list:
--   20261211140000_admin_user_overview
--   20261211140100_admin_people
--   20261211140200_account_restored_notification_type
--
-- Seeds disposable rows on INTERNAL accounts inside ONE transaction, asserts,
-- and ROLLS BACK (there is no COMMIT in this file). Every check RAISEs on
-- failure and prints a PASS notice on success. The two seeded "releases" are
-- ledger rows inside this rolled-back transaction: no Stripe call, no money.
-- Outbox rows created here are rolled back, so nothing is pushed.
--
-- Run as postgres against the staging pooler:
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-admin-user-overview-staging.sql
--
-- Callers are simulated the way PostgREST does it: SET LOCAL ROLE plus
-- request.jwt.claims. is_admin() checks the claim AND auth.users.

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE results (k text PRIMARY KEY, res jsonb, err text, code text) ON COMMIT DROP;
GRANT SELECT ON seed_ids TO authenticated, anon;
GRANT SELECT, INSERT ON results TO authenticated, anon;

-- Internal, active, non-admin accounts and the staging admin.
--   subject          the person whose page we read
--   blocker, blocked one blocks the subject, the subject blocks the other
--   reporter         reports the subject's profile
--   pa..pf           People-list fixtures (section 3): accounts with no jobs
--                    and no offers yet, so the expected sets are exact
INSERT INTO seed_ids
SELECT (ARRAY['subject', 'blocker', 'blocked', 'reporter'])[row_number() OVER (ORDER BY p.created_at)], p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.is_internal AND p.deleted_at IS NULL AND p.account_status = 'active'
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
 ORDER BY p.created_at LIMIT 4;
INSERT INTO seed_ids
SELECT (ARRAY['pa', 'pb', 'pc', 'pd', 'pe', 'pf'])[row_number() OVER (ORDER BY p.created_at)], p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.is_internal AND p.deleted_at IS NULL AND p.account_status = 'active'
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
   AND p.id NOT IN (SELECT id FROM seed_ids)
   AND NOT EXISTS (SELECT 1 FROM public.bounties b WHERE p.id IN (b.poster_id, b.user_id, b.accepted_by))
   AND NOT EXISTS (SELECT 1 FROM public.bounty_requests r WHERE r.hunter_id = p.id)
 ORDER BY p.created_at LIMIT 6;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u
 WHERE u.raw_app_meta_data->>'role' = 'admin' AND u.deleted_at IS NULL ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids VALUES
  ('b_done1', gen_random_uuid()), ('b_done2', gen_random_uuid()), ('b_list', gen_random_uuid()),
  ('w1', gen_random_uuid()), ('w2', gen_random_uuid()), ('log_restore', gen_random_uuid());

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k NOT LIKE 'b\_%' AND k NOT IN ('w1', 'w2', 'log_restore')) <> 11 THEN
    RAISE EXCEPTION 'SETUP: need 4 internal non-admin accounts, 6 more with no jobs or offers, and an admin on staging';
  END IF;
  IF (SELECT COALESCE(require_aal2, false) FROM public.admin_security_config WHERE singleton) THEN
    RAISE EXCEPTION 'SETUP: admin_security_config.require_aal2 is on; add aal=aal2 to the admin claims below';
  END IF;
END $$;

-- ── 1. Seeds for the subject ──────────────────────────────────────────────
-- Seed writes skip triggers: no admin pages, no ledger mirrors, no balance
-- side effects. Everything is rolled back at the end.
SET LOCAL session_replication_role = replica;

-- Two finished jobs the subject was hired for, each with a completed v1
-- release (net to the helper, fee in metadata, as the wallet function writes).
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode, accepted_by)
SELECT s.id, po.id, po.id, t.title, 'verify user overview', t.amount, 'completed', now() - interval '3 days', true, 'at_post', sub.id
  FROM (VALUES ('b_done1', 'VERIFY overview job 1', 25.00), ('b_done2', 'VERIFY overview job 2', 40.00)) t(k, title, amount)
  JOIN seed_ids s ON s.k = t.k
  JOIN seed_ids po ON po.k = 'blocker'
  JOIN seed_ids sub ON sub.k = 'subject';
INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status, description, metadata)
SELECT (SELECT id FROM seed_ids WHERE k = 'subject'), s.id, 'release', t.net, 'completed', 'VERIFY release',
       jsonb_build_object('platform_fee', t.fee)
  FROM (VALUES ('b_done1', 23.00, 2.00), ('b_done2', 36.80, 3.20)) t(k, net, fee)
  JOIN seed_ids s ON s.k = t.k;

-- Two warnings. w1 is told (the console's path: warningId on the notice);
-- w2 never was (like every prod warning before PR #1104).
INSERT INTO public.admin_warnings (id, admin_id, user_id, violation_type, message, created_at)
SELECT w.id, (SELECT id FROM seed_ids WHERE k = 'admin'), (SELECT id FROM seed_ids WHERE k = 'subject'),
       t.v, 'VERIFY warning', now() - t.ago
  FROM (VALUES ('w1', 'spam', interval '2 hours'), ('w2', 'harassment', interval '1 hour')) t(k, v, ago)
  JOIN seed_ids w ON w.k = t.k;

-- Two blocks, one each way. One report against the subject's profile.
INSERT INTO public.blocked_users (blocker_id, blocked_id)
VALUES ((SELECT id FROM seed_ids WHERE k = 'blocker'), (SELECT id FROM seed_ids WHERE k = 'subject')),
       ((SELECT id FROM seed_ids WHERE k = 'subject'), (SELECT id FROM seed_ids WHERE k = 'blocked'));
INSERT INTO public.reports (reporter_id, reason, details, status, content_type, content_id)
VALUES ((SELECT id FROM seed_ids WHERE k = 'reporter'), 'spam', 'VERIFY report', 'pending', 'profile',
        (SELECT id FROM seed_ids WHERE k = 'subject'));

-- A restore logged by admin-profiles (its row id goes on the notice).
INSERT INTO public.admin_action_log (id, admin_user_id, action_type, target_user_id, reason, result, metadata)
VALUES ((SELECT id FROM seed_ids WHERE k = 'log_restore'), (SELECT id FROM seed_ids WHERE k = 'admin'),
        'account_status_change', (SELECT id FROM seed_ids WHERE k = 'subject'), 'VERIFY appeal', 'success',
        '{"old_status": "suspended", "new_status": "active"}'::jsonb);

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

-- The admin sends the two notices the console sends.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('notice_w1', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''account_warning'', ''A warning about your account'', ''VERIFY'', %L::jsonb)) s',
  (SELECT id FROM seed_ids WHERE k = 'subject'),
  jsonb_build_object('violationType', 'spam', 'warningId', (SELECT id FROM seed_ids WHERE k = 'w1'))));
SELECT pg_temp.try('notice_restore', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''account_restored'', ''Your account is active again'', ''VERIFY'', %L::jsonb)) s',
  (SELECT id FROM seed_ids WHERE k = 'subject'),
  jsonb_build_object('accountStatus', 'active', 'noticeRef', (SELECT id FROM seed_ids WHERE k = 'log_restore'))));
RESET ROLE;

-- w1's push went out and the phone accepted it (what process-notification
-- and the receipt checker write).
UPDATE public.notifications_outbox SET status = 'sent'
 WHERE data ->> 'warningId' = (SELECT id FROM seed_ids WHERE k = 'w1')::text;
INSERT INTO public.push_receipt_tickets (ticket_id, outbox_id, user_id, notification_type, token, status, resolved_at)
SELECT 'VERIFY-' || o.id, o.id, (SELECT id FROM seed_ids WHERE k = 'subject'), 'account_warning', 'ExponentPushToken[VERIFY]', 'ok', now()
  FROM public.notifications_outbox o WHERE o.data ->> 'warningId' = (SELECT id FROM seed_ids WHERE k = 'w1')::text;

-- ── 2. Negative controls: anon and a signed-in non-admin ─────────────────
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT pg_temp.try('anon_overview', format('SELECT public.admin_user_overview(%L)', (SELECT id FROM seed_ids WHERE k = 'subject')));
SELECT pg_temp.try('anon_people', 'SELECT public.admin_people()');
SELECT pg_temp.try('anon_restored', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''account_restored'', ''t'', ''b'', NULL)) s',
  (SELECT id FROM seed_ids WHERE k = 'subject')));
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('reporter');
SELECT pg_temp.try('user_overview', format('SELECT public.admin_user_overview(%L)', (SELECT id FROM seed_ids WHERE k = 'subject')));
SELECT pg_temp.try('user_overview_self', format('SELECT public.admin_user_overview(%L)', (SELECT id FROM seed_ids WHERE k = 'reporter')));
SELECT pg_temp.try('user_people', 'SELECT public.admin_people()');
SELECT pg_temp.try('user_restored', format(
  'SELECT ''{}''::jsonb FROM (SELECT public.send_system_notification(%L, ''account_restored'', ''t'', ''b'', NULL)) s',
  (SELECT id FROM seed_ids WHERE k = 'subject')));
SELECT pg_temp.try('user_notice_delivery', format(
  'SELECT public.fn_admin_notice_delivery(%L, ''account_warning'', ''x'', now())', (SELECT id FROM seed_ids WHERE k = 'subject')));
RESET ROLE;

-- ── 3. People-list fixtures ───────────────────────────────────────────────
-- "helpers, active in 30 days, ID verified" must return exactly pa among the
-- real (external) people, and never the deleted pe or the internal pf.
--   pa  helper, active 5d,  ID verified (Stripe Identity)   -> IN
--   pb  helper, active 40d, ID verified                     -> out: not active
--   pc  helper, active 5d,  no ID check                     -> out: ID
--   pd  poster only, active 5d, ID verified (legacy review) -> out: not a helper
--   pe  helper, active 5d,  verified, DELETED               -> only under "deleted"/"all"
--   pf  helper, active 5d,  verified, INTERNAL              -> only under "internal"/"all"
SET LOCAL session_replication_role = replica;
UPDATE public.profiles p SET
  username = 'verifyppl_' || s.k,
  is_internal = (s.k = 'pf'),
  deleted_at = CASE WHEN s.k = 'pe' THEN now() END,
  last_session_at = now() - CASE WHEN s.k = 'pb' THEN interval '40 days' ELSE interval '5 days' END,
  stripe_identity_status = CASE WHEN s.k = 'pc' THEN 'unstarted' WHEN s.k = 'pd' THEN 'unstarted' ELSE 'verified' END,
  id_verification_status = CASE WHEN s.k = 'pd' THEN 'verified' ELSE 'unverified' END
  FROM seed_ids s WHERE s.id = p.id AND s.k IN ('pa', 'pb', 'pc', 'pd', 'pe', 'pf');
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_list'), d.id, d.id, 'VERIFY people list', 'verify', 20, 'open', now(), true, 'at_accept'
  FROM seed_ids d WHERE d.k = 'pd';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_list'), (SELECT id FROM seed_ids WHERE k = 'pd'), h.id, 'pending', now()
  FROM seed_ids h WHERE h.k IN ('pa', 'pb', 'pc', 'pe', 'pf');
SET LOCAL session_replication_role = origin;

-- ── Admin reads ───────────────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('overview', format('SELECT public.admin_user_overview(%L)', (SELECT id FROM seed_ids WHERE k = 'subject')));
SELECT pg_temp.try('overview_missing', format('SELECT public.admin_user_overview(%L)', gen_random_uuid()));
SELECT pg_temp.try('list_external', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_role => ''helpers'', p_active_days => 30, p_id_state => ''verified'')');
SELECT pg_temp.try('list_all', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_role => ''helpers'', p_active_days => 30, p_id_state => ''verified'', p_class => ''all'')');
SELECT pg_temp.try('list_internal', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_role => ''helpers'', p_active_days => 30, p_id_state => ''verified'', p_class => ''internal'')');
SELECT pg_temp.try('list_deleted', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_class => ''deleted'')');
SELECT pg_temp.try('list_posters', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_role => ''posters'')');
SELECT pg_temp.try('list_sorted', 'SELECT public.admin_people(p_search => ''verifyppl_'', p_class => ''all'')');
SELECT pg_temp.try('list_bad_filter', 'SELECT public.admin_people(p_role => ''everyone'')');
RESET ROLE;

-- ── Asserts ───────────────────────────────────────────────────────────────
DO $$
DECLARE
  r        record;
  v        jsonb;
  w        jsonb;
  v_sub    uuid := (SELECT id FROM seed_ids WHERE k = 'subject');
  v_n      numeric;
  v_sum    numeric;
  v_names  text;
BEGIN
  -- 1. Gates.
  FOR r IN SELECT * FROM results WHERE k LIKE 'anon\_%' LOOP
    IF r.code <> '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  RAISE NOTICE 'PASS 1 anon refused (42501): admin_user_overview, admin_people, send_system_notification(account_restored)';

  FOR r IN SELECT * FROM results WHERE k LIKE 'user\_%' LOOP
    IF r.code <> '42501' THEN RAISE EXCEPTION 'FAIL %: expected 42501, got % %', r.k, r.code, r.err; END IF;
  END LOOP;
  RAISE NOTICE 'PASS 2 non-admin refused (42501): overview of someone else AND of themselves, admin_people, account_restored, fn_admin_notice_delivery';

  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('admin_user_overview', 'admin_people', 'fn_admin_notice_delivery')
              AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR NOT p.prosecdef
                   OR NOT ('search_path=public, pg_temp' = ANY (COALESCE(p.proconfig, '{}'))))) THEN
    RAISE EXCEPTION 'FAIL catalog: a new function has anon EXECUTE, is not SECURITY DEFINER, or has no pinned search_path';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('admin_user_overview', 'admin_people')
              AND p.prosrc NOT LIKE '%PERFORM public.admin_assert_role();%') THEN
    RAISE EXCEPTION 'FAIL catalog: an admin RPC does not call admin_assert_role() first';
  END IF;
  RAISE NOTICE 'PASS 3 catalog: SECURITY DEFINER, search_path pinned, no anon EXECUTE, admin_assert_role() first';

  -- 2. The subject's page.
  SELECT res INTO v FROM results WHERE k = 'overview';
  IF v IS NULL THEN RAISE EXCEPTION 'FAIL overview: %', (SELECT err FROM results WHERE k = 'overview'); END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(v) e WHERE jsonb_typeof(e.value) = 'object' AND e.value ? 'unavailable') THEN
    RAISE EXCEPTION 'FAIL overview: a section is unavailable: %',
      (SELECT jsonb_object_agg(e.key, e.value -> 'error') FROM jsonb_each(v) e
        WHERE jsonb_typeof(e.value) = 'object' AND e.value ? 'unavailable');
  END IF;

  -- Warnings: both, with their delivery outcome.
  IF jsonb_array_length(v -> 'trust' -> 'warnings') <> (SELECT count(*) FROM public.admin_warnings WHERE user_id = v_sub) THEN
    RAISE EXCEPTION 'FAIL warnings count: page % vs table %', jsonb_array_length(v -> 'trust' -> 'warnings'),
      (SELECT count(*) FROM public.admin_warnings WHERE user_id = v_sub);
  END IF;
  SELECT x INTO w FROM jsonb_array_elements(v -> 'trust' -> 'warnings') x WHERE x ->> 'id' = (SELECT id FROM seed_ids WHERE k = 'w1')::text;
  IF w IS NULL OR w -> 'delivery' ->> 'state' <> 'sent' OR w -> 'delivery' ->> 'push_receipt' <> 'ok' THEN
    RAISE EXCEPTION 'FAIL w1 delivery: %', w;
  END IF;
  SELECT x INTO w FROM jsonb_array_elements(v -> 'trust' -> 'warnings') x WHERE x ->> 'id' = (SELECT id FROM seed_ids WHERE k = 'w2')::text;
  IF w IS NULL OR w -> 'delivery' ->> 'state' <> 'missing' THEN
    RAISE EXCEPTION 'FAIL w2 delivery: %', w;
  END IF;
  RAISE NOTICE 'PASS 4 warnings: % shown (= admin_warnings rows); w1 delivery sent + push receipt ok; w2 delivery missing (not sent)',
    jsonb_array_length(v -> 'trust' -> 'warnings');

  -- Blocks both ways, the report.
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'trust' -> 'blocks' -> 'of_them') x
                  WHERE x ->> 'user_id' = (SELECT id FROM seed_ids WHERE k = 'blocker')::text)
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'trust' -> 'blocks' -> 'by_them') x
                  WHERE x ->> 'user_id' = (SELECT id FROM seed_ids WHERE k = 'blocked')::text)
     OR jsonb_array_length(v -> 'trust' -> 'blocks' -> 'of_them') <> (SELECT count(*) FROM public.blocked_users WHERE blocked_id = v_sub)
     OR jsonb_array_length(v -> 'trust' -> 'blocks' -> 'by_them') <> (SELECT count(*) FROM public.blocked_users WHERE blocker_id = v_sub) THEN
    RAISE EXCEPTION 'FAIL blocks: %', v -> 'trust' -> 'blocks';
  END IF;
  IF (v -> 'trust' -> 'reports_against' ->> 'total')::int
       <> (SELECT count(*) FROM public.reports WHERE content_type = 'profile' AND content_id = v_sub)
            + (SELECT count(*) FROM public.reports rp WHERE rp.content_type = 'bounty'
                  AND rp.content_id IN (SELECT id FROM public.bounties WHERE poster_id = v_sub))
            + (SELECT count(*) FROM public.reports rp WHERE rp.content_type = 'message'
                  AND rp.content_id IN (SELECT id FROM public.messages WHERE sender_id = v_sub))
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'trust' -> 'reports_against' -> 'recent') x
                     WHERE x ->> 'details' = 'VERIFY report' AND x ->> 'about' = 'profile') THEN
    RAISE EXCEPTION 'FAIL report: %', v -> 'trust' -> 'reports_against';
  END IF;
  RAISE NOTICE 'PASS 5 blocks: % of them + % by them (= blocked_users rows both ways); reports against: % incl. the seeded profile report',
    jsonb_array_length(v -> 'trust' -> 'blocks' -> 'of_them'), jsonb_array_length(v -> 'trust' -> 'blocks' -> 'by_them'),
    v -> 'trust' -> 'reports_against' ->> 'total';

  -- The restore notice is tied to its log row.
  SELECT x INTO w FROM jsonb_array_elements(v -> 'trust' -> 'admin_actions' -> 'recent') x
   WHERE x ->> 'id' = (SELECT id FROM seed_ids WHERE k = 'log_restore')::text;
  IF w IS NULL OR w -> 'delivery' ->> 'state' <> 'queued' OR w -> 'delivery' ->> 'notification_id' IS NULL THEN
    RAISE EXCEPTION 'FAIL restore delivery: %', w;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.user_id = v_sub AND n.type = 'account_restored' AND n.category = 'security') THEN
    RAISE EXCEPTION 'FAIL account_restored notification row (category security)';
  END IF;
  RAISE NOTICE 'PASS 6 restore: account_restored accepted from an admin (bell row, category security); its admin action shows delivery %',
    w -> 'delivery' ->> 'state';

  -- Earnings = the sum of their releases.
  SELECT sum((x ->> 'net')::numeric) INTO v_sum FROM jsonb_array_elements(v -> 'earnings' -> 'releases') x;
  v_n := (v -> 'earnings' ->> 'total')::numeric;
  IF v_n IS DISTINCT FROM v_sum
     OR v_n IS DISTINCT FROM (SELECT total_earned FROM public.admin_user_stats(ARRAY[v_sub]))
     OR v_n IS DISTINCT FROM (SELECT sum(abs(t.amount)) FROM public.wallet_transactions t
                                JOIN public.bounties b ON b.id = t.bounty_id
                               WHERE b.accepted_by = v_sub AND t.type = 'release' AND t.status = 'completed')
                           + COALESCE((SELECT sum(bp.amount - bp.platform_fee_amount) FROM public.bounty_payments bp
                                         JOIN public.bounties b ON b.id = bp.bounty_id
                                        WHERE b.accepted_by = v_sub AND bp.stripe_transfer_id IS NOT NULL
                                          AND bp.status IN ('release_pending', 'released')
                                          AND NOT EXISTS (SELECT 1 FROM public.wallet_transactions t2
                                                           WHERE t2.bounty_id = bp.bounty_id AND t2.type = 'release'
                                                             AND t2.status = 'completed')), 0)
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'earnings' -> 'releases') x
                     WHERE x ->> 'bounty_id' = (SELECT id FROM seed_ids WHERE k = 'b_done2')::text
                       AND (x ->> 'net')::numeric = 36.80 AND (x ->> 'fee')::numeric = 3.20) THEN
    RAISE EXCEPTION 'FAIL earnings: total % / sum of rows % / admin_user_stats % / %', v_n, v_sum,
      (SELECT total_earned FROM public.admin_user_stats(ARRAY[v_sub])), v -> 'earnings';
  END IF;
  RAISE NOTICE 'PASS 7 earnings $% = sum of % release rows = admin_user_stats = direct ledger sum (incl. seeded $23.00 + $36.80)',
    v_n, v -> 'earnings' ->> 'count';

  -- As helper counts equal the tables.
  IF (v -> 'helper' -> 'hires' ->> 'total')::int <> (SELECT count(*) FROM public.bounties WHERE accepted_by = v_sub)
     OR (v -> 'helper' -> 'offers' ->> 'total')::int <> (SELECT count(*) FROM public.bounty_requests WHERE hunter_id = v_sub)
     OR (v -> 'person' -> 'roles' ->> 'helper')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL helper counts: %', v -> 'helper';
  END IF;
  RAISE NOTICE 'PASS 8 as helper: % hires, % offers (= bounties.accepted_by / bounty_requests.hunter_id)',
    v -> 'helper' -> 'hires' ->> 'total', v -> 'helper' -> 'offers' ->> 'total';

  SELECT res INTO w FROM results WHERE k = 'overview_missing';
  IF w ->> 'found' <> 'false' THEN RAISE EXCEPTION 'FAIL overview_missing: %', w; END IF;
  RAISE NOTICE 'PASS 9 an unknown id answers found=false, not an error';

  -- 3. People list.
  SELECT string_agg(x ->> 'username', ',' ORDER BY x ->> 'username') INTO v_names
    FROM results, jsonb_array_elements(res -> 'items') x WHERE k = 'list_external';
  IF v_names IS DISTINCT FROM 'verifyppl_pa' OR (SELECT (res ->> 'total')::int FROM results WHERE k = 'list_external') <> 1 THEN
    RAISE EXCEPTION 'FAIL list_external (helpers, active 30d, ID verified): got %', v_names;
  END IF;
  RAISE NOTICE 'PASS 10 helpers + active 30 days + ID verified (external default) = {%}', v_names;

  SELECT string_agg(x ->> 'username', ',' ORDER BY x ->> 'username') INTO v_names
    FROM results, jsonb_array_elements(res -> 'items') x WHERE k = 'list_all';
  IF v_names IS DISTINCT FROM 'verifyppl_pa,verifyppl_pe,verifyppl_pf' THEN RAISE EXCEPTION 'FAIL list_all: %', v_names; END IF;
  SELECT string_agg(x ->> 'username', ',') INTO v_names FROM results, jsonb_array_elements(res -> 'items') x WHERE k = 'list_internal';
  IF v_names IS DISTINCT FROM 'verifyppl_pf' THEN RAISE EXCEPTION 'FAIL list_internal: %', v_names; END IF;
  SELECT string_agg(x ->> 'username', ',') INTO v_names FROM results, jsonb_array_elements(res -> 'items') x WHERE k = 'list_deleted';
  IF v_names IS DISTINCT FROM 'verifyppl_pe' THEN RAISE EXCEPTION 'FAIL list_deleted: %', v_names; END IF;
  SELECT string_agg(x ->> 'username', ',') INTO v_names FROM results, jsonb_array_elements(res -> 'items') x WHERE k = 'list_posters';
  IF v_names IS DISTINCT FROM 'verifyppl_pd' THEN RAISE EXCEPTION 'FAIL list_posters: %', v_names; END IF;
  RAISE NOTICE 'PASS 11 classes kept apart: all={pa,pe,pf}, internal={pf}, deleted={pe}; posters={pd}';

  -- Sorted by last active: pb (40 days) comes last.
  SELECT x ->> 'username' INTO v_names FROM results, jsonb_array_elements(res -> 'items') WITH ORDINALITY AS t(x, i)
   WHERE k = 'list_sorted' ORDER BY i DESC LIMIT 1;
  IF v_names IS DISTINCT FROM 'verifyppl_pb' THEN RAISE EXCEPTION 'FAIL sort by last active: last is %', v_names; END IF;
  IF (SELECT code FROM results WHERE k = 'list_bad_filter') <> '22023' THEN
    RAISE EXCEPTION 'FAIL bad filter should raise 22023: %', (SELECT err FROM results WHERE k = 'list_bad_filter');
  END IF;
  RAISE NOTICE 'PASS 12 sorted by last active (least recent last); an unknown filter value is refused (22023)';
END $$;

ROLLBACK;
