-- Staging verification for 20261211200100 (bounty_payments admin SELECT) and
-- 20261211200200 (admin_money_* reads). FIN-12 / FIN-14 / FIN-15 / FIN-08.
--
-- One transaction, ROLLED BACK at the end. Run as postgres on STAGING only:
--   node stg.cjs -f scripts/sql/verify-admin-money-staging.sql
--
-- Fixtures are looked up, not hard-coded: the first admin in auth.users, and
-- the internal QA accounts shoal_poster_05 (poster), e2e_withdrawal_test
-- (helper) and shoal_poster_10 (a non-admin with no card payments).

BEGIN;
CREATE TEMP TABLE _fx ON COMMIT DROP AS
SELECT 'admin'::text AS k,
       (SELECT u.id FROM auth.users u
         WHERE u.raw_app_meta_data ->> 'role' = 'admin' AND u.deleted_at IS NULL
         ORDER BY u.created_at LIMIT 1) AS id
UNION ALL SELECT 'poster', (SELECT p.id FROM public.profiles p WHERE p.username = 'shoal_poster_05')
UNION ALL SELECT 'helper', (SELECT p.id FROM public.profiles p WHERE p.username = 'e2e_withdrawal_test')
UNION ALL SELECT 'user',   (SELECT p.id FROM public.profiles p WHERE p.username = 'shoal_poster_10');
GRANT SELECT ON _fx TO anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM _fx WHERE id IS NULL) THEN
    RAISE EXCEPTION 'fixture missing on this project: %', (SELECT string_agg(k, ',') FROM _fx WHERE id IS NULL);
  END IF;
END $$;
CREATE TEMP TABLE _chk (n serial, name text, ok boolean, detail text) ON COMMIT DROP;
GRANT ALL ON _chk TO anon, authenticated;
GRANT USAGE ON SEQUENCE _chk_n_seq TO anon, authenticated;
CREATE TEMP TABLE _ctx ON COMMIT DROP AS SELECT count(*)::int AS bp_total FROM public.bounty_payments;
GRANT SELECT ON _ctx TO anon, authenticated;

-- ── as admin ───────────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims',
  (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'app_metadata', jsonb_build_object('role', 'admin'), 'aal', 'aal2')::text FROM _fx WHERE k = 'admin'), true);

INSERT INTO _chk (name, ok, detail)
SELECT 'held(' || c || ') = admin_overview held = summary held',
       COALESCE((SELECT sum(held) FROM public.admin_money_held(c)), 0)
         = COALESCE((public.admin_overview(now() - interval '30 days', now(), c) -> 'metrics' -> 'held' ->> 'value')::numeric, -1)
       AND COALESCE((SELECT sum(held) FROM public.admin_money_held(c)), 0)
         = (public.admin_money_summary(c) -> 'held' ->> 'total')::numeric,
       COALESCE((SELECT sum(held) FROM public.admin_money_held(c)), 0)::text
  FROM unnest(ARRAY['external', 'internal', 'unknown', 'all']) c;

INSERT INTO _chk (name, ok, detail)
SELECT 'one held row per bounty with a hold reason',
       (SELECT count(*) FROM public.admin_money_held('all'))
         = (SELECT count(*) FROM public.bounties b WHERE public.fn_bounty_unsettled_escrow_reason(b.id) IS NOT NULL),
       (SELECT count(*) FROM public.admin_money_held('all'))::text;

INSERT INTO _chk (name, ok, detail)
SELECT 'refund-decision rows are labels only (ended jobs, refund_pending, reversed)',
       bool_and(needs_refund_decision = (refund_decision_reason IS NOT NULL)), count(*) FILTER (WHERE needs_refund_decision)::text
  FROM public.admin_money_held('all');

INSERT INTO _chk (name, ok, detail)
SELECT 'releases: fee + net = gross on every row with a fee',
       bool_and(abs(fee + net - gross) < 0.005), count(*)::text
  FROM public.admin_money_releases('all', 1000) WHERE fee IS NOT NULL AND gross IS NOT NULL AND net IS NOT NULL;

