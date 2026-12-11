-- PROD, READ-ONLY. Run after applying 20261211170000 and 20261211170100.
-- SELECT and catalog reads only; nothing here writes.
--
-- Part A: the objects are there and locked down. Every row should say ok = true.
-- Part B: what deletes look like since the apply (run again a day later).
-- Part C: deleted rows that still hold money (pre-existing; for the money
--          runbook, not for this change to fix).

-- ── A. Catalog ─────────────────────────────────────────────────────────────
SELECT 'A1 bounties.deleted_at exists' AS check_name,
       EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'bounties' AND column_name = 'deleted_at') AS ok
UNION ALL
SELECT 'A2 rejection_source allows poster_deleted',
       pg_get_constraintdef(oid) LIKE '%poster_deleted%'
  FROM pg_constraint WHERE conname = 'bounty_requests_rejection_source_check'
UNION ALL
SELECT 'A3 trigger ' || t.tgname || ' enabled',
       t.tgenabled = 'O'
  FROM pg_trigger t
 WHERE t.tgrelid = 'public.bounties'::regclass
   AND t.tgname IN ('trg_bounties_soft_delete', 'trg_bounties_a_keep_row_on_delete',
                    'trg_bounties_a_close_offers_on_poster_delete')
UNION ALL
SELECT 'A4 three new triggers present',
       (SELECT count(*) FROM pg_trigger
         WHERE tgrelid = 'public.bounties'::regclass
           AND tgname IN ('trg_bounties_soft_delete', 'trg_bounties_a_keep_row_on_delete',
                          'trg_bounties_a_close_offers_on_poster_delete')) = 3
UNION ALL
SELECT 'A5 ' || p.proname || ' search_path pinned, no anon/authenticated EXECUTE',
       p.proconfig::text LIKE '%search_path=%'
       AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('fn_bounties_soft_delete', 'fn_bounties_keep_row_on_delete', 'fn_close_offers_on_poster_delete')
UNION ALL
-- Unchanged by this migration; these md5s matched staging on 2026-12-11.
SELECT 'A7 fn_bounty_unsettled_escrow_reason unchanged',
       md5(pg_get_functiondef('public.fn_bounty_unsettled_escrow_reason(uuid)'::regprocedure)) = 'a69ebdaf9ca21a3165281062a146024d'
UNION ALL
SELECT 'A8 fn_bounties_guard_lifecycle unchanged',
       md5(pg_get_functiondef('public.fn_bounties_guard_lifecycle()'::regprocedure)) = 'ec281913021feb4bbb65825e41a88472'
UNION ALL
SELECT 'A9 ledger rows recorded',
       (SELECT count(*) FROM supabase_migrations.schema_migrations
         WHERE version IN ('20261211170000', '20261211170100')) = 2;

-- ── B. Since the apply ─────────────────────────────────────────────────────
-- Replace the timestamp with the time you applied the migrations.
WITH since AS (SELECT timestamptz '2026-12-12 00:00:00+00' AS t)
SELECT
  -- Hard deletes logged by the delete trigger: should be 0 from clients now
  -- (the trigger logs a poster's hard delete as bounty.cancelled, or as
  -- bounty.hard_deleted once #1120's 20261211120000 is applied).
  (SELECT count(*) FROM public.bounty_events e, since
    WHERE e.occurred_at >= since.t
      AND e.event_type IN ('bounty.hard_deleted', 'bounty.cancelled')
      AND NOT EXISTS (SELECT 1 FROM public.bounties b WHERE b.id = e.bounty_id)) AS rows_erased_since,
  (SELECT count(*) FROM public.bounties b, since
    WHERE b.status = 'deleted' AND b.deleted_at >= since.t) AS soft_deleted_since,
  (SELECT count(*) FROM public.bounty_requests r, since
    WHERE r.rejection_source = 'poster_deleted' AND r.rejected_at >= since.t) AS offers_closed_poster_deleted,
  (SELECT count(*) FROM public.hunter_closure_items h, since
    WHERE h.reason = 'poster_deleted' AND h.closed_at >= since.t) AS helper_notices_poster_deleted,
  -- Must stay 0: a job deleted since the apply while money was held.
  (SELECT count(*) FROM public.bounties b, since
    WHERE b.status = 'deleted' AND b.deleted_at >= since.t
      AND COALESCE(public.fn_bounty_unsettled_escrow_reason(b.id), 'stripe_payment_refund_pending')
          <> 'stripe_payment_refund_pending') AS deleted_with_money_held_since;

-- ── C. Pre-existing deleted rows that still hold money ─────────────────────
-- 2026-12-11: 5 of 46 (2 of them refund_pending). The old client fallback set
-- 'deleted' on these without any money check. Listed for the money runbook;
-- this change does not touch them.
SELECT b.id, b.updated_at, public.fn_bounty_unsettled_escrow_reason(b.id) AS hold_reason, b.amount
  FROM public.bounties b
 WHERE b.status = 'deleted' AND public.fn_bounty_unsettled_escrow_reason(b.id) IS NOT NULL
 ORDER BY b.updated_at DESC;
