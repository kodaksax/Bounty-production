-- Staging verification for 20261211200000_release_proof.sql (FIN-05).
--
-- Seeds throwaway bounties in ONE transaction, checks every release-proof
-- case and the negative controls, then ROLLS BACK. Nothing is left behind.
-- Run as the postgres role (pooler / SQL editor) on STAGING only:
--   node stg.cjs -f scripts/sql/verify-release-proof-staging.sql
-- Each check is one output row; a failure also RAISEs at the end.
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
SET LOCAL session_replication_role = replica;  -- seed without the money triggers

CREATE TEMP TABLE _chk (n serial, name text, ok boolean, detail text) ON COMMIT DROP;
GRANT ALL ON _chk TO anon, authenticated;
GRANT USAGE ON SEQUENCE _chk_n_seq TO anon, authenticated;

-- b1 v1 completed + release row            -> wallet_release, verified
-- b2 v1 completed, escrow only             -> unproven (anomaly)
-- b3 v2 transfer id, no webhook confirmation -> NOT verified (API 200 only).
--    Seeded as 'captured' + transfer id: staging's bounty_payments_status_check
--    lacks 'release_pending' (prod has it; drift noted in the PR). Same rule.
-- b4 v2 released + transfer id             -> stripe_transfer, verified
-- b5 v2 failed + transfer id (reversed)    -> NOT verified, release_transfer_reversed
-- b6 v2 captured + stray wallet release row -> NOT verified (architecture rule)
-- b7 v3 released + transfer id             -> stripe_transfer, verified
-- b8 honor, completed                      -> no proof, no anomaly
INSERT INTO bounties (id, user_id, poster_id, title, description, amount, is_for_honor, status, accepted_by, is_test, completed_at)
SELECT ('f1050000-0000-4000-8000-00000000000' || i)::uuid,
       (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'poster'),
       'FIN-05 verify ' || i, 'rolled back', CASE WHEN i = 8 THEN 0 ELSE 10 END, i = 8,
       'completed', (SELECT id FROM _fx WHERE k = 'helper'), true, now()
  FROM generate_series(2, 8) i;
INSERT INTO bounties (id, user_id, poster_id, title, description, amount, status, accepted_by, is_test, completed_at)
VALUES ('f1050000-0000-4000-8000-000000000009', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'poster'),
        'FIN-05 verify 1', 'rolled back', 10, 'completed', (SELECT id FROM _fx WHERE k = 'helper'), true, now());

INSERT INTO wallet_transactions (type, amount, bounty_id, status, user_id, created_at, metadata) VALUES
  ('escrow',  -10.00, 'f1050000-0000-4000-8000-000000000009', 'completed', (SELECT id FROM _fx WHERE k = 'poster'), now() - interval '2 hours', '{}'),
  ('release',   9.20, 'f1050000-0000-4000-8000-000000000009', 'completed', (SELECT id FROM _fx WHERE k = 'helper'), now() - interval '1 hour', '{"platform_fee": 0.80}'),
  ('escrow',  -10.00, 'f1050000-0000-4000-8000-000000000002', 'completed', (SELECT id FROM _fx WHERE k = 'poster'), now(), '{}'),
  ('release',   9.20, 'f1050000-0000-4000-8000-000000000006', 'completed', (SELECT id FROM _fx WHERE k = 'helper'), now(), '{}');

INSERT INTO bounty_payments (bounty_id, poster_id, hunter_id, stripe_payment_intent_id, stripe_charge_id, stripe_transfer_id, amount, platform_fee_amount, capture_method, status, currency) VALUES
  ('f1050000-0000-4000-8000-000000000003', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'helper'), 'pi_v3', 'ch_v3', 'tr_v3', 10, 0.80, 'automatic', 'captured', 'usd'),
  ('f1050000-0000-4000-8000-000000000004', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'helper'), 'pi_v4', 'ch_v4', 'tr_v4', 10, 0.80, 'automatic', 'released', 'usd'),
  ('f1050000-0000-4000-8000-000000000005', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'helper'), 'pi_v5', 'ch_v5', 'tr_v5', 10, 0.80, 'automatic', 'failed', 'usd'),
  ('f1050000-0000-4000-8000-000000000006', (SELECT id FROM _fx WHERE k = 'poster'), (SELECT id FROM _fx WHERE k = 'helper'), 'pi_v6', 'ch_v6', NULL, 10, 0.80, 'automatic', 'captured', 'usd');