-- The $10 release made through the current wallet code on 2026-12-11 (if still there).
INSERT INTO _chk (name, ok, detail)
SELECT '$10 release shows $9.20 released, $0.80 fee, 8%',
       COALESCE(bool_and(gross = 10 AND net = 9.20 AND fee = 0.80 AND fee_rate = 0.08 AND fee_expected AND release_verified), true),
       COALESCE(string_agg(gross || '/' || net || '/' || fee || '/' || fee_rate, ','), 'test release not present (skipped)')
  FROM public.admin_money_releases('all', 1000) WHERE bounty_id = 'f1050000-0000-4000-8000-0000000000a1';

INSERT INTO _chk (name, ok, detail)
SELECT 'payout actions match admin-withdrawals eligibility',
       bool_and(can_force_retry = (status = 'failed')
            AND can_mark_settled = (status IN ('pending', 'failed'))
            AND can_reverse_transfer = (status = 'manually_paid' AND stripe_transfer_id IS NOT NULL)),
       count(*)::text
  FROM public.admin_money_payouts('all', 1000);

INSERT INTO _chk (name, ok, detail)
SELECT 'summary parts all answer ok', (s -> 'liquidity' ->> 'ok')::boolean AND (s -> 'fee' ->> 'ok')::boolean AND (s -> 'held' ->> 'ok')::boolean,
       COALESCE(s -> 'liquidity' ->> 'stripe_error', 'stripe snapshot present')
  FROM (SELECT public.admin_money_summary('all', 20) s) x;

DO $$ BEGIN
  PERFORM public.admin_money_held('everyone');
  INSERT INTO _chk (name, ok, detail) VALUES ('bad class refused with 22023 for an admin', false, 'ran');
EXCEPTION WHEN invalid_parameter_value THEN
  INSERT INTO _chk (name, ok, detail) VALUES ('bad class refused with 22023 for an admin', true, SQLSTATE);
END $$;

SET LOCAL ROLE authenticated;
INSERT INTO _chk (name, ok, detail)
SELECT 'policy: admin reads every bounty_payments row', count(*) = (SELECT bp_total FROM _ctx), count(*)::text
  FROM public.bounty_payments;
RESET ROLE;

-- Guard regression: admin_set_bounty_status still refuses while escrow is held.
SET LOCAL session_replication_role = replica;
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, is_test)
VALUES ('f1050000-0000-4000-8000-0000000000c1', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'poster'),
        'money verify guard', 'rolled back', 10, 'open', true);
INSERT INTO public.wallet_transactions (type, amount, bounty_id, status, user_id)
VALUES ('escrow', -10, 'f1050000-0000-4000-8000-0000000000c1', 'completed', (SELECT id FROM _fx WHERE k = 'poster'));
SET LOCAL session_replication_role = origin;
DO $$ BEGIN
  PERFORM public.admin_set_bounty_status('f1050000-0000-4000-8000-0000000000c1', 'cancelled', 'verify');
  INSERT INTO _chk (name, ok, detail) VALUES ('admin_set_bounty_status still raises 55000 while escrow is held', false, 'status changed');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO _chk (name, ok, detail) VALUES ('admin_set_bounty_status still raises 55000 while escrow is held', SQLSTATE = '55000', SQLSTATE);
END $$;

-- ── non-admin who owns a card payment ──────────────────────────────────
SELECT set_config('request.jwt.claims',
  (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'app_metadata', '{}'::jsonb)::text FROM _fx WHERE k = 'poster'), true);
SET LOCAL ROLE authenticated;
INSERT INTO _chk (name, ok, detail)
SELECT 'non-admin participant: only their own bounty_payments rows',
       count(*) >= 1 AND bool_and(poster_id = auth.uid() OR hunter_id = auth.uid()) AND count(*) < (SELECT bp_total FROM _ctx),
       count(*)::text || ' of ' || (SELECT bp_total FROM _ctx)
  FROM public.bounty_payments;
