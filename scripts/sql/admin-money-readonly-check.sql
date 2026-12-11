-- Read-only production check for 20261211200100 (bounty_payments admin SELECT)
-- and 20261211200200 (admin_money_* reads). SELECTs only; run in the SQL
-- editor (postgres) after applying, with your admin id in the claims line so
-- the admin RPCs answer (set_config with is_local=true; nothing is written):
--
--   begin;
--   select set_config('request.jwt.claims',
--     '{"sub":"<your admin uuid>","role":"authenticated","app_metadata":{"role":"admin"},"aal":"aal2"}', true);
--   <the queries below>
--   rollback;
--
-- Expected (prod read 2026-12-11 before apply):
--   B1 policy present, SELECT only, (SELECT is_admin())
--   B2 six admin_money_* functions: definer, search_path pinned, no anon EXECUTE
--   B3 held per class equals admin_overview held: external $35, internal $231,
--      unknown $51 (12-11); totals must match each other exactly
--   B4 liquidity: Stripe available ~$258.71 (snapshot < 1h old), wallets
--      external ~$67.40, external_restricted ~$727.00, internal ~$169.76
--   B5 fee on last 20 releases: 15 at 8%, 5 below (the five 11-13 Nov 5%
--      releases, FIN-08) until five more releases happen
--   B6 6 withdrawals failed or pending, each with its eligible actions

-- B1
SELECT 'B1 policy' AS check, policyname, cmd, qual
  FROM pg_policies WHERE tablename = 'bounty_payments' ORDER BY policyname;

-- B2
SELECT 'B2 rpc' AS check, p.proname, p.prosecdef, p.proconfig::text,
       has_function_privilege('anon', p.oid, 'execute') AS anon_exec,
       pg_get_functiondef(p.oid) ~ 'BEGIN\s+PERFORM public\.admin_assert_role\(\);' AS gate_first
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND p.proname LIKE 'admin_money_%' ORDER BY 2;

-- B3
SELECT 'B3 held = overview' AS check, c AS class,
       (SELECT sum(held) FROM public.admin_money_held(c)) AS money_tab,
       (public.admin_overview(now() - interval '30 days', now(), c) -> 'metrics' -> 'held' ->> 'value')::numeric AS overview
  FROM unnest(ARRAY['external', 'internal', 'unknown', 'all']) c;

-- B4, B5
SELECT 'B4/B5 summary' AS check,
       s -> 'liquidity' AS liquidity,
       (s -> 'fee') - 'releases'::text AS fee
  FROM (SELECT public.admin_money_summary('all', 20) AS s) x;

-- B6
SELECT 'B6 payouts needing action' AS check, status, count(*),
       count(*) FILTER (WHERE can_force_retry) AS retry_ok,
       count(*) FILTER (WHERE can_mark_settled) AS settle_ok,
       count(*) FILTER (WHERE can_reverse_transfer) AS reverse_ok
  FROM public.admin_money_payouts('all', 1000)
 WHERE status IN ('failed', 'pending', 'manually_paid')
 GROUP BY status;
