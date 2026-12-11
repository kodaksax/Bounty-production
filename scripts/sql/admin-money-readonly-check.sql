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
--   B3 held per class equals admin_overview held, exactly, for every class
--   B4 liquidity: a Stripe snapshot less than an hour old; wallets split into
--      external, external_restricted (suspended, banned or frozen) and internal
--   B5 fee on last 20 releases: the November 5% releases (FIN-08) show as
--      "below" until enough newer releases push them out of the window
--   B6 every failed or pending withdrawal, with the actions the server accepts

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