INSERT INTO bounty_v3_funding (bounty_id, state, stripe_payment_intent_id, transfer_group, amount_cents, stripe_transfer_id, hunter_id)
VALUES ('f1050000-0000-4000-8000-000000000007', 'released', 'pi_v7', 'bounty_v7', 1000, 'tr_v7', (SELECT id FROM _fx WHERE k = 'helper'));

-- helper cashed out after b1's release (paid payout)
INSERT INTO wallet_transactions (type, amount, status, user_id, stripe_payout_id, stripe_payout_status, payout_method, created_at)
VALUES ('withdrawal', -9.20, 'completed', (SELECT id FROM _fx WHERE k = 'helper'), 'po_verify', 'paid', 'standard', now());

SET LOCAL session_replication_role = origin;

-- ── proof per case ─────────────────────────────────────────────────────
INSERT INTO _chk (name, ok, detail)
SELECT 'b' || right(f.bounty_id::text, 1) || ' ' || x.expect,
       COALESCE(f.release_proof, 'none') = x.proof AND f.release_verified = (x.proof <> 'none'),
       COALESCE(f.release_proof, 'none') || ' / ' || f.financial_status
  FROM (VALUES ('9', 'wallet_release', 'v1 release row is proof'),
               ('2', 'none', 'v1 escrow only is not'),
               ('3', 'none', 'v2 transfer id without webhook is not'),
               ('4', 'stripe_transfer', 'v2 released is proof'),
               ('5', 'none', 'v2 reversed is not'),
               ('6', 'none', 'stray wallet release on v2 is not'),
               ('7', 'stripe_transfer', 'v3 released is proof'),
               ('8', 'none', 'honor has no release')) x(k, proof, expect)
  JOIN admin_bounty_financial_state f ON f.bounty_id = ('f1050000-0000-4000-8000-00000000000' || x.k)::uuid;

INSERT INTO _chk (name, ok, detail)
SELECT 'stripe_confirmed only for Stripe transfers',
       bool_and(f.stripe_confirmed = (f.release_proof IS NOT DISTINCT FROM 'stripe_transfer')),
       string_agg(right(f.bounty_id::text, 1) || '=' || f.stripe_confirmed, ',')
  FROM admin_bounty_financial_state f WHERE f.bounty_id::text LIKE 'f1050000-0000-4000-8000-00000000000_' AND right(f.bounty_id::text,1) <> '1';

INSERT INTO _chk (name, ok, detail)
SELECT 'helper_cashed_out: b1 true, v2 job null', f1.helper_cashed_out IS TRUE AND f4.helper_cashed_out IS NULL,
       f1.helper_cashed_out || ' / ' || COALESCE(f4.helper_cashed_out::text, 'null')
  FROM admin_bounty_financial_state f1, admin_bounty_financial_state f4
 WHERE f1.bounty_id = 'f1050000-0000-4000-8000-000000000009' AND f4.bounty_id = 'f1050000-0000-4000-8000-000000000004';

INSERT INTO _chk (name, ok, detail)
SELECT 'funnel paid = proof', bool_and(fa.paid = (f.release_proof IS NOT NULL)), count(*)::text
  FROM fn_admin_bounty_facts() fa JOIN admin_bounty_financial_state f ON f.bounty_id = fa.bounty_id
 WHERE fa.bounty_id::text LIKE 'f1050000-0000-4000-8000-00000000000_' AND right(fa.bounty_id::text,1) <> '1';

-- ── anomalies as an admin ──────────────────────────────────────────────
SELECT set_config('request.jwt.claims',
  (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'app_metadata', jsonb_build_object('role', 'admin'), 'aal', 'aal2')::text FROM _fx WHERE k = 'admin'), true);
CREATE TEMP TABLE _an ON COMMIT DROP AS
  SELECT anomaly_type, bounty_id FROM admin_financial_anomalies(1000)
   WHERE bounty_id::text LIKE 'f1050000-0000-4000-8000-00000000000_' AND right(bounty_id::text,1) <> '1';
