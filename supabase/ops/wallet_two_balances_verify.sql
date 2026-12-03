-- Post-deploy checks for 20261203120000_wallet_two_balances.sql and
-- 20261203120100_wallet_withdrawable_backfill.sql. Read-only.
-- Each query should return zero rows unless noted. Set :deployed_at to the
-- time the schema migration was applied (UTC), e.g.
--   \set deployed_at '2026-12-04 15:00:00+00'
-- or replace it inline when running from the SQL editor.

-- 1. Bounds: withdrawable_balance <= balance for every user (also enforced
--    by profiles_withdrawable_balance_bounds; this proves the CHECK exists
--    and is validated).
SELECT id, balance, withdrawable_balance
  FROM public.profiles
 WHERE withdrawable_balance < 0 OR withdrawable_balance > balance;

SELECT conname, convalidated
  FROM pg_constraint
 WHERE conrelid = 'public.profiles'::regclass
   AND conname = 'profiles_withdrawable_balance_bounds';   -- expect 1 row, convalidated = true

-- 2. Reconciliation identity per user:
--    withdrawable_balance = opening (backfill) + releases + withdrawable
--    adjustments + earned returned - earned spent - withdrawals.
SELECT *
  FROM public.wallet_withdrawable_reconciliation()
 WHERE drift <> 0 OR NOT bounds_ok;

-- 3. No completed withdrawal since the deploy exceeds the user's earned
--    money. Replays each user's ledger since the deploy in order and checks
--    each withdrawal against the withdrawable balance just before it
--    (opening + every withdrawable_delta recorded before that row).
WITH opening AS (
  SELECT user_id, SUM(applied_withdrawable - previous_withdrawable) AS opening
    FROM public.wallet_withdrawable_backfill
   WHERE reverted_at IS NULL
   GROUP BY user_id
), rows AS (
  SELECT w.id, w.user_id, w.type, w.status, w.amount, w.created_at,
         COALESCE(o.opening, 0)
         + COALESCE(SUM(w.withdrawable_delta) OVER (
             PARTITION BY w.user_id ORDER BY w.created_at, w.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS withdrawable_before
    FROM public.wallet_transactions w
    LEFT JOIN opening o ON o.user_id = w.user_id
   WHERE w.withdrawable_delta IS NOT NULL
)
SELECT id, user_id, amount, status, created_at, withdrawable_before
  FROM rows
 WHERE type = 'withdrawal'
   AND status IN ('completed', 'manually_paid', 'pending')
   AND created_at >= :'deployed_at'
   AND abs(amount) > withdrawable_before;

--    And no withdrawal since the deploy was written without recording its
--    withdrawable effect (that would mean it bypassed withdraw_balance):
SELECT id, user_id, amount, status, created_at
  FROM public.wallet_transactions
 WHERE type = 'withdrawal'
   AND created_at >= :'deployed_at'
   AND withdrawable_delta IS NULL;

-- 4. Every release held by the linked-pair / new-poster rule has a review
--    row, and every review row points at a held release.
SELECT w.id AS release_id, w.user_id, w.bounty_id, w.metadata -> 'earnings_hold' AS hold
  FROM public.wallet_transactions w
 WHERE w.type = 'release'
   AND w.metadata ? 'earnings_hold'
   AND NOT EXISTS (
     SELECT 1 FROM public.trust_review_queue q
      WHERE q.kind = 'wallet_earnings_hold'
        AND q.facts ->> 'transaction_id' = w.id::text);

SELECT q.id AS review_id, q.facts ->> 'transaction_id' AS release_id
  FROM public.trust_review_queue q
 WHERE q.kind = 'wallet_earnings_hold'
   AND NOT EXISTS (
     SELECT 1 FROM public.wallet_transactions w
      WHERE w.id::text = q.facts ->> 'transaction_id'
        AND w.metadata ? 'earnings_hold');

-- 5. Releases since the deploy that recorded no withdrawable effect (they
--    would have bypassed wallet_credit_release).
SELECT id, user_id, bounty_id, amount, status, created_at
  FROM public.wallet_transactions
 WHERE type = 'release' AND status = 'completed'
   AND created_at >= :'deployed_at'
   AND withdrawable_delta IS NULL;

-- 6. Card refunds stuck pending for more than an hour (outcome unknown at
--    Stripe; the money is reserved). Settle with complete_wallet_card_refund
--    after checking the refund in the Stripe Dashboard.
SELECT id, user_id, amount, created_at, metadata
  FROM public.wallet_transactions
 WHERE type = 'refund'
   AND metadata ->> 'purpose' = 'wallet_refund_to_card'
   AND status = 'pending'
   AND created_at < now() - interval '1 hour';

-- 7. Observed (not zero-row checks): the new paths are being exercised.
SELECT
  (SELECT count(*) FROM public.wallet_transactions
    WHERE type = 'deposit' AND created_at >= :'deployed_at' AND metadata ? 'card_fingerprint') AS deposits_with_fingerprint,
  (SELECT count(*) FROM public.wallet_transactions
    WHERE type = 'deposit' AND created_at >= :'deployed_at') AS deposits_total,
  (SELECT count(*) FROM public.wallet_payment_failures WHERE created_at >= :'deployed_at') AS payment_failures_recorded,
  (SELECT count(*) FROM public.trust_review_queue
    WHERE kind IN ('wallet_earnings_hold', 'payment_velocity') AND opened_at >= :'deployed_at') AS review_rows,
  (SELECT count(*) FROM public.wallet_transactions
    WHERE type = 'refund' AND metadata ->> 'purpose' = 'wallet_refund_to_card') AS card_refund_rows;