RESET ROLE;

-- ── non-admin with no card payments ────────────────────────────────────
SELECT set_config('request.jwt.claims',
  (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'app_metadata', '{}'::jsonb)::text FROM _fx WHERE k = 'user'), true);
SET LOCAL ROLE authenticated;
INSERT INTO _chk (name, ok, detail)
SELECT 'non-admin: cannot read others'' bounty_payments rows', count(*) = 0, count(*)::text
  FROM public.bounty_payments WHERE poster_id <> auth.uid() AND hunter_id IS DISTINCT FROM auth.uid();
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['admin_money_held(''all'')', 'admin_money_releases(''all'', 5)', 'admin_money_payouts(''all'', 5)',
                           'admin_money_funding(''all'', 5)', 'admin_money_disputes(''all'', 5)', 'admin_money_summary(''all'', 5)'] LOOP
    BEGIN
      EXECUTE 'SELECT public.' || f;
      INSERT INTO _chk (name, ok, detail) VALUES ('non-admin refused: ' || f, false, 'ran');
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO _chk (name, ok, detail) VALUES ('non-admin refused: ' || f, SQLSTATE = '42501', SQLSTATE);
    END;
  END LOOP;
END $$;
RESET ROLE;

-- ── anon ───────────────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
INSERT INTO _chk (name, ok, detail)
SELECT 'anon: no bounty_payments rows', count(*) = 0, count(*)::text FROM public.bounty_payments;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['admin_money_held(''all'')', 'admin_money_summary(''all'', 5)'] LOOP
    BEGIN
      EXECUTE 'SELECT public.' || f;
      INSERT INTO _chk (name, ok, detail) VALUES ('anon refused: ' || f, false, 'ran');
    EXCEPTION WHEN insufficient_privilege THEN
      INSERT INTO _chk (name, ok, detail) VALUES ('anon refused: ' || f, true, SQLSTATE);
    END;
  END LOOP;
END $$;
RESET ROLE;

-- ── catalog ────────────────────────────────────────────────────────────
INSERT INTO _chk (name, ok, detail)
SELECT 'catalog: ' || p.proname || ' definer, search_path pinned, gate first, no anon EXECUTE',
       p.prosecdef
       AND p.proconfig::text LIKE '%search_path=public, pg_temp%'
       AND pg_get_functiondef(p.oid) ~ 'BEGIN\s+PERFORM public\.admin_assert_role\(\);'
       AND NOT has_function_privilege('anon', p.oid, 'execute'),
       p.proconfig::text
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND p.proname LIKE 'admin_money_%';
INSERT INTO _chk (name, ok, detail)
SELECT 'catalog: internal helpers not callable by anon/authenticated',
       bool_and(NOT has_function_privilege('anon', p.oid, 'execute') AND NOT has_function_privilege('authenticated', p.oid, 'execute')),
       string_agg(p.proname, ',')
  FROM pg_proc p WHERE p.proname IN ('fn_admin_money_class', 'fn_admin_user_class', 'fn_admin_num', 'fn_bounty_release_proof');
INSERT INTO _chk (name, ok, detail)
SELECT 'policy: bounty_payments_select_admin is SELECT-only, uses is_admin()',
       cmd = 'SELECT' AND qual LIKE '%is_admin()%', cmd || ' ' || qual
  FROM pg_policies WHERE tablename = 'bounty_payments' AND policyname = 'bounty_payments_select_admin';

SELECT n, ok, name, detail FROM _chk ORDER BY n;
DO $$ BEGIN
  RAISE NOTICE 'Money verify: % of % checks passed', (SELECT count(*) FROM _chk WHERE ok), (SELECT count(*) FROM _chk);
END $$;
ROLLBACK;
