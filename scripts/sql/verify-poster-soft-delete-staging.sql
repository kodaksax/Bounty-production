-- STAGING ONLY. Acceptance check for poster soft delete (OPS-08, decision 9):
--   20261211170000_bounty_soft_delete_guard
--   20261211170100_bounty_delete_closes_offers
--
-- Seeds disposable rows owned by INTERNAL accounts inside ONE transaction,
-- asserts, and ROLLS BACK (there is no COMMIT in this file). Every check
-- RAISEs on failure and prints a PASS notice on success. Nothing moves money:
-- the "held" wallet escrow and the Stripe payment row are seeded rows that
-- are rolled back, and no Stripe call is made. Outbox and notification rows
-- are rolled back too, so nothing is pushed or emailed.
--
-- Run as postgres against the staging pooler:
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-poster-soft-delete-staging.sql
--
-- Callers are simulated the way PostgREST does it: SET LOCAL ROLE plus
-- request.jwt.claims.

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE results (k text PRIMARY KEY, res jsonb, err text, code text) ON COMMIT DROP;
GRANT SELECT ON seed_ids TO authenticated, anon, service_role;
GRANT SELECT, INSERT ON results TO authenticated, anon, service_role;

-- People: four internal, active, non-admin accounts and the staging admin.
INSERT INTO seed_ids
SELECT (ARRAY['poster', 'helper1', 'helper2', 'other'])[row_number() OVER (ORDER BY p.created_at)], p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.is_internal AND p.deleted_at IS NULL AND p.account_status = 'active'
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
 ORDER BY p.created_at LIMIT 4;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u JOIN public.profiles p ON p.id = u.id
 WHERE u.raw_app_meta_data->>'role' = 'admin' AND u.deleted_at IS NULL ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids VALUES
  ('b_two', gen_random_uuid()),      -- open, 2 pending offers: the acceptance case
  ('b_held', gen_random_uuid()),     -- open, v1 escrow held
  ('b_refund', gen_random_uuid()),   -- open, v2 payment refund_pending
  ('b_hired', gen_random_uuid()),    -- in_progress, helper hired, no money
  ('b_svc', gen_random_uuid()),      -- service_role may still hard-delete
  ('r1', gen_random_uuid()), ('r2', gen_random_uuid());

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k IN ('poster', 'helper1', 'helper2', 'other', 'admin')) <> 5 THEN
    RAISE EXCEPTION 'SETUP: need 4 internal non-admin accounts and an admin with a profile on staging';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'admin_security_config')
     AND (SELECT COALESCE(require_aal2, false) FROM public.admin_security_config WHERE singleton) THEN
    RAISE EXCEPTION 'SETUP: admin_security_config.require_aal2 is on; add aal=aal2 to the admin claims below';
  END IF;
END $$;

-- ── Seeds (as postgres, insert triggers off so no "new job nearby" fan-out) ──
SET LOCAL session_replication_role = replica;
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, is_for_honor, status, is_test,
                             payment_architecture_version, accepted_by, created_at)
SELECT s.id, p.id, p.id, t.title, 'verify soft delete', t.amount, t.honor, t.status::bounty_status_enum, true,
       t.arch, CASE WHEN t.k = 'b_hired' THEN (SELECT id FROM seed_ids WHERE k = 'helper1') END,
       now() - interval '1 day'
  FROM seed_ids p
  JOIN (VALUES ('b_two',    'VERIFY two offers',  0::numeric,  true,  'open',        1),
               ('b_held',   'VERIFY held money',  10::numeric, false, 'open',        1),
               ('b_refund', 'VERIFY refund sent', 10::numeric, false, 'open',        2),
               ('b_hired',  'VERIFY hired',       0::numeric,  true,  'in_progress', 1),
               ('b_svc',    'VERIFY service',     0::numeric,  true,  'open',        1)) t(k, title, amount, honor, status, arch) ON true
  JOIN seed_ids s ON s.k = t.k
 WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (id, bounty_id, poster_id, hunter_id, status, created_at)