INSERT INTO _chk (name, ok, detail)
SELECT 'unproven flagged exactly for b2 b3 b5 b6',
       COALESCE(array_agg(DISTINCT right(bounty_id::text, 1) ORDER BY right(bounty_id::text, 1)), '{}') = '{2,3,5,6}',
       COALESCE(string_agg(DISTINCT right(bounty_id::text, 1), ','), '-')
  FROM _an WHERE anomaly_type = 'completed_release_unproven';
INSERT INTO _chk (name, ok, detail)
SELECT 'reversed transfer flagged critical for b5 only',
       COALESCE(array_agg(DISTINCT right(bounty_id::text, 1)), '{}') = '{5}', COALESCE(string_agg(DISTINCT right(bounty_id::text, 1), ','), '-')
  FROM _an WHERE anomaly_type = 'release_transfer_reversed';
INSERT INTO _chk (name, ok, detail)
SELECT 'retired type no longer emitted', NOT EXISTS (SELECT 1 FROM admin_financial_anomalies(1000) WHERE anomaly_type = 'completed_without_stripe_confirmation'), '';

-- ── negative controls ──────────────────────────────────────────────────
-- non-admin (authenticated) caller
SELECT set_config('request.jwt.claims',
  (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'app_metadata', '{}'::jsonb)::text FROM _fx WHERE k = 'user'), true);
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN PERFORM public.admin_financial_anomalies(10);
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: admin_financial_anomalies refused', false, 'returned rows');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: admin_financial_anomalies refused', true, SQLSTATE);
  END;
  BEGIN PERFORM public.fn_bounty_release_proof('f1050000-0000-4000-8000-000000000009');
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: no EXECUTE on fn_bounty_release_proof', false, 'ran');
  EXCEPTION WHEN insufficient_privilege THEN
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: no EXECUTE on fn_bounty_release_proof', true, SQLSTATE);
  END;
  BEGIN PERFORM 1 FROM public.admin_bounty_financial_state LIMIT 1;
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: no SELECT on the view', false, 'read');
  EXCEPTION WHEN insufficient_privilege THEN
    INSERT INTO _chk (name, ok, detail) VALUES ('non-admin: no SELECT on the view', true, SQLSTATE);
  END;
END $$;
RESET ROLE;
-- anon caller
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN PERFORM public.admin_financial_anomalies(10);
    INSERT INTO _chk (name, ok, detail) VALUES ('anon: admin_financial_anomalies refused', false, 'returned rows');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _chk (name, ok, detail) VALUES ('anon: admin_financial_anomalies refused', true, SQLSTATE);
  END;
  BEGIN PERFORM public.fn_bounty_release_proof('f1050000-0000-4000-8000-000000000009');
    INSERT INTO _chk (name, ok, detail) VALUES ('anon: no EXECUTE on fn_bounty_release_proof', false, 'ran');
  EXCEPTION WHEN insufficient_privilege THEN
    INSERT INTO _chk (name, ok, detail) VALUES ('anon: no EXECUTE on fn_bounty_release_proof', true, SQLSTATE);
  END;
END $$;
RESET ROLE;

INSERT INTO _chk (name, ok, detail)
SELECT 'catalog: proof fn pins search_path, no anon/authenticated EXECUTE',
       p.proconfig::text LIKE '%search_path=public, pg_temp%'
       AND NOT has_function_privilege('anon', p.oid, 'execute')
       AND NOT has_function_privilege('authenticated', p.oid, 'execute'),
       p.proconfig::text
  FROM pg_proc p WHERE p.oid = 'public.fn_bounty_release_proof(uuid)'::regprocedure;

SELECT n, ok, name, detail FROM _chk ORDER BY n;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM _chk WHERE NOT ok) THEN
    RAISE NOTICE 'FIN-05 verify: % of % checks FAILED', (SELECT count(*) FROM _chk WHERE NOT ok), (SELECT count(*) FROM _chk);
  ELSE
    RAISE NOTICE 'FIN-05 verify: all % checks passed', (SELECT count(*) FROM _chk);
  END IF;
END $$;
ROLLBACK;
