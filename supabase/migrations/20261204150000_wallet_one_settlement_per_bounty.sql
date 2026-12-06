-- One wallet settlement (release or refund) per bounty.
--
-- POST /wallet/release and POST /wallet/refund check for an existing
-- pending/completed release or refund row and then insert their own. Two
-- requests that both pass the check before either inserts would both credit.
-- Every SQL settlement path already treats "a pending or completed release or
-- refund exists for this bounty" as settled (fn_approve_cancellation's refund,
-- the 2026-09-14 stale-cancellation backfill, the wallet pre-checks), so this
-- index only makes that existing rule binding. The edge function reads a
-- unique violation (23505) on its insert as "another request already holds
-- the settlement" and returns that row's state, as its pre-check does.
--
-- Not covered, unchanged: Stripe deposit refunds (no bounty_id) and failed
-- rows. NULL bounty_id never conflicts.
--
-- Fails loudly instead of picking a winner: if any bounty already has more
-- than one pending/completed release-or-refund row, the migration stops and
-- lists them. Reconcile those by hand first — this file never deletes or edits
-- a financial row. The table is locked (SHARE: reads continue, writes wait)
-- from the check to the index build so no duplicate can slip in between.
--
-- Pre-apply check (run on staging and production before applying):
--   SELECT bounty_id, count(*) AS n,
--          array_agg(type::text || ':' || status::text ORDER BY created_at) AS rows
--     FROM public.wallet_transactions
--    WHERE bounty_id IS NOT NULL
--      AND type::text IN ('release', 'refund')
--      AND status::text IN ('pending', 'completed')
--    GROUP BY bounty_id
--   HAVING count(*) > 1;
--   -- must return no rows
--
-- Rollback:
--   DROP INDEX IF EXISTS public.idx_wallet_tx_one_settlement_per_bounty;

BEGIN;

LOCK TABLE public.wallet_transactions IN SHARE MODE;

DO $$
DECLARE
  v_count   integer;
  v_sample  text;
BEGIN
  SELECT count(*), string_agg(bounty_id::text, ', ')
    INTO v_count, v_sample
    FROM (
      SELECT bounty_id
        FROM public.wallet_transactions
       WHERE bounty_id IS NOT NULL
         AND type::text IN ('release', 'refund')
         AND status::text IN ('pending', 'completed')
       GROUP BY bounty_id
      HAVING count(*) > 1
       ORDER BY bounty_id
    ) d;

  IF v_count > 0 THEN
    RAISE EXCEPTION
      'idx_wallet_tx_one_settlement_per_bounty not created: % bounty(ies) already have more than one pending/completed release or refund row (e.g. %). Reconcile them by hand first; this migration does not modify financial rows.',
      v_count, left(v_sample, 400)
      USING ERRCODE = '23505';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_one_settlement_per_bounty
  ON public.wallet_transactions (bounty_id)
  WHERE bounty_id IS NOT NULL
    AND type IN ('release', 'refund')
    AND status IN ('pending', 'completed');

COMMENT ON INDEX public.idx_wallet_tx_one_settlement_per_bounty IS
  'At most one pending/completed release-or-refund wallet row per bounty. The wallet edge function treats a 23505 here as a concurrent settlement and returns that row.';

COMMIT;