SELECT r.id, (SELECT id FROM seed_ids WHERE k = 'b_two'), (SELECT id FROM seed_ids WHERE k = 'poster'),
       (SELECT id FROM seed_ids WHERE k = h.helper), 'pending', now() - interval '2 hours'
  FROM (VALUES ('r1', 'helper1'), ('r2', 'helper2')) h(rk, helper)
  JOIN seed_ids r ON r.k = h.rk;
INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'poster'), (SELECT id FROM seed_ids WHERE k = 'b_held'),
        'escrow', -10, 'VERIFY escrow (rolled back)', 'completed');
INSERT INTO public.bounty_payments (bounty_id, poster_id, amount, status)
VALUES ((SELECT id FROM seed_ids WHERE k = 'b_refund'), (SELECT id FROM seed_ids WHERE k = 'poster'), 1000, 'refund_pending');
SET LOCAL session_replication_role = origin;

-- ── Callers ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION pg_temp.as_user(p_k text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_id uuid := (SELECT id FROM seed_ids WHERE k = p_k);
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_id, 'role', 'authenticated', 'aal', 'aal1',
    'app_metadata', CASE WHEN p_k = 'admin' THEN jsonb_build_object('role', 'admin') ELSE '{}'::jsonb END)::text, true);
END $$;

