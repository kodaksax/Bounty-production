-- STAGING ONLY (gwumwpoomwvkjyibdmpj). Brings staging's payment guards to the
-- definitions production has (read from production's catalog on 2026-12-14).
--
-- Why not re-run the original migrations: 20260518, 20260719120000 and others
-- also recreate update_balance / withdraw_balance / apply_escrow with bodies
-- that predate 20261203120000_wallet_two_balances. Re-running them would undo
-- the two-balance ledger. This file adds only what is missing.
--
-- No row is inserted, updated or deleted. Every constraint is validated
-- against existing rows; if one conflicts, the whole file rolls back.
--
-- Run first, on its own (an enum value can't be used in the transaction that
-- adds it):
--   ALTER TYPE public.wallet_tx_type_enum ADD VALUE IF NOT EXISTS 'dispute_loss';

BEGIN;
SET LOCAL lock_timeout = '10s';

-- 20260816230000: without release_pending, a v2 release fails its status write.
ALTER TABLE public.bounty_payments DROP CONSTRAINT IF EXISTS bounty_payments_status_check;
ALTER TABLE public.bounty_payments ADD CONSTRAINT bounty_payments_status_check CHECK (
  status IN ('pending_payment','authorized','captured','release_pending','released',
             'refund_pending','refunded','canceled','disputed','failed'));

-- 20260816120100: a withdrawal completes only with a Stripe payout id.
ALTER TABLE public.wallet_transactions
  DROP CONSTRAINT IF EXISTS wallet_transactions_completed_withdrawal_requires_payout;
ALTER TABLE public.wallet_transactions
  ADD CONSTRAINT wallet_transactions_completed_withdrawal_requires_payout CHECK (
    type <> 'withdrawal'::wallet_tx_type_enum
    OR status <> 'completed'::wallet_tx_status_enum
    OR stripe_payout_id IS NOT NULL
    OR created_at < TIMESTAMPTZ '2026-08-15 00:00:00+00');
CREATE INDEX IF NOT EXISTS idx_wallet_tx_completed_withdrawal_no_payout
  ON public.wallet_transactions (created_at DESC)
  WHERE type = 'withdrawal' AND status = 'completed' AND stripe_payout_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_stripe_payout_id_unique
  ON public.wallet_transactions (stripe_payout_id) WHERE stripe_payout_id IS NOT NULL;

-- 20260417 / 20260518: fn_reserve_bounty_escrow's ON CONFLICT relies on this.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_one_escrow_per_bounty
  ON public.wallet_transactions (bounty_id) WHERE type = 'escrow' AND status = 'completed';

-- 20260719b.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_one_pending_withdrawal
  ON public.wallet_transactions (user_id) WHERE type = 'withdrawal' AND status = 'pending';

-- 20260415: one ledger loss per Stripe dispute.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_stripe_dispute_id_dispute_loss
  ON public.wallet_transactions ((metadata->>'stripe_dispute_id'))
  WHERE (metadata->>'stripe_dispute_id') IS NOT NULL AND type = 'dispute_loss';

-- 20261012120100: skipped on staging when the enum label was missing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_admin_adjustment_idempotency
  ON public.wallet_transactions (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND type = 'admin_adjustment';

-- 20260417_add_idempotency_guards: one payout notice per webhook retry.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_payout_dedup
  ON public.notifications (user_id, type, stripe_payout_id) WHERE stripe_payout_id IS NOT NULL;

-- Staging-only leftover; production has no such check. Stripe dispute ids now
-- start with du_, so this refused every new chargeback row.
ALTER TABLE public.bounty_disputes DROP CONSTRAINT IF EXISTS bounty_disputes_stripe_dispute_id_check;

-- 20260719120000: staging's copy lacks the profile-guard bypass, so an admin
-- releasing a hold is refused by the guard trigger. Body is production's.
CREATE OR REPLACE FUNCTION public.fn_close_dispute_hold(p_dispute_id integer, p_new_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id      UUID;
  v_hold_amount    NUMERIC;
  v_poster_id      UUID;
  v_current_status TEXT;
BEGIN
  IF auth.role() = 'authenticated' THEN
    IF NOT public.is_admin() THEN
      RAISE EXCEPTION 'Admin role required to release a dispute hold'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_new_status NOT IN (
    'resolved_hunter_wins',
    'resolved_poster_wins',
    'cancelled',
    'resolved',
    'closed'
  ) THEN
    RAISE EXCEPTION 'Invalid resolution status for fn_close_dispute_hold: %', p_new_status
      USING ERRCODE = 'P0001';
  END IF;

  SELECT bounty_id, hold_amount, status
    INTO v_bounty_id, v_hold_amount, v_current_status
    FROM public.bounty_disputes
   WHERE id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.bounty_disputes
     SET status      = p_new_status,
         hold_amount = 0
   WHERE id = p_dispute_id;

  IF v_hold_amount IS NULL OR v_hold_amount <= 0 THEN
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    RETURN;
  END IF;

  SELECT user_id
    INTO v_poster_id
    FROM public.bounties
   WHERE id = v_bounty_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);

  UPDATE public.profiles
     SET balance_on_hold = GREATEST(0, balance_on_hold - v_hold_amount)
   WHERE id = v_poster_id;

  IF p_new_status = 'resolved_hunter_wins' THEN
    UPDATE public.profiles
       SET balance = GREATEST(0, balance - v_hold_amount)
     WHERE id = v_poster_id;
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'off', true);
END;
$function$;

NOTIFY pgrst, 'reload schema';
COMMIT;
