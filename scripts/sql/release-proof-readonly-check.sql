-- Read-only production check for 20261211200000_release_proof.sql (FIN-05).
-- SELECTs only. Run in the SQL editor (postgres role) after applying.
--
-- Expected right after apply (prod read 2026-12-11, before apply):
--   A1 fn_bounty_release_proof exists, search_path pinned, no anon/authenticated EXECUTE
--   A2 the view has release_proof / release_verified / helper_cashed_out
--   A3 released_verified ~= 52-55 (was 0); released_unverified ~= 0 (was 55)
--   A4 old "completed_without_stripe_confirmation" rule would now match 0
--      (was 52); completed_release_unproven = completed paid jobs with no proof
--   A5 one bounty loses "paid" in the funnel: 59879908 (v2 release_pending
--      since 10-11, FIN-06). It becomes proven once FIN-06 marks it released.
--   A6 verified GMV (external, lifetime) > $0

-- A1
SELECT 'A1 proof fn' AS check,
       p.proconfig::text AS config,
       has_function_privilege('anon', p.oid, 'execute') AS anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') AS auth_exec
  FROM pg_proc p WHERE p.oid = to_regprocedure('public.fn_bounty_release_proof(uuid)');

-- A2
SELECT 'A2 view columns' AS check, string_agg(column_name, ', ' ORDER BY ordinal_position) AS cols
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'admin_bounty_financial_state'
   AND column_name IN ('release_proof', 'release_verified', 'helper_cashed_out');

-- A3
SELECT 'A3 states' AS check, financial_status, count(*)
  FROM public.admin_bounty_financial_state GROUP BY 2 ORDER BY 2;

-- A4
SELECT 'A4 completed, paid, not proven' AS check, count(*) AS n,
       count(*) FILTER (WHERE f.release_amount > 0) AS with_wallet_release
  FROM public.admin_bounty_financial_state f
 WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor AND COALESCE(f.amount, 0) > 0
   AND NOT f.release_verified
   AND (f.release_amount > 0 OR f.escrow_amount > 0 OR f.payment_records > 0);

-- A5
SELECT 'A5 paid but unproven' AS check, left(b.id::text, 8) AS bounty, bp.status, bp.stripe_transfer_id IS NOT NULL AS has_transfer
  FROM public.bounties b JOIN public.bounty_payments bp ON bp.bounty_id = b.id
 WHERE bp.stripe_transfer_id IS NOT NULL AND public.fn_bounty_release_proof(b.id) IS NULL;

-- A6
SELECT 'A6 verified GMV external lifetime' AS check, sum(f.amount) AS verified_gmv, count(*) AS jobs
  FROM public.admin_bounty_financial_state f
  JOIN public.fn_admin_bounty_classes() c ON c.bounty_id = f.bounty_id AND c.cls = 'external'
 WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor AND f.release_verified;

-- A7 webhook: v2/v3 proof needs transfer.* events. Expect 0 rows until the
-- platform endpoint is subscribed (decision 6, owner), then rows appear.
SELECT 'A7 transfer events since apply' AS check, event_type, count(*)
  FROM public.stripe_events WHERE event_type LIKE 'transfer.%' AND created_at > now() - interval '30 days'
 GROUP BY 2;