-- Runs one statement; records its jsonb result, or its error and SQLSTATE.
CREATE OR REPLACE FUNCTION pg_temp.try(p_k text, p_sql text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  EXECUTE p_sql INTO v;
  INSERT INTO results VALUES (p_k, v, NULL, NULL);
EXCEPTION WHEN OTHERS THEN
  INSERT INTO results VALUES (p_k, NULL, SQLERRM, SQLSTATE);
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.try(text, text) TO authenticated, anon, service_role;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(text) TO authenticated, anon, service_role;

-- What PostgREST sends for supabase.from('bounties').update({status:'deleted'}).eq('id', X).select('id')
CREATE OR REPLACE FUNCTION pg_temp.soft_delete_sql(p_k text) RETURNS text LANGUAGE sql AS $$
  SELECT format('WITH u AS (UPDATE public.bounties SET status = ''deleted'' WHERE id = %L RETURNING id) SELECT to_jsonb(count(*)) FROM u',
                (SELECT id FROM seed_ids WHERE k = p_k));
$$;
-- ... and for .delete().eq('id', X).select('id') (every shipped build sends this first)
CREATE OR REPLACE FUNCTION pg_temp.hard_delete_sql(p_k text) RETURNS text LANGUAGE sql AS $$
  SELECT format('WITH d AS (DELETE FROM public.bounties WHERE id = %L RETURNING id) SELECT to_jsonb(count(*)) FROM d',
                (SELECT id FROM seed_ids WHERE k = p_k));
$$;
GRANT EXECUTE ON FUNCTION pg_temp.soft_delete_sql(text) TO authenticated, anon, service_role;
GRANT EXECUTE ON FUNCTION pg_temp.hard_delete_sql(text) TO authenticated, anon, service_role;

-- Negative controls: anon and a signed-in non-poster.
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT pg_temp.try('anon_update', pg_temp.soft_delete_sql('b_two'));
SELECT pg_temp.try('anon_delete', pg_temp.hard_delete_sql('b_two'));
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('other');
SELECT pg_temp.try('other_update', pg_temp.soft_delete_sql('b_two'));
SELECT pg_temp.try('other_delete', pg_temp.hard_delete_sql('b_two'));
RESET ROLE;

-- The poster, as a shipped build does it: DELETE first, then the 23503 fallback.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('poster');
SELECT pg_temp.try('poster_hard_delete', pg_temp.hard_delete_sql('b_two'));
SELECT pg_temp.try('poster_soft_delete', pg_temp.soft_delete_sql('b_two'));
-- Deleting again changes nothing and sends nothing.
SELECT pg_temp.try('poster_soft_delete_again', pg_temp.soft_delete_sql('b_two'));
-- A deleted job is final for the poster, and deleted_at is not theirs to write.
SELECT pg_temp.try('poster_reopen', format('UPDATE public.bounties SET status = ''open'' WHERE id = %L RETURNING to_jsonb(status)',
  (SELECT id FROM seed_ids WHERE k = 'b_two')));
SELECT pg_temp.try('poster_set_deleted_at', format(
  'WITH u AS (UPDATE public.bounties SET deleted_at = ''2000-01-01'' WHERE id = %L RETURNING deleted_at) SELECT to_jsonb(deleted_at) FROM u',
  (SELECT id FROM seed_ids WHERE k = 'b_two')));
-- Money held: refused, both the old path and the new one.
SELECT pg_temp.try('held_hard_delete', pg_temp.hard_delete_sql('b_held'));
SELECT pg_temp.try('held_soft_delete', pg_temp.soft_delete_sql('b_held'));
-- A Stripe refund already accepted: allowed (Cancel and refund deletes after it).
SELECT pg_temp.try('refund_pending_delete', pg_temp.soft_delete_sql('b_refund'));
-- Hired job: still the lifecycle guard's call (refused).
SELECT pg_temp.try('hired_delete', pg_temp.soft_delete_sql('b_hired'));
-- What a helper's app queries see (feed asks for status 'open').
SELECT pg_temp.as_user('helper1');
SELECT pg_temp.try('helper_feed', format('SELECT to_jsonb(count(*)) FROM public.bounties WHERE status = ''open'' AND id = %L',
  (SELECT id FROM seed_ids WHERE k = 'b_two')));
RESET ROLE;

-- Admin: sees the job, its offers and its history.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user('admin');
SELECT pg_temp.try('admin_case', format('SELECT public.admin_bounty_case(%L)', (SELECT id FROM seed_ids WHERE k = 'b_two')));
SELECT pg_temp.try('admin_delete_held', format('SELECT to_jsonb(public.admin_set_bounty_status(%L, ''deleted'', ''verify''))',
  (SELECT id FROM seed_ids WHERE k = 'b_held')));
RESET ROLE;

-- Server (postgres, no role): the held-money rule is not an app-only rule.
SELECT pg_temp.try('server_delete_held', pg_temp.soft_delete_sql('b_held'));

-- Server: service_role can still hard-delete.
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT pg_temp.try('service_hard_delete', pg_temp.hard_delete_sql('b_svc'));
RESET ROLE;

-- ── Assertions ────────────────────────────────────────────────────────────
DO $$
DECLARE
  b_two    uuid := (SELECT id FROM seed_ids WHERE k = 'b_two');
  b_held   uuid := (SELECT id FROM seed_ids WHERE k = 'b_held');
  b_refund uuid := (SELECT id FROM seed_ids WHERE k = 'b_refund');
  r record;
  n int;
  v text;
  v_case jsonb;
BEGIN
  -- 1. Negative controls change nothing.
  FOR r IN SELECT * FROM results WHERE k IN ('anon_update', 'anon_delete', 'other_update', 'other_delete') LOOP
    IF r.err IS NULL AND r.res = '0'::jsonb THEN CONTINUE; END IF;
    IF r.code = '42501' THEN CONTINUE; END IF; -- anon has no table grant on some setups
    RAISE EXCEPTION 'FAIL 1 %: res=% err=% code=%', r.k, r.res, r.err, r.code;
  END LOOP;
  RAISE NOTICE 'PASS 1  anon and a non-poster cannot delete or soft-delete (0 rows)';

  -- 2. A shipped build's DELETE is refused with 23503 and the row survives.
  SELECT * INTO r FROM results WHERE k = 'poster_hard_delete';
  IF r.code IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'FAIL 2: % %', r.code, r.err; END IF;
  RAISE NOTICE 'PASS 2  poster DELETE refused with 23503 (%)', r.err;

  -- 3. Its fallback soft-deletes: one row, status deleted, deleted_at stamped by the server.
  SELECT * INTO r FROM results WHERE k = 'poster_soft_delete';
  IF r.res IS DISTINCT FROM '1'::jsonb THEN RAISE EXCEPTION 'FAIL 3: % %', r.res, r.err; END IF;
  SELECT count(*) INTO n FROM public.bounties b WHERE b.id = b_two AND b.status = 'deleted' AND b.deleted_at = now();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 3: row not deleted/stamped'; END IF;
  RAISE NOTICE 'PASS 3  row kept with status deleted and deleted_at';

  -- 4. Both offers closed as poster_deleted.
  SELECT count(*) INTO n FROM public.bounty_requests WHERE bounty_id = b_two AND status = 'rejected' AND rejection_source = 'poster_deleted';
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL 4: % offers closed as poster_deleted', n; END IF;
  RAISE NOTICE 'PASS 4  both offers rejected, rejection_source poster_deleted';

  -- 5. Each helper got exactly one unread "removed" notice (held for the digest).
  FOR r IN SELECT k, id FROM seed_ids WHERE k IN ('helper1', 'helper2') LOOP
    SELECT count(*) INTO n FROM public.notifications nt
     WHERE nt.user_id = r.id AND nt.created_at = now() AND nt.read = false
       AND nt.data ->> 'bountyId' = b_two::text AND nt.data ->> 'reason' = 'poster_deleted'
       AND nt.body LIKE '% removed ''VERIFY two offers''. Your offer is closed. Nothing was charged to you.';
    IF n <> 1 THEN RAISE EXCEPTION 'FAIL 5: % has % removed notices', r.k, n; END IF;
    SELECT count(*) INTO n FROM public.hunter_closure_items h
     WHERE h.hunter_id = r.id AND h.bounty_id = b_two AND h.reason = 'poster_deleted';
    IF n <> 1 THEN RAISE EXCEPTION 'FAIL 5: % has % closure items', r.k, n; END IF;
  END LOOP;
  SELECT body INTO v FROM public.notifications WHERE user_id = (SELECT id FROM seed_ids WHERE k = 'helper1') AND created_at = now() LIMIT 1;
  RAISE NOTICE 'PASS 5  each helper: one unread notice + one digest item: "%"', v;

  -- 6. Deleting again: still 1 row matched (status unchanged), no extra notices.
  SELECT * INTO r FROM results WHERE k = 'poster_soft_delete_again';
  IF r.err IS NOT NULL THEN RAISE EXCEPTION 'FAIL 6: %', r.err; END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE created_at = now() AND data ->> 'bountyId' = b_two::text;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL 6: % notices after repeat delete', n; END IF;
  RAISE NOTICE 'PASS 6  repeat delete is a no-op (still 2 notices)';

  -- 7. Deleted is final for the poster; deleted_at not client-writable.
  SELECT * INTO r FROM results WHERE k = 'poster_reopen';
  IF r.code IS DISTINCT FROM '42501' OR r.err NOT LIKE 'bounty_deleted_is_final%' THEN RAISE EXCEPTION 'FAIL 7a: % %', r.code, r.err; END IF;
  SELECT * INTO r FROM results WHERE k = 'poster_set_deleted_at';
  IF r.err IS NOT NULL OR (r.res #>> '{}')::timestamptz <> now() THEN RAISE EXCEPTION 'FAIL 7b: % %', r.res, r.err; END IF;
  RAISE NOTICE 'PASS 7  poster cannot reopen (42501) or rewrite deleted_at (kept %)', r.res;

  -- 8. Held money: both paths refused, row untouched, nothing refunded.
  SELECT * INTO r FROM results WHERE k = 'held_hard_delete';
  IF r.code IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'FAIL 8a: % %', r.code, r.err; END IF;
  SELECT * INTO r FROM results WHERE k = 'held_soft_delete';
  IF r.code IS DISTINCT FROM '55000' OR r.err NOT LIKE 'bounty_delete_blocked_money_held: wallet_escrow_held%' THEN
    RAISE EXCEPTION 'FAIL 8b: % %', r.code, r.err;
  END IF;
  SELECT count(*) INTO n FROM public.bounties WHERE id = b_held AND status = 'open' AND deleted_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 8c: held bounty changed'; END IF;
  SELECT count(*) INTO n FROM public.wallet_transactions WHERE bounty_id = b_held;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 8d: % wallet rows (a refund was written?)', n; END IF;
  RAISE NOTICE 'PASS 8  held money: DELETE 23503, soft delete 55000 (%), row open, no refund row', r.err;

  -- 9. refund_pending is not blocking.
  SELECT * INTO r FROM results WHERE k = 'refund_pending_delete';
  IF r.res IS DISTINCT FROM '1'::jsonb THEN RAISE EXCEPTION 'FAIL 9: % %', r.res, r.err; END IF;
  RAISE NOTICE 'PASS 9  refund already accepted (refund_pending): delete allowed';

  -- 10. Hired job: lifecycle guard still refuses.
  SELECT * INTO r FROM results WHERE k = 'hired_delete';
  IF r.code IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'FAIL 10: % % %', r.res, r.code, r.err; END IF;
  RAISE NOTICE 'PASS 10 hired job: % (unchanged rule)', r.err;

  -- 11. Gone from the helper's feed query.
  SELECT * INTO r FROM results WHERE k = 'helper_feed';
  IF r.res IS DISTINCT FROM '0'::jsonb THEN RAISE EXCEPTION 'FAIL 11: % %', r.res, r.err; END IF;
  RAISE NOTICE 'PASS 11 not in the open feed';

  -- 12. Admin case file: the job, both closed offers, and a deleted event in its history.
  SELECT * INTO r FROM results WHERE k = 'admin_case';
  IF r.err IS NOT NULL THEN RAISE EXCEPTION 'FAIL 12: %', r.err; END IF;
  v_case := r.res;
  IF v_case::text NOT LIKE '%"deleted"%' THEN RAISE EXCEPTION 'FAIL 12: case does not show deleted: %', left(v_case::text, 400); END IF;
  SELECT count(*) INTO n FROM public.bounty_events e
   WHERE e.bounty_id = b_two AND e.occurred_at = now() AND e.metadata::text LIKE '%deleted%';
  IF n < 1 THEN RAISE EXCEPTION 'FAIL 12: no deleted event in bounty_events'; END IF;
  RAISE NOTICE 'PASS 12 admin_bounty_case returns the deleted job; % deleted event(s) in its history', n;

  -- 13. Nobody hides held money as deleted. admin_set_bounty_status never
  --     offers open -> deleted (22023, unchanged) and keeps its 55000; a
  --     direct server UPDATE meets the new 55000.
  SELECT * INTO r FROM results WHERE k = 'admin_delete_held';
  IF r.code IS NULL OR r.code NOT IN ('22023', '55000') THEN RAISE EXCEPTION 'FAIL 13a: % % %', r.res, r.code, r.err; END IF;
  RAISE NOTICE 'PASS 13a admin_set_bounty_status open -> deleted refused: % %', r.code, r.err;
  SELECT * INTO r FROM results WHERE k = 'server_delete_held';
  IF r.code IS DISTINCT FROM '55000' THEN RAISE EXCEPTION 'FAIL 13b: % % %', r.res, r.code, r.err; END IF;
  RAISE NOTICE 'PASS 13b server UPDATE to deleted on held money: 55000';

  -- 14. service_role can still hard-delete.
  SELECT * INTO r FROM results WHERE k = 'service_hard_delete';
  IF r.res IS DISTINCT FROM '1'::jsonb THEN RAISE EXCEPTION 'FAIL 14: % %', r.res, r.err; END IF;
  RAISE NOTICE 'PASS 14 service_role hard delete still works';
END $$;

SELECT k, res, code, left(err, 120) AS err FROM results ORDER BY k;

ROLLBACK;
