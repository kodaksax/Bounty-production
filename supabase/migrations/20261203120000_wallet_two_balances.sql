-- =====================================================================
-- Wallet: two balances. Money added by card can only be spent in the app;
-- only money earned from completed bounties can be cashed out.
--
-- BEFORE
--   profiles.balance was one number. A top-up and an earning were the same
--   dollars, so a top-up could be cashed out to a bank account through
--   withdraw_balance(), directly or by routing it through a second account
--   as a bounty reward.
--
-- AFTER
--   profiles.balance           the total the user can spend (unchanged
--                              meaning, so every existing screen still works)
--   profiles.withdrawable_balance  the part of it that may be cashed out.
--                              CHECK 0 <= withdrawable_balance <= balance.
--
--   deposit            balance +, withdrawable unchanged
--   release (earned)   balance +, withdrawable +   (unless held, see below)
--   escrow / any spend added money first, earned money last:
--                      withdrawable -= max(0, amount - (balance - withdrawable))
--   escrow refund      each part goes back where it came from, using the
--                      split recorded on the escrow row (added first for a
--                      partial refund)
--   withdrawal         amount <= withdrawable_balance - balance_on_hold;
--                      both decrease. Refused for accounts under 72 h old.
--   failed withdrawal  both come back (update_earned_balance / fail_legacy_withdrawal)
--   admin_adjustment   explicit p_withdrawable flag, default false
--
--   Every ledger row that moves money now records its effect on the
--   withdrawable part in wallet_transactions.withdrawable_delta (NULL on rows
--   written before this migration). The escrow row also records
--   metadata.funded_from {added, earned}; an escrow refund records
--   metadata.returned_to {added, earned}.
--
-- HOW NO PATH CAN CHANGE ONE BALANCE WITHOUT THE OTHER
--   1. wallet_move() is the one place both columns are written. It locks the
--      row, checks both bounds and raises 23514 ("Insufficient funds ...",
--      the code callers already handle) before writing.
--   2. trg_profiles_withdrawable_follow_balance: any UPDATE that changes
--      balance without setting withdrawable_balance (a path not rewritten
--      here, e.g. fn_close_dispute_hold) gets withdrawable = least(old
--      withdrawable, new balance). That is exactly "spend added money first"
--      for a debit, and "spendable only" for a credit. A new profile row
--      always starts at 0.
--   3. The client-write guard now also protects withdrawable_balance.
--
-- WHO MAY CALL THE BACKEND-ONLY FUNCTIONS
--   The EXECUTE grants in section 11 (service_role only) are the boundary.
--   The `IF current_user NOT IN (...)` lines at the top of those functions
--   are NOT one: inside a SECURITY DEFINER function current_user is always
--   the owner, so the check never fires. They mirror production's
--   update_balance and are kept only for parity. Never widen a grant on the
--   strength of them. scripts/verify-wallet-two-balances-pglite.mjs checks
--   that anon and authenticated are refused.
--
-- EARNINGS HOLD (new or linked pairs)
--   A release is credited as spendable, not withdrawable, and opens a
--   trust_review_queue row (kind wallet_earnings_hold), when the bounty's
--   poster and the hunter share a deposit card fingerprint, a push-token
--   device id, or a first-seen session IP, or the poster's account was under
--   72 h old when the bounty was created. An admin can clear the hold with
--   admin_clear_earnings_hold().
--   Inputs available today: card fingerprints are stored on deposit rows
--   from the webhook change shipped with this migration onward (none before);
--   push_tokens.device_id is not populated by the app yet; signup IPs are not
--   stored anywhere, so account_signup_ips keeps the earliest auth.sessions
--   IP still on record (seeded below, then filled on first use).
--
-- PAYMENT VELOCITY
--   record_payment_failure() is called by the payment_intent.payment_failed
--   webhook. 2+ fraud declines, or 3+ failed wallet top-ups, in 24 h move an
--   active account to 'suspended' (profiles_account_status_check values) and
--   open a trust_review_queue row (kind payment_velocity).
--
-- RETURN UNSPENT MONEY TO CARD
--   begin_wallet_card_refund() reserves up to balance - withdrawable_balance
--   - balance_on_hold against the user's own deposit rows, newest first, one
--   pending 'refund' row per deposit; the wallet function then creates one
--   Stripe refund per row on that deposit's PaymentIntent (platform refund,
--   original card, never Connect) and settles each row with
--   complete_wallet_card_refund(). Deposits older than p_window_days are not
--   refunded here; their amount is returned for a support case.
--
-- Also fixed while rewriting: apply_dispute_loss_transaction referenced
-- unqualified columns that collide with its RETURNS TABLE names.
--
-- Backfill of withdrawable_balance is a separate migration
-- (20261203120100_wallet_withdrawable_backfill.sql) with a dry-run mode.
-- Until it is applied every withdrawable_balance is 0 and withdrawals are
-- refused, so apply the two back to back.
--
-- Rollback: supabase/rollbacks/production/20261203120000_wallet_two_balances.down.sql
-- =====================================================================

BEGIN;

-- ─── 1. Columns and bounds ─────────────────────────────────────────────

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS withdrawable_balance numeric(10,2) NOT NULL DEFAULT 0;

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_withdrawable_balance_bounds;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_withdrawable_balance_bounds
  CHECK (withdrawable_balance >= 0 AND withdrawable_balance <= balance);

COMMENT ON COLUMN public.profiles.withdrawable_balance IS
  'Part of balance that may be cashed out: money earned from completed bounties (and admin adjustments marked withdrawable). Written only by wallet_move(). 0 <= withdrawable_balance <= balance.';

ALTER TABLE public.wallet_transactions
  ADD COLUMN IF NOT EXISTS withdrawable_delta numeric(10,2);

COMMENT ON COLUMN public.wallet_transactions.withdrawable_delta IS
  'Net change this row made to profiles.withdrawable_balance. NULL on rows written before 20261203120000. Kept current: a withdrawal that fails and is restored nets to 0.';

CREATE INDEX IF NOT EXISTS idx_wallet_tx_deposit_card_fingerprint
  ON public.wallet_transactions ((metadata ->> 'card_fingerprint'))
  WHERE type = 'deposit' AND metadata ? 'card_fingerprint';

CREATE INDEX IF NOT EXISTS idx_wallet_tx_card_refund_deposit
  ON public.wallet_transactions ((metadata ->> 'deposit_tx_id'))
  WHERE type = 'refund' AND metadata ? 'deposit_tx_id';

-- ─── 2. Supporting tables ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.account_signup_ips (
  user_id     uuid PRIMARY KEY,
  ip          inet NOT NULL,
  source      text NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.account_signup_ips ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_signup_ips FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.account_signup_ips IS
  'First IP seen for an account (earliest auth.sessions row still on record when first read). Input to the earnings-hold linked-pair check. Service role only.';

-- Seed from sessions that exist now: they expire, so keep the earliest.
INSERT INTO public.account_signup_ips (user_id, ip, source)
SELECT DISTINCT ON (s.user_id) s.user_id, s.ip, 'earliest_session_at_20261203'
  FROM auth.sessions s
 WHERE s.ip IS NOT NULL
 ORDER BY s.user_id, s.created_at
ON CONFLICT (user_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.wallet_payment_failures (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  stripe_event_id   text NOT NULL UNIQUE,
  payment_intent_id text,
  purpose           text,
  failure_code      text,
  decline_code      text,
  is_fraud          boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_payment_failures_user_time
  ON public.wallet_payment_failures (user_id, created_at DESC);
ALTER TABLE public.wallet_payment_failures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_payment_failures FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.wallet_payment_failures IS
  'One row per payment_intent.payment_failed delivery (keyed by Stripe event id). Velocity input for record_payment_failure(). Service role only.';

-- Review list: two new kinds.
ALTER TABLE public.trust_review_queue DROP CONSTRAINT IF EXISTS trust_review_queue_kind_check;
ALTER TABLE public.trust_review_queue ADD CONSTRAINT trust_review_queue_kind_check
  CHECK (kind = ANY (ARRAY['completion_review_overdue'::text, 'dispute'::text,
                           'wallet_earnings_hold'::text, 'payment_velocity'::text]));

CREATE UNIQUE INDEX IF NOT EXISTS trust_review_queue_one_per_earnings_hold
  ON public.trust_review_queue ((facts ->> 'transaction_id'))
  WHERE kind = 'wallet_earnings_hold';

CREATE UNIQUE INDEX IF NOT EXISTS trust_review_queue_one_open_velocity_per_user
  ON public.trust_review_queue (poster_id)
  WHERE kind = 'payment_velocity' AND status <> 'resolved';

-- Support cases: deposits too old to refund to the card.
ALTER TABLE public.support_cases DROP CONSTRAINT IF EXISTS support_cases_kind_check;
ALTER TABLE public.support_cases ADD CONSTRAINT support_cases_kind_check
  CHECK (kind = ANY (ARRAY['email_reply'::text, 'email_reply_unmatched'::text, 'web_contact'::text,
                           'problem_report'::text, 'completion_without_submission'::text,
                           'release_blocked'::text, 'geocode_failed'::text,
                           'wallet_card_refund'::text]));

ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
  CHECK (action_type = ANY (ARRAY['force_retry_withdrawal'::text, 'manual_balance_adjustment'::text,
                                  'mark_externally_settled_withdrawal'::text, 'reverse_stripe_transfer'::text,
                                  'run_stripe_balance_sync'::text, 'acknowledge_reconciliation_finding'::text,
                                  'account_status_change'::text, 'role_change'::text,
                                  'id_verification_review'::text, 'clear_earnings_hold'::text]));

-- ─── 3. Profiles: default rule + client-write guard ────────────────────

CREATE OR REPLACE FUNCTION public.fn_profiles_withdrawable_follow_balance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- No legitimate flow creates a profile with earned money.
    NEW.withdrawable_balance := 0;
    RETURN NEW;
  END IF;

  -- balance changed and withdrawable_balance was not set explicitly: credits
  -- are spendable only; a debit uses added money first.
  IF NEW.balance IS DISTINCT FROM OLD.balance
     AND NEW.withdrawable_balance IS NOT DISTINCT FROM OLD.withdrawable_balance THEN
    NEW.withdrawable_balance := LEAST(OLD.withdrawable_balance, GREATEST(NEW.balance, 0));
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_profiles_withdrawable_follow_balance ON public.profiles;
CREATE TRIGGER trg_profiles_withdrawable_follow_balance
  BEFORE INSERT OR UPDATE OF balance, withdrawable_balance ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.fn_profiles_withdrawable_follow_balance();

CREATE OR REPLACE FUNCTION public.prevent_client_writes_to_protected_profile_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.role() = 'service_role'
     OR current_setting('app.bypass_profile_guard', true) = 'on'
  THEN
    RETURN NEW;
  END IF;

  IF NEW.balance IS DISTINCT FROM OLD.balance
     OR NEW.withdrawable_balance IS DISTINCT FROM OLD.withdrawable_balance
     OR NEW.balance_on_hold IS DISTINCT FROM OLD.balance_on_hold
     OR NEW.balance_frozen IS DISTINCT FROM OLD.balance_frozen
     OR NEW.withdrawal_count IS DISTINCT FROM OLD.withdrawal_count
     OR NEW.last_withdrawal_at IS DISTINCT FROM OLD.last_withdrawal_at
     OR NEW.cancellation_count IS DISTINCT FROM OLD.cancellation_count
     OR NEW.payout_failed_at IS DISTINCT FROM OLD.payout_failed_at
     OR NEW.payout_failure_code IS DISTINCT FROM OLD.payout_failure_code
     OR NEW.stripe_connect_account_id IS DISTINCT FROM OLD.stripe_connect_account_id
     OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
     OR NEW.stripe_connect_onboarded_at IS DISTINCT FROM OLD.stripe_connect_onboarded_at
     OR NEW.stripe_connect_charges_enabled IS DISTINCT FROM OLD.stripe_connect_charges_enabled
     OR NEW.stripe_connect_payouts_enabled IS DISTINCT FROM OLD.stripe_connect_payouts_enabled
     OR NEW.stripe_connect_requirements IS DISTINCT FROM OLD.stripe_connect_requirements
     OR NEW.stripe_connect_onboarding_complete IS DISTINCT FROM OLD.stripe_connect_onboarding_complete
     OR NEW.charges_enabled IS DISTINCT FROM OLD.charges_enabled
     OR NEW.payouts_enabled IS DISTINCT FROM OLD.payouts_enabled
     OR NEW.details_submitted IS DISTINCT FROM OLD.details_submitted
     OR NEW.disabled_reason IS DISTINCT FROM OLD.disabled_reason
     OR NEW.risk_level IS DISTINCT FROM OLD.risk_level
     OR NEW.risk_score IS DISTINCT FROM OLD.risk_score
     OR NEW.account_restricted IS DISTINCT FROM OLD.account_restricted
     OR NEW.restriction_reason IS DISTINCT FROM OLD.restriction_reason
     OR NEW.restricted_at IS DISTINCT FROM OLD.restricted_at
     OR NEW.verification_status IS DISTINCT FROM OLD.verification_status
     OR NEW.kyc_verified_at IS DISTINCT FROM OLD.kyc_verified_at
     OR NEW.id_verification_status IS DISTINCT FROM OLD.id_verification_status
     OR NEW.id_submitted_at IS DISTINCT FROM OLD.id_submitted_at
     OR NEW.id_reviewed_at IS DISTINCT FROM OLD.id_reviewed_at
     OR NEW.id_reviewer_id IS DISTINCT FROM OLD.id_reviewer_id
     OR NEW.age_verified IS DISTINCT FROM OLD.age_verified
     OR NEW.age_verified_at IS DISTINCT FROM OLD.age_verified_at
     OR NEW.phone_verified IS DISTINCT FROM OLD.phone_verified
     OR NEW.phone_verified_at IS DISTINCT FROM OLD.phone_verified_at
     OR NEW.selfie_submitted_at IS DISTINCT FROM OLD.selfie_submitted_at
     OR NEW.verified IS DISTINCT FROM OLD.verified
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.stripe_identity_session_id IS DISTINCT FROM OLD.stripe_identity_session_id
     OR NEW.stripe_identity_status IS DISTINCT FROM OLD.stripe_identity_status
     OR NEW.id_verification_rejection_reason IS DISTINCT FROM OLD.id_verification_rejection_reason
     OR NEW.verified_since IS DISTINCT FROM OLD.verified_since
     OR NEW.stripe_identity_last_event_at IS DISTINCT FROM OLD.stripe_identity_last_event_at
  THEN
    RAISE EXCEPTION 'Direct client writes to financial, risk, verification, or Stripe Connect profile fields are not permitted. These are managed exclusively by server-side functions.'
      USING ERRCODE = '42501'; -- insufficient_privilege
  END IF;

  RETURN NEW;
END;
$function$;

-- ─── 4. The primitive ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.wallet_move(
  p_user_id            uuid,
  p_balance_delta      numeric,
  p_withdrawable_delta numeric,
  OUT new_balance      numeric,
  OUT new_withdrawable numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_b numeric;
  v_w numeric;
BEGIN
  -- Backend-only: the effective role is postgres when reached from another
  -- SECURITY DEFINER wallet function, service_role for a direct server call.
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_move: backend-only function' USING ERRCODE = '42501';
  END IF;

  SELECT balance, withdrawable_balance INTO v_b, v_w
    FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
  END IF;

  v_b := COALESCE(v_b, 0) + round(COALESCE(p_balance_delta, 0), 2);
  v_w := COALESCE(v_w, 0) + round(COALESCE(p_withdrawable_delta, 0), 2);

  -- Same text and code update_balance() always raised: the escrow trigger and
  -- fn_reserve_escrow_for_acceptance map 23514 to "insufficient funds".
  IF v_b < 0 THEN
    RAISE EXCEPTION 'Insufficient funds: new balance would be %', v_b USING ERRCODE = '23514';
  END IF;
  IF v_w < 0 THEN
    RAISE EXCEPTION 'Insufficient withdrawable funds: new withdrawable balance would be %', v_w
      USING ERRCODE = '23514';
  END IF;
  IF v_w > v_b THEN
    RAISE EXCEPTION 'wallet_move: withdrawable % would exceed balance %', v_w, v_b
      USING ERRCODE = '23514';
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  UPDATE public.profiles
     SET balance = v_b,
         withdrawable_balance = v_w,
         updated_at = now()
   WHERE id = p_user_id
   RETURNING balance, withdrawable_balance INTO new_balance, new_withdrawable;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);
END;
$function$;

COMMENT ON FUNCTION public.wallet_move(uuid, numeric, numeric) IS
  'The one writer of profiles.balance and profiles.withdrawable_balance. Locks the row, enforces balance >= 0 and 0 <= withdrawable <= balance, raises 23514 otherwise. Backend-only.';

-- Spend: added money first, earned money last. Stamps the split on p_tx_id.
CREATE OR REPLACE FUNCTION public.wallet_debit_spend(p_tx_id uuid, p_user_id uuid, p_amount numeric)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_b      numeric;
  v_w      numeric;
  v_amt    numeric := round(p_amount, 2);
  v_earned numeric;
  v_new    numeric;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_debit_spend: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF v_amt IS NULL OR v_amt < 0 THEN
    RAISE EXCEPTION 'wallet_debit_spend: amount must be >= 0 (got %)', p_amount USING ERRCODE = '22023';
  END IF;

  SELECT balance, withdrawable_balance INTO v_b, v_w
    FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
  END IF;

  v_earned := LEAST(v_w, GREATEST(0, v_amt - (v_b - v_w)));
  SELECT m.new_balance INTO v_new FROM public.wallet_move(p_user_id, -v_amt, -v_earned) m;

  IF p_tx_id IS NOT NULL THEN
    UPDATE public.wallet_transactions
       SET withdrawable_delta = -v_earned,
           metadata = COALESCE(metadata, '{}'::jsonb)
                      || jsonb_build_object('funded_from',
                           jsonb_build_object('added', v_amt - v_earned, 'earned', v_earned))
     WHERE id = p_tx_id;
  END IF;

  RETURN v_new;
END;
$function$;

-- ─── 5. Account facts used by the rules ────────────────────────────────

CREATE OR REPLACE FUNCTION public.account_created_at(p_user_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  -- auth.users is the real account age; a re-inserted profile row is newer.
  SELECT COALESCE(
    (SELECT u.created_at FROM auth.users u WHERE u.id = p_user_id),
    (SELECT p.created_at FROM public.profiles p WHERE p.id = p_user_id)
  );
$function$;

CREATE OR REPLACE FUNCTION public.account_signup_ip(p_user_id uuid)
RETURNS inet
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ip inet;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT ip INTO v_ip FROM public.account_signup_ips WHERE user_id = p_user_id;
  IF FOUND THEN
    RETURN v_ip;
  END IF;
  SELECT s.ip INTO v_ip
    FROM auth.sessions s
   WHERE s.user_id = p_user_id AND s.ip IS NOT NULL
   ORDER BY s.created_at
   LIMIT 1;
  IF v_ip IS NOT NULL THEN
    INSERT INTO public.account_signup_ips (user_id, ip, source)
    VALUES (p_user_id, v_ip, 'earliest_session_on_first_read')
    ON CONFLICT (user_id) DO NOTHING;
  END IF;
  RETURN v_ip;
END;
$function$;

-- Reasons a release must be held (spendable, not withdrawable). Empty = none.
CREATE OR REPLACE FUNCTION public.wallet_release_hold_reasons(p_bounty_id uuid, p_hunter_id uuid)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_poster    uuid;
  v_created   timestamptz;
  v_poster_at timestamptz;
  v_r         text[] := ARRAY[]::text[];
  v_pip       inet;
  v_hip       inet;
BEGIN
  IF p_bounty_id IS NULL OR p_hunter_id IS NULL THEN
    RETURN v_r;
  END IF;

  SELECT COALESCE(b.poster_id, b.user_id), b.created_at
    INTO v_poster, v_created
    FROM public.bounties b WHERE b.id = p_bounty_id;
  IF v_poster IS NULL THEN
    RETURN v_r;
  END IF;

  IF v_poster = p_hunter_id THEN
    v_r := v_r || 'same_account'::text;
  END IF;

  v_poster_at := public.account_created_at(v_poster);
  IF v_poster_at IS NOT NULL AND v_created IS NOT NULL
     AND v_poster_at > v_created - interval '72 hours' THEN
    v_r := v_r || 'poster_account_new'::text;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.wallet_transactions a
      JOIN public.wallet_transactions b
        ON b.metadata ->> 'card_fingerprint' = a.metadata ->> 'card_fingerprint'
     WHERE a.user_id = v_poster AND a.type = 'deposit' AND a.metadata ? 'card_fingerprint'
       AND b.user_id = p_hunter_id AND b.type = 'deposit' AND b.metadata ? 'card_fingerprint'
       AND COALESCE(a.metadata ->> 'card_fingerprint', '') <> ''
  ) THEN
    v_r := v_r || 'shared_card'::text;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.push_tokens a
      JOIN public.push_tokens b ON b.device_id = a.device_id
     WHERE COALESCE(a.profile_id, a.user_id) = v_poster
       AND COALESCE(b.profile_id, b.user_id) = p_hunter_id
       AND COALESCE(a.device_id, '') <> ''
  ) THEN
    v_r := v_r || 'shared_device'::text;
  END IF;

  v_pip := public.account_signup_ip(v_poster);
  v_hip := public.account_signup_ip(p_hunter_id);
  IF v_pip IS NOT NULL AND v_hip IS NOT NULL AND v_pip = v_hip THEN
    v_r := v_r || 'shared_signup_ip'::text;
  END IF;

  RETURN v_r;
END;
$function$;

-- ─── 6. Earned credit, escrow refund credit, earned restore ────────────

-- Credit a completed release row to the hunter. Returns true when held.
CREATE OR REPLACE FUNCTION public.wallet_credit_release(p_tx_id uuid, p_hunter_id uuid, p_amount numeric)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_amt     numeric := round(p_amount, 2);
  v_bounty  uuid;
  v_poster  uuid;
  v_reasons text[];
  v_held    boolean;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_credit_release: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'wallet_credit_release: amount must be positive (got %)', p_amount USING ERRCODE = '22023';
  END IF;

  SELECT bounty_id INTO v_bounty
    FROM public.wallet_transactions WHERE id = p_tx_id AND user_id = p_hunter_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release transaction % not found for user %', p_tx_id, p_hunter_id USING ERRCODE = 'P0002';
  END IF;

  v_reasons := public.wallet_release_hold_reasons(v_bounty, p_hunter_id);
  v_held := cardinality(v_reasons) > 0;

  PERFORM public.wallet_move(p_hunter_id, v_amt, CASE WHEN v_held THEN 0 ELSE v_amt END);

  UPDATE public.wallet_transactions
     SET withdrawable_delta = CASE WHEN v_held THEN 0 ELSE v_amt END,
         metadata = CASE WHEN v_held
                      THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('earnings_hold',
                             jsonb_build_object('reasons', to_jsonb(v_reasons), 'amount', v_amt, 'held_at', now()))
                      ELSE metadata END
   WHERE id = p_tx_id;

  IF v_held THEN
    SELECT COALESCE(b.poster_id, b.user_id) INTO v_poster FROM public.bounties b WHERE b.id = v_bounty;
    INSERT INTO public.trust_review_queue (kind, reason_code, bounty_id, poster_id, hunter_id, status, facts)
    VALUES ('wallet_earnings_hold', v_reasons[1], v_bounty, v_poster, p_hunter_id, 'open',
            jsonb_build_object('transaction_id', p_tx_id, 'amount', v_amt, 'reasons', to_jsonb(v_reasons)))
    ON CONFLICT ((facts ->> 'transaction_id')) WHERE kind = 'wallet_earnings_hold' DO NOTHING;
  END IF;

  RETURN v_held;
END;
$function$;

-- Credit an escrow refund row: each part back where it came from.
CREATE OR REPLACE FUNCTION public.wallet_credit_escrow_refund(p_refund_tx_id uuid, p_user_id uuid, p_amount numeric)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_amt          numeric := round(p_amount, 2);
  v_bounty       uuid;
  v_escrow_amt   numeric;
  v_escrow_delta numeric;
  v_escrow_found boolean := false;
  v_prev_total   numeric := 0;
  v_prev_earned  numeric := 0;
  v_added_left   numeric := 0;
  v_earned_left  numeric := 0;
  v_added_part   numeric;
  v_earned_part  numeric;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'wallet_credit_escrow_refund: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'wallet_credit_escrow_refund: amount must be positive (got %)', p_amount USING ERRCODE = '22023';
  END IF;

  SELECT bounty_id INTO v_bounty FROM public.wallet_transactions WHERE id = p_refund_tx_id;

  IF v_bounty IS NOT NULL THEN
    SELECT abs(e.amount), e.withdrawable_delta, true
      INTO v_escrow_amt, v_escrow_delta, v_escrow_found
      FROM public.wallet_transactions e
     WHERE e.bounty_id = v_bounty AND e.type = 'escrow' AND e.status = 'completed'
       AND e.user_id = p_user_id
     LIMIT 1;

    IF v_escrow_found THEN
      SELECT COALESCE(sum(r.amount), 0), COALESCE(sum(COALESCE(r.withdrawable_delta, 0)), 0)
        INTO v_prev_total, v_prev_earned
        FROM public.wallet_transactions r
       WHERE r.bounty_id = v_bounty AND r.user_id = p_user_id
         AND r.type = 'refund' AND r.status = 'completed' AND r.amount > 0
         AND r.id <> p_refund_tx_id;

      -- An escrow written before this migration has no recorded split; its
      -- refund is treated as added money (spendable only).
      v_earned_left := GREATEST(0, COALESCE(-v_escrow_delta, 0) - v_prev_earned);
      v_added_left  := GREATEST(0, (v_escrow_amt - COALESCE(-v_escrow_delta, 0)) - (v_prev_total - v_prev_earned));
    END IF;
  END IF;

  v_added_part  := LEAST(v_amt, v_added_left);
  v_earned_part := LEAST(v_amt - v_added_part, v_earned_left);

  PERFORM public.wallet_move(p_user_id, v_amt, v_earned_part);

  UPDATE public.wallet_transactions
     SET withdrawable_delta = v_earned_part,
         metadata = COALESCE(metadata, '{}'::jsonb)
                    || jsonb_build_object('returned_to',
                         jsonb_build_object('added', v_amt - v_earned_part, 'earned', v_earned_part))
   WHERE id = p_refund_tx_id;

  RETURN v_earned_part;
END;
$function$;

-- Earned money moving in or out with a withdrawal: a failed withdrawal coming
-- back (+), or an externally settled one being debited again (-).
CREATE OR REPLACE FUNCTION public.update_earned_balance(p_user_id uuid, p_amount numeric, p_transaction_id uuid DEFAULT NULL)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_amt numeric := round(p_amount, 2);
  v_new numeric;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'update_earned_balance: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF v_amt IS NULL THEN
    RAISE EXCEPTION 'update_earned_balance: amount is required' USING ERRCODE = '22023';
  END IF;

  SELECT m.new_balance INTO v_new FROM public.wallet_move(p_user_id, v_amt, v_amt) m;

  IF p_transaction_id IS NOT NULL THEN
    UPDATE public.wallet_transactions
       SET withdrawable_delta = COALESCE(withdrawable_delta, 0) + v_amt
     WHERE id = p_transaction_id AND user_id = p_user_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'update_earned_balance: transaction % not found for user %', p_transaction_id, p_user_id
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  RETURN v_new;
END;
$function$;

COMMENT ON FUNCTION public.update_earned_balance(uuid, numeric, uuid) IS
  'Moves balance and withdrawable_balance by the same signed amount and records it on the withdrawal row. Use for a failed withdrawal coming back, never for new money.';

-- ─── 7. Existing functions, rewritten on top of the primitive ──────────

-- update_balance: same signature, same errors. Unknown callers get the safe
-- rule: a credit is spendable only, a debit uses added money first.
CREATE OR REPLACE FUNCTION public.update_balance(p_user_id uuid, p_amount numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_new_balance NUMERIC;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'update_balance: backend-only function'
      USING ERRCODE = '42501';
  END IF;

  IF p_amount < 0 THEN
    v_new_balance := public.wallet_debit_spend(NULL, p_user_id, -p_amount);
  ELSE
    SELECT m.new_balance INTO v_new_balance FROM public.wallet_move(p_user_id, p_amount, 0) m;
  END IF;

  RETURN v_new_balance;
END;
$function$;

CREATE OR REPLACE FUNCTION public.withdraw_balance(p_user_id uuid, p_amount numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_balance         NUMERIC;
  v_withdrawable    NUMERIC;
  v_balance_on_hold NUMERIC;
  v_balance_frozen  BOOLEAN;
  v_created_at      TIMESTAMPTZ;
  v_available       NUMERIC;
  v_new_balance     NUMERIC;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  SELECT balance, withdrawable_balance, balance_on_hold, balance_frozen
    INTO v_balance, v_withdrawable, v_balance_on_hold, v_balance_frozen
    FROM public.profiles
   WHERE id = p_user_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile % not found', p_user_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_balance_frozen THEN
    RAISE EXCEPTION 'Balance is frozen for profile % due to an open Stripe dispute', p_user_id
      USING ERRCODE = 'P0001',
            HINT = 'Resolve all open Stripe disputes before withdrawing.';
  END IF;

  -- New accounts cannot cash out, whatever the balance.
  v_created_at := public.account_created_at(p_user_id);
  IF v_created_at IS NULL OR v_created_at > now() - interval '72 hours' THEN
    RAISE EXCEPTION 'account_too_new: withdrawals are not available yet for profile %', p_user_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Only earned money, less anything held by an open dispute.
  v_available := COALESCE(v_withdrawable, 0) - COALESCE(v_balance_on_hold, 0);

  IF v_available < p_amount THEN
    RAISE EXCEPTION
      'Insufficient withdrawable balance: balance=% withdrawable=% on_hold=% available=% requested=%',
      v_balance, v_withdrawable, v_balance_on_hold, v_available, p_amount
      USING ERRCODE = '23514',
            HINT = 'Only money earned from completed bounties can be cashed out.';
  END IF;

  SELECT m.new_balance INTO v_new_balance FROM public.wallet_move(p_user_id, -p_amount, -p_amount) m;

  RETURN v_new_balance;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_deposit(p_user_id uuid, p_amount numeric, p_payment_intent_id text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, tx_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tx_id UUID;
  v_claims jsonb;
  v_role text;
  v_caller uuid;
BEGIN
  -- Defense in depth: EXECUTE is service_role only.
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_role := v_claims ->> 'role';

  IF v_role IS NOT NULL AND v_role NOT IN ('service_role', 'supabase_admin') THEN
    BEGIN
      v_caller := (v_claims ->> 'sub')::uuid;
    EXCEPTION WHEN others THEN
      v_caller := NULL;
    END;
    IF v_caller IS NULL OR v_caller <> p_user_id THEN
      RAISE EXCEPTION 'apply_deposit: caller may not deposit to a different user'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'apply_deposit: amount must be positive (got %)', p_amount
      USING ERRCODE = '22023';
  END IF;

  IF p_payment_intent_id IS NULL OR btrim(p_payment_intent_id) = '' THEN
    RAISE EXCEPTION 'apply_deposit: payment intent id is required'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO wallet_transactions(
    user_id, type, amount, description, status, stripe_payment_intent_id, metadata,
    withdrawable_delta, created_at, updated_at
  ) VALUES (
    p_user_id, 'deposit', p_amount, 'Wallet deposit via Stripe', 'completed', p_payment_intent_id, p_metadata,
    0, NOW(), NOW()
  ) ON CONFLICT (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL) DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NOT NULL THEN
    -- Added money: spendable, never withdrawable.
    PERFORM public.wallet_move(p_user_id, p_amount, 0);
    -- Keep the depositor's first-seen IP before their sessions expire.
    PERFORM public.account_signup_ip(p_user_id);
    RETURN QUERY SELECT true, v_tx_id;
  ELSE
    RETURN QUERY SELECT false, NULL::UUID;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_escrow(p_user_id uuid, p_bounty_id uuid, p_amount numeric, p_description text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, transaction_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_existing_id uuid;
  v_tx_id       uuid;
  v_new_balance numeric;
  v_curr_balance numeric;
  v_claims jsonb;
  v_role text;
  v_caller uuid;
BEGIN
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_role := v_claims ->> 'role';

  IF v_role IS NOT NULL AND v_role NOT IN ('service_role', 'supabase_admin') THEN
    BEGIN
      v_caller := (v_claims ->> 'sub')::uuid;
    EXCEPTION WHEN others THEN
      v_caller := NULL;
    END;
    IF v_caller IS NULL OR v_caller <> p_user_id THEN
      RAISE EXCEPTION 'apply_escrow: caller may not escrow funds for another user'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'apply_escrow: amount must be positive (got %)', p_amount
      USING ERRCODE = '22023';
  END IF;

  SELECT wt.id INTO v_existing_id
  FROM public.wallet_transactions wt
  WHERE wt.bounty_id = p_bounty_id
    AND wt.type      = 'escrow'
    AND wt.status    = 'completed'
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    SELECT p.balance INTO v_curr_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT false, v_existing_id, v_curr_balance;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    p_user_id, p_bounty_id, 'escrow', -p_amount, p_description, 'completed', p_metadata
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    SELECT wt.id INTO v_tx_id
    FROM public.wallet_transactions wt
    WHERE wt.bounty_id = p_bounty_id
      AND wt.type      = 'escrow'
      AND wt.status    = 'completed'
    LIMIT 1;
    SELECT p.balance INTO v_curr_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT false, v_tx_id, v_curr_balance;
    RETURN;
  END IF;

  -- Added money first; records funded_from on the escrow row.
  v_new_balance := public.wallet_debit_spend(v_tx_id, p_user_id, p_amount);

  RETURN QUERY SELECT true, v_tx_id, v_new_balance;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_reserve_bounty_escrow()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_poster_id   uuid;
  v_amount      numeric;
  v_description text;
  v_tx_id       uuid;
  v_locked_id   uuid;
BEGIN
  IF COALESCE(NEW.payment_architecture_version, 1) = 2 THEN
    RETURN NEW;
  END IF;

  IF NEW.funding_mode = 'at_accept' THEN
    RETURN NEW;
  END IF;

  v_poster_id := COALESCE(NEW.poster_id, NEW.user_id);
  v_amount    := NEW.amount;

  IF NEW.is_for_honor IS TRUE OR v_amount IS NULL OR v_amount <= 0 THEN
    RETURN NEW;
  END IF;

  IF v_poster_id IS NULL THEN
    RAISE EXCEPTION 'Cannot reserve escrow: bounty has no poster_id/user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT id INTO v_locked_id
  FROM public.profiles
  WHERE id = v_poster_id
  FOR UPDATE;

  IF v_locked_id IS NULL THEN
    RAISE EXCEPTION 'Cannot reserve escrow: poster profile % not found', v_poster_id
      USING ERRCODE = 'P0002';
  END IF;

  v_description := 'Escrow for bounty: ' || COALESCE(NEW.title, NEW.id::text);

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    v_poster_id,
    NEW.id,
    'escrow',
    -v_amount,
    v_description,
    'completed',
    jsonb_build_object(
      'bounty_id',    NEW.id,
      'escrowed_at',  NOW(),
      'created_via',  'bounty_insert_trigger'
    )
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM public.wallet_debit_spend(v_tx_id, v_poster_id, v_amount);

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_release_tx(p_tx_id uuid, p_hunter_id uuid, p_amount numeric)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.wallet_transactions
  SET    status       = 'completed',
         updated_at   = NOW(),
         completed_at = NOW()
  WHERE  id         = p_tx_id
    AND  user_id    = p_hunter_id
    AND  status     = 'pending';

  IF FOUND THEN
    -- Earned money: withdrawable, unless the pair is new or linked.
    PERFORM public.wallet_credit_release(p_tx_id, p_hunter_id, p_amount);
    RETURN QUERY SELECT TRUE;
  ELSE
    RETURN QUERY SELECT FALSE;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_refund_tx(p_tx_id uuid, p_user_id uuid, p_amount numeric)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.wallet_transactions
  SET    status       = 'completed',
         updated_at   = NOW(),
         completed_at = NOW()
  WHERE  id         = p_tx_id
    AND  user_id    = p_user_id
    AND  status     = 'pending';

  IF FOUND THEN
    PERFORM public.wallet_credit_escrow_refund(p_tx_id, p_user_id, p_amount);
    RETURN QUERY SELECT TRUE;
  ELSE
    RETURN QUERY SELECT FALSE;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_release_wallet_escrow_for_dispute(p_dispute_id integer)
 RETURNS TABLE(applied boolean, transaction_id uuid, release_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id           UUID;
  v_dispute_status      TEXT;
  v_dispute_winner      TEXT;
  v_poster_id           UUID;
  v_hunter_id           UUID;
  v_bounty_amount       NUMERIC;
  v_is_for_honor        BOOLEAN;
  v_escrow_tx_id        UUID;
  v_escrow_tx_amount    NUMERIC;
  v_release_amount      NUMERIC;
  v_existing_settlement UUID;
  v_release_tx_id       UUID;
BEGIN
  IF auth.role() = 'authenticated' THEN
    IF COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin' THEN
      RAISE EXCEPTION 'Admin role required to release wallet escrow for a dispute'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT d.bounty_id, d.status, d.winner
    INTO v_bounty_id, v_dispute_status, v_dispute_winner
    FROM public.bounty_disputes d
   WHERE d.id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_dispute_status <> 'resolved_hunter_wins'
     OR COALESCE(v_dispute_winner, '') <> 'hunter' THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT b.user_id, b.amount, b.is_for_honor, b.accepted_by
    INTO v_poster_id, v_bounty_amount, v_is_for_honor, v_hunter_id
    FROM public.bounties b
   WHERE b.id = v_bounty_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bounty % not found for dispute %', v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF COALESCE(v_is_for_honor, FALSE)
     OR v_bounty_amount IS NULL
     OR v_bounty_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_hunter_id IS NULL THEN
    RAISE EXCEPTION 'Bounty % has no accepted_by hunter; cannot release funds for dispute %',
      v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0001';
  END IF;

  SELECT wt.id
    INTO v_existing_settlement
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type IN ('release', 'refund')
     AND wt.status = 'completed'
   LIMIT 1;

  IF v_existing_settlement IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_existing_settlement, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT wt.id, wt.amount
    INTO v_escrow_tx_id, v_escrow_tx_amount
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type      = 'escrow'
     AND wt.status    = 'completed'
   LIMIT 1;

  IF v_escrow_tx_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  v_release_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

  IF v_release_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, v_escrow_tx_id, NULL::NUMERIC;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    v_hunter_id,
    v_bounty_id,
    'release',
    v_release_amount,
    format('Dispute %s resolved in hunter''s favour; escrow released to hunter.', p_dispute_id),
    'completed',
    jsonb_build_object(
      'bounty_id',             v_bounty_id,
      'dispute_id',            p_dispute_id,
      'escrow_transaction_id', v_escrow_tx_id,
      'poster_id',             v_poster_id,
      'reason',                'dispute_resolved_hunter_wins',
      'released_at',           NOW()
    )
  )
  RETURNING id INTO v_release_tx_id;

  PERFORM public.wallet_credit_release(v_release_tx_id, v_hunter_id, v_release_amount);

  RETURN QUERY SELECT TRUE, v_release_tx_id, v_release_amount;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_refund_wallet_escrow_for_dispute(p_dispute_id integer)
 RETURNS TABLE(applied boolean, transaction_id uuid, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bounty_id          UUID;
  v_dispute_status     TEXT;
  v_dispute_winner     TEXT;
  v_poster_id          UUID;
  v_bounty_amount      NUMERIC;
  v_is_for_honor       BOOLEAN;
  v_escrow_tx_id       UUID;
  v_escrow_tx_amount   NUMERIC;
  v_refund_amount      NUMERIC;
  v_existing_settlement UUID;
  v_refund_tx_id       UUID;
BEGIN
  IF auth.role() = 'authenticated' THEN
    IF COALESCE((auth.jwt() -> 'app_metadata' ->> 'role'), '') <> 'admin' THEN
      RAISE EXCEPTION 'Admin role required to refund wallet escrow for a dispute'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT d.bounty_id, d.status, d.winner
    INTO v_bounty_id, v_dispute_status, v_dispute_winner
    FROM public.bounty_disputes d
   WHERE d.id = p_dispute_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute % not found', p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_dispute_status <> 'resolved_poster_wins'
     OR COALESCE(v_dispute_winner, '') <> 'poster' THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  IF v_bounty_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT b.user_id, b.amount, b.is_for_honor
    INTO v_poster_id, v_bounty_amount, v_is_for_honor
    FROM public.bounties b
   WHERE b.id = v_bounty_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bounty % not found for dispute %', v_bounty_id, p_dispute_id
      USING ERRCODE = 'P0002';
  END IF;

  IF COALESCE(v_is_for_honor, FALSE)
     OR v_bounty_amount IS NULL
     OR v_bounty_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT wt.id
    INTO v_existing_settlement
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type IN ('refund', 'release')
     AND wt.status = 'completed'
   LIMIT 1;

  IF v_existing_settlement IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_existing_settlement, NULL::NUMERIC;
    RETURN;
  END IF;

  SELECT wt.id, wt.amount
    INTO v_escrow_tx_id, v_escrow_tx_amount
    FROM public.wallet_transactions wt
   WHERE wt.bounty_id = v_bounty_id
     AND wt.type      = 'escrow'
     AND wt.status    = 'completed'
   LIMIT 1;

  IF v_escrow_tx_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC;
    RETURN;
  END IF;

  v_refund_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

  IF v_refund_amount <= 0 THEN
    RETURN QUERY SELECT FALSE, v_escrow_tx_id, NULL::NUMERIC;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, bounty_id, type, amount, description, status, metadata
  ) VALUES (
    v_poster_id,
    v_bounty_id,
    'refund',
    v_refund_amount,
    format('Dispute %s resolved in poster''s favour; escrow refunded.', p_dispute_id),
    'completed',
    jsonb_build_object(
      'bounty_id',            v_bounty_id,
      'dispute_id',           p_dispute_id,
      'escrow_transaction_id', v_escrow_tx_id,
      'reason',               'dispute_resolved_poster_wins',
      'refunded_at',          NOW()
    )
  )
  RETURNING id INTO v_refund_tx_id;

  PERFORM public.wallet_credit_escrow_refund(v_refund_tx_id, v_poster_id, v_refund_amount);

  RETURN QUERY SELECT TRUE, v_refund_tx_id, v_refund_amount;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_approve_bounty_cancellation(p_bounty_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS TABLE(bounty_status text, refund_applied boolean, refund_transaction_id uuid, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_bounty              public.bounties%rowtype;
  v_from                TEXT;
  v_recipient_id        UUID;
  v_escrow_tx_id        UUID;
  v_escrow_tx_amount    NUMERIC;
  v_existing_settlement UUID;
  v_refund_tx_id        UUID;
  v_refund_amount       NUMERIC;
  v_applied             BOOLEAN := FALSE;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO v_bounty FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bounty % not found', p_bounty_id USING ERRCODE = 'P0002';
  END IF;

  v_from := v_bounty.status::text;

  IF v_from NOT IN ('cancellation_requested', 'cancelled') THEN
    RAISE EXCEPTION 'cannot approve cancellation from status %', v_from
      USING ERRCODE = '22023';
  END IF;

  IF NOT COALESCE(v_bounty.is_for_honor, FALSE)
     AND COALESCE(v_bounty.amount, 0) > 0
     AND COALESCE(v_bounty.payment_architecture_version, 1) = 1
  THEN
    SELECT wt.id INTO v_existing_settlement
      FROM public.wallet_transactions wt
     WHERE wt.bounty_id = p_bounty_id
       AND wt.type   IN ('refund', 'release')
       AND wt.status IN ('completed', 'pending')
     LIMIT 1;

    IF v_existing_settlement IS NULL THEN
      SELECT wt.id, wt.amount, wt.user_id
        INTO v_escrow_tx_id, v_escrow_tx_amount, v_recipient_id
        FROM public.wallet_transactions wt
       WHERE wt.bounty_id = p_bounty_id
         AND wt.type      = 'escrow'
         AND wt.status    = 'completed'
       LIMIT 1;

      v_recipient_id := COALESCE(
        v_recipient_id, v_bounty.poster_id, v_bounty.user_id
      );
      v_refund_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

      IF v_escrow_tx_id IS NOT NULL
         AND v_refund_amount > 0
         AND v_recipient_id IS NOT NULL
      THEN
        INSERT INTO public.wallet_transactions (
          user_id, bounty_id, type, amount, description, status, metadata
        ) VALUES (
          v_recipient_id,
          p_bounty_id,
          'refund',
          v_refund_amount,
          'Refund for bounty ' || p_bounty_id::text || ': cancellation approved',
          'completed',
          jsonb_build_object(
            'bounty_id',             p_bounty_id,
            'escrow_transaction_id', v_escrow_tx_id,
            'reason',                COALESCE(p_reason, 'cancellation_approved'),
            'refund_percentage',     100,
            'original_escrow_amount', v_refund_amount,
            'approved_by',           auth.uid(),
            'refunded_at',           now()
          )
        )
        RETURNING id INTO v_refund_tx_id;

        PERFORM public.wallet_credit_escrow_refund(v_refund_tx_id, v_recipient_id, v_refund_amount);
        v_applied := TRUE;
      ELSE
        v_refund_amount := NULL;
      END IF;
    ELSE
      v_refund_tx_id  := v_existing_settlement;
      v_refund_amount := NULL;
    END IF;
  END IF;

  UPDATE public.bounty_cancellations AS bc
     SET status           = 'accepted',
         responder_id     = COALESCE(bc.responder_id, auth.uid()),
         response_message = COALESCE(
           bc.response_message,
           COALESCE(p_reason, 'Cancellation approved by support.')
         ),
         refund_amount    = COALESCE(bc.refund_amount, v_refund_amount),
         resolved_at      = COALESCE(bc.resolved_at, now())
   WHERE bc.bounty_id = p_bounty_id
     AND bc.status    = 'pending';

  IF v_from <> 'cancelled' THEN
    UPDATE public.bounties
       SET status = 'cancelled', updated_at = now()
     WHERE id = p_bounty_id;
  END IF;

  IF to_regprocedure(
       'public.record_bounty_event(text,text,text,uuid,uuid,timestamptz,numeric,text,jsonb)'
     ) IS NOT NULL THEN
    PERFORM public.record_bounty_event(
      'admin.cancellation_approved:' || p_bounty_id::text || ':'
        || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US'),
      'admin.cancellation_approved', 'system', p_bounty_id, auth.uid(), now(),
      v_refund_amount, NULL,
      jsonb_build_object(
        'from',           v_from,
        'to',             'cancelled',
        'reason',         p_reason,
        'refund_applied', v_applied,
        'refund_tx',      v_refund_tx_id
      ));
  END IF;

  RETURN QUERY SELECT 'cancelled'::TEXT, v_applied, v_refund_tx_id, v_refund_amount;
END;
$function$;

-- Stripe charge refunds (charge.refunded): a debit uses added money first.
CREATE OR REPLACE FUNCTION public.apply_refund(p_user_id uuid, p_amount numeric, p_stripe_refund_id text, p_stripe_charge_id text, p_description text DEFAULT 'Payment refunded'::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(applied boolean, tx_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx_id UUID;
BEGIN
  INSERT INTO public.wallet_transactions (
    user_id, type, amount, description, status, stripe_charge_id, stripe_refund_id,
    metadata, created_at, updated_at
  ) VALUES (
    p_user_id, 'refund', p_amount, p_description, 'completed', p_stripe_charge_id, p_stripe_refund_id,
    p_metadata, NOW(), NOW()
  )
  ON CONFLICT (stripe_refund_id) WHERE stripe_refund_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_tx_id;

  IF v_tx_id IS NULL THEN
    -- Existing refund_id: if it was previously failed, upgrade it to
    -- completed and apply the balance change now.
    UPDATE public.wallet_transactions
    SET amount = p_amount,
        description = p_description,
        status = 'completed',
        stripe_charge_id = p_stripe_charge_id,
        metadata = p_metadata,
        updated_at = NOW()
    WHERE stripe_refund_id = p_stripe_refund_id
      AND status = 'failed'
    RETURNING id INTO v_tx_id;

    IF v_tx_id IS NULL THEN
      -- True duplicate (already completed elsewhere).
      RETURN QUERY SELECT FALSE, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  -- wallet_move raises 23514 'Insufficient funds ...' (the webhook records a
  -- failed refund row for that) and P0002 for an unknown user.
  IF p_amount < 0 THEN
    PERFORM public.wallet_debit_spend(v_tx_id, p_user_id, -p_amount);
  ELSE
    PERFORM public.wallet_move(p_user_id, p_amount, 0);
    UPDATE public.wallet_transactions SET withdrawable_delta = 0 WHERE id = v_tx_id;
  END IF;

  RETURN QUERY SELECT TRUE, v_tx_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_dispute_loss_transaction(p_user_id uuid, p_amount numeric, p_description text, p_stripe_dispute_id text, p_stripe_payment_intent_id text)
 RETURNS TABLE(id uuid, user_id uuid, type text, amount numeric, description text, status text, metadata jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
DECLARE
  v_existing_id uuid;
  v_inserted_id uuid;
BEGIN
  IF p_stripe_dispute_id IS NOT NULL THEN
    SELECT wt.id INTO v_existing_id
    FROM public.wallet_transactions wt
    WHERE wt.type = 'dispute_loss'
      AND (wt.metadata->>'stripe_dispute_id') = p_stripe_dispute_id
      AND wt.status = 'completed'
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      RETURN QUERY
      SELECT wt.id, wt.user_id, wt.type::text, wt.amount, wt.description, wt.status::text, wt.metadata
      FROM public.wallet_transactions wt
      WHERE wt.id = v_existing_id;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.wallet_transactions AS wt (user_id, type, amount, description, status, metadata)
  VALUES (
    p_user_id,
    'dispute_loss',
    p_amount,
    p_description,
    'completed',
    jsonb_build_object('stripe_dispute_id', p_stripe_dispute_id, 'stripe_payment_intent_id', p_stripe_payment_intent_id)
  ) RETURNING wt.id INTO v_inserted_id;

  -- Raises on insufficient funds (23514) and rolls the row back with it.
  IF p_amount < 0 THEN
    PERFORM public.wallet_debit_spend(v_inserted_id, p_user_id, -p_amount);
  ELSE
    PERFORM public.wallet_move(p_user_id, p_amount, 0);
    UPDATE public.wallet_transactions wt SET withdrawable_delta = 0 WHERE wt.id = v_inserted_id;
  END IF;

  RETURN QUERY
  SELECT wt.id, wt.user_id, wt.type::text, wt.amount, wt.description, wt.status::text, wt.metadata
  FROM public.wallet_transactions wt
  WHERE wt.id = v_inserted_id;
END;
$function$;

-- admin_apply_balance_adjustment gains p_withdrawable (default false). Drop
-- the 6-argument version: keeping both makes a 6-argument call ambiguous.
DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid);

CREATE OR REPLACE FUNCTION public.admin_apply_balance_adjustment(
  p_admin_id uuid,
  p_user_id uuid,
  p_amount numeric,
  p_reason text,
  p_idempotency_key text,
  p_related_transaction_id uuid DEFAULT NULL::uuid,
  p_withdrawable boolean DEFAULT false
)
 RETURNS TABLE(transaction_id uuid, new_balance numeric, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_reason   text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_key      text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_wd       boolean := COALESCE(p_withdrawable, false);
  v_existing public.wallet_transactions%rowtype;
  v_tx_id    uuid;
  v_balance  numeric;
  v_delta    numeric;
BEGIN
  IF p_admin_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'admin and target user are required' USING ERRCODE = '22023';
  END IF;
  IF p_admin_id = p_user_id THEN
    RAISE EXCEPTION 'admins cannot adjust their own balance' USING ERRCODE = '42501';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason is required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) < 8 OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'idempotency key must be 8-200 characters' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 OR abs(p_amount) > 10000 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'amount must be non-zero, whole cents, and at most $10,000' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('admin_adjustment:' || p_user_id::text || ':' || v_key, 0));

  SELECT * INTO v_existing
    FROM public.wallet_transactions w
   WHERE w.user_id = p_user_id
     AND w.idempotency_key = v_key
     AND w.type = 'admin_adjustment'::public.wallet_tx_type_enum;

  IF FOUND THEN
    IF v_existing.amount <> p_amount
       OR COALESCE((v_existing.metadata ->> 'withdrawable')::boolean, false) <> v_wd THEN
      RAISE EXCEPTION 'idempotency key already used for a different adjustment' USING ERRCODE = '23505';
    END IF;
    SELECT p.balance INTO v_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT v_existing.id, v_balance, true;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, status, description, idempotency_key, metadata)
  VALUES (
    p_user_id,
    'admin_adjustment',
    p_amount,
    'completed',
    'Manual admin adjustment: ' || left(v_reason, 200),
    v_key,
    jsonb_build_object(
      'admin_user_id',          p_admin_id,
      'reason',                 v_reason,
      'related_transaction_id', p_related_transaction_id,
      'withdrawable',           v_wd
    )
  )
  RETURNING id INTO v_tx_id;

  -- wallet_move raises (and rolls everything back) for an unknown user, a
  -- balance that would go negative, or a withdrawable debit above what is
  -- withdrawable.
  IF p_amount > 0 THEN
    v_delta := CASE WHEN v_wd THEN p_amount ELSE 0 END;
    SELECT m.new_balance INTO v_balance FROM public.wallet_move(p_user_id, p_amount, v_delta) m;
    UPDATE public.wallet_transactions SET withdrawable_delta = v_delta WHERE id = v_tx_id;
  ELSIF v_wd THEN
    SELECT m.new_balance INTO v_balance FROM public.wallet_move(p_user_id, p_amount, p_amount) m;
    UPDATE public.wallet_transactions SET withdrawable_delta = p_amount WHERE id = v_tx_id;
  ELSE
    v_balance := public.wallet_debit_spend(v_tx_id, p_user_id, -p_amount);
  END IF;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_transaction_id, amount, reason, result, metadata)
  VALUES (
    p_admin_id, 'manual_balance_adjustment', p_user_id, p_related_transaction_id, p_amount, v_reason, 'success',
    jsonb_build_object('ledger_transaction_id', v_tx_id, 'new_balance', v_balance, 'idempotency_key', v_key,
                       'withdrawable', v_wd)
  );

  RETURN QUERY SELECT v_tx_id, v_balance, false;
END;
$function$;

CREATE OR REPLACE FUNCTION public.begin_legacy_withdrawal(p_user_id uuid, p_amount numeric, p_description text, p_payout_method text, p_idempotency_key text DEFAULT NULL::text, p_stripe_connect_account_id text DEFAULT NULL::text, p_instant_fee_amount numeric DEFAULT NULL::numeric, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(tx_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx_id UUID;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  IF p_payout_method NOT IN ('standard', 'instant') THEN
    RAISE EXCEPTION 'Unsupported payout method: %', p_payout_method
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.wallet_transactions (
    user_id, type, amount, description, status, payout_method, stripe_connect_account_id,
    idempotency_key, instant_fee_amount, metadata, withdrawable_delta
  )
  VALUES (
    p_user_id, 'withdrawal', -p_amount, p_description, 'pending', p_payout_method, p_stripe_connect_account_id,
    p_idempotency_key, p_instant_fee_amount, COALESCE(p_metadata, '{}'::jsonb), -round(p_amount, 2)
  )
  RETURNING id INTO v_tx_id;

  new_balance := public.withdraw_balance(p_user_id, p_amount);
  tx_id := v_tx_id;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fail_legacy_withdrawal(p_transaction_id uuid, p_user_id uuid, p_stripe_transfer_id text DEFAULT NULL::text, p_stripe_payout_id text DEFAULT NULL::text, p_metadata_patch jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(refunded boolean, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_amount NUMERIC;
  v_metadata JSONB;
BEGIN
  SELECT wt.amount, wt.metadata
    INTO v_amount, v_metadata
    FROM public.wallet_transactions wt
   WHERE wt.id = p_transaction_id
     AND wt.user_id = p_user_id
     AND wt.type = 'withdrawal'
     AND wt.status = 'pending'
   FOR UPDATE;

  IF NOT FOUND THEN
    refunded := FALSE;
    refund_amount := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  refund_amount := ABS(v_amount);
  -- Earned money comes back as earned money.
  PERFORM public.wallet_move(p_user_id, refund_amount, refund_amount);

  UPDATE public.wallet_transactions
     SET status = 'failed',
         stripe_transfer_id = COALESCE(p_stripe_transfer_id, stripe_transfer_id),
         stripe_payout_id = COALESCE(p_stripe_payout_id, stripe_payout_id),
         updated_at = NOW(),
         metadata = COALESCE(v_metadata, '{}'::jsonb) || COALESCE(p_metadata_patch, '{}'::jsonb),
         withdrawable_delta = COALESCE(withdrawable_delta, 0) + refund_amount
   WHERE id = p_transaction_id;

  refunded := TRUE;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.retry_failed_withdrawal(p_transaction_id uuid, p_user_id uuid, p_amount numeric)
 RETURNS TABLE(tx_id uuid, new_balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive, got %', p_amount
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.wallet_transactions
     SET status = 'pending',
         stripe_transfer_id = NULL,
         stripe_payout_id = NULL,
         updated_at = NOW(),
         withdrawable_delta = COALESCE(withdrawable_delta, 0) - round(p_amount, 2),
         metadata = (
           COALESCE(metadata, '{}'::jsonb)
           - 'payout_status'
           - 'payout_failure_code'
           - 'payout_failure_message'
           - 'payout_id'
           - 'payout_creation_failed'
           || jsonb_build_object('retry_reserved_at', NOW())
         )
   WHERE id = p_transaction_id
     AND user_id = p_user_id
     AND type = 'withdrawal'
     AND status = 'failed';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Failed withdrawal % not found for user %', p_transaction_id, p_user_id
      USING ERRCODE = 'P0002';
  END IF;

  new_balance := public.withdraw_balance(p_user_id, p_amount);
  tx_id := p_transaction_id;
  RETURN NEXT;
END;
$function$;

-- ─── 8. Payment velocity ───────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.record_payment_failure(
  p_user_id           uuid,
  p_stripe_event_id   text,
  p_payment_intent_id text,
  p_purpose           text,
  p_failure_code      text,
  p_decline_code      text,
  p_is_fraud          boolean
)
RETURNS TABLE(suspended boolean, fraud_declines integer, top_up_failures integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_fraud     integer;
  v_topups    integer;
  v_suspended boolean := false;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'record_payment_failure: backend-only function' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL OR p_stripe_event_id IS NULL THEN
    RAISE EXCEPTION 'record_payment_failure: user and event id are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.wallet_payment_failures
    (user_id, stripe_event_id, payment_intent_id, purpose, failure_code, decline_code, is_fraud)
  VALUES
    (p_user_id, p_stripe_event_id, p_payment_intent_id, p_purpose, p_failure_code, p_decline_code,
     COALESCE(p_is_fraud, false))
  ON CONFLICT (stripe_event_id) DO NOTHING;

  SELECT count(*) FILTER (WHERE f.is_fraud)::int,
         count(*) FILTER (WHERE f.purpose = 'wallet_deposit')::int
    INTO v_fraud, v_topups
    FROM public.wallet_payment_failures f
   WHERE f.user_id = p_user_id
     AND f.created_at > now() - interval '24 hours';

  IF v_fraud >= 2 OR v_topups >= 3 THEN
    UPDATE public.profiles
       SET account_status = 'suspended', updated_at = now()
     WHERE id = p_user_id AND account_status = 'active';
    v_suspended := FOUND;

    INSERT INTO public.trust_review_queue (kind, reason_code, poster_id, status, facts)
    VALUES ('payment_velocity',
            CASE WHEN v_fraud >= 2 THEN 'fraud_declines' ELSE 'top_up_failures' END,
            p_user_id, 'open',
            jsonb_build_object('fraud_declines_24h', v_fraud, 'top_up_failures_24h', v_topups,
                               'last_payment_intent_id', p_payment_intent_id,
                               'suspended_by_rule', v_suspended))
    ON CONFLICT (poster_id) WHERE kind = 'payment_velocity' AND status <> 'resolved' DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_suspended, v_fraud, v_topups;
END;
$function$;

-- ─── 9. Return unspent added money to the card ─────────────────────────

-- Earnings credited under an earnings hold that no admin has cleared yet
-- (admin_clear_earnings_hold stamps metadata.earnings_hold.cleared_at on the
-- release row). They sit in balance - withdrawable_balance like added money,
-- but they are not money the user added: they stay spendable in the app and
-- can neither be cashed out nor returned to a card until the hold is cleared.
-- Read from the release rows rather than the review row, so closing a review
-- any other way leaves the money held.
CREATE OR REPLACE FUNCTION public.wallet_uncleared_earnings_hold(p_user_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(sum((t.metadata -> 'earnings_hold' ->> 'amount')::numeric), 0)
    FROM public.wallet_transactions t
   WHERE t.user_id = p_user_id
     AND t.type = 'release'
     AND t.status = 'completed'
     AND t.metadata ? 'earnings_hold'
     AND NOT ((t.metadata -> 'earnings_hold') ? 'cleared_at');
$function$;

CREATE OR REPLACE FUNCTION public.begin_wallet_card_refund(
  p_user_id     uuid,
  p_amount      numeric DEFAULT NULL,
  p_window_days integer DEFAULT 180
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_p           record;
  v_refundable  numeric;
  v_target      numeric;
  v_left        numeric;
  v_support     numeric := 0;
  v_alloc       numeric;
  v_tx_id       uuid;
  v_allocations jsonb := '[]'::jsonb;
  d             record;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'begin_wallet_card_refund: backend-only function' USING ERRCODE = '42501';
  END IF;

  SELECT balance, withdrawable_balance, COALESCE(balance_on_hold, 0) AS on_hold,
         COALESCE(balance_frozen, false) AS frozen, account_status
    INTO v_p
    FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
  END IF;
  IF COALESCE(v_p.account_status, 'active') <> 'active' THEN
    RAISE EXCEPTION 'account_not_active: card refunds are not available for this account' USING ERRCODE = '42501';
  END IF;
  IF v_p.frozen THEN
    RAISE EXCEPTION 'Balance is frozen for profile % due to an open Stripe dispute', p_user_id USING ERRCODE = 'P0001';
  END IF;

  -- Unspent ADDED money only: held earnings are excluded (see
  -- wallet_uncleared_earnings_hold).
  v_refundable := GREATEST(0, v_p.balance - v_p.withdrawable_balance - v_p.on_hold
                              - public.wallet_uncleared_earnings_hold(p_user_id));
  v_target := round(COALESCE(p_amount, v_refundable), 2);
  IF v_target <= 0 THEN
    RAISE EXCEPTION 'nothing_to_refund: no unspent added money' USING ERRCODE = '22023';
  END IF;
  IF v_target > v_refundable THEN
    RAISE EXCEPTION 'refund_exceeds_unspent: requested % but % can be returned', v_target, v_refundable
      USING ERRCODE = '23514';
  END IF;

  v_left := v_target;

  FOR d IN
    SELECT dep.id, dep.stripe_payment_intent_id, dep.amount, dep.created_at,
           dep.amount - COALESCE((
             SELECT sum(-r.amount) FROM public.wallet_transactions r
              WHERE r.user_id = p_user_id AND r.type = 'refund'
                AND r.status IN ('pending', 'completed')
                AND r.metadata ->> 'deposit_tx_id' = dep.id::text), 0) AS remaining
      FROM public.wallet_transactions dep
     WHERE dep.user_id = p_user_id
       AND dep.type = 'deposit'
       AND dep.status = 'completed'
       AND dep.stripe_payment_intent_id IS NOT NULL
     ORDER BY dep.created_at DESC
  LOOP
    EXIT WHEN v_left <= 0;
    CONTINUE WHEN d.remaining <= 0;
    v_alloc := LEAST(d.remaining, v_left);

    IF d.created_at < now() - make_interval(days => p_window_days) THEN
      -- Too old to send back to the card from here: support handles it.
      v_support := v_support + v_alloc;
    ELSE
      INSERT INTO public.wallet_transactions
        (user_id, type, amount, description, status, withdrawable_delta, metadata)
      VALUES
        (p_user_id, 'refund', -v_alloc, 'Returned to your card', 'pending', 0,
         jsonb_build_object('purpose', 'wallet_refund_to_card',
                            'deposit_tx_id', d.id,
                            'payment_intent_id', d.stripe_payment_intent_id))
      RETURNING id INTO v_tx_id;

      PERFORM public.wallet_move(p_user_id, -v_alloc, 0);

      v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
        'tx_id', v_tx_id, 'payment_intent_id', d.stripe_payment_intent_id,
        'deposit_tx_id', d.id, 'amount', v_alloc));
    END IF;
    v_left := v_left - v_alloc;
  END LOOP;

  -- Unspent money that no card deposit accounts for also goes to support.
  v_support := v_support + GREATEST(0, v_left);

  RETURN jsonb_build_object(
    'requested', v_target,
    'refundable_before', v_refundable,
    'allocations', v_allocations,
    'support_amount', v_support
  );
END;
$function$;

-- Settle one pending card-refund row. Idempotent; a failed or canceled
-- refund puts the money back as added (spendable) money.
CREATE OR REPLACE FUNCTION public.complete_wallet_card_refund(p_tx_id uuid, p_stripe_refund_id text, p_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_row public.wallet_transactions%rowtype;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    RAISE EXCEPTION 'complete_wallet_card_refund: backend-only function' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row FROM public.wallet_transactions
   WHERE id = p_tx_id AND type = 'refund' AND metadata ->> 'purpose' = 'wallet_refund_to_card'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'card refund % not found', p_tx_id USING ERRCODE = 'P0002';
  END IF;

  IF p_status IN ('failed', 'canceled') THEN
    IF v_row.status = 'failed' THEN
      RETURN 'failed';
    END IF;
    PERFORM public.wallet_move(v_row.user_id, abs(v_row.amount), 0);
    UPDATE public.wallet_transactions
       SET status = 'failed',
           stripe_refund_id = COALESCE(stripe_refund_id, p_stripe_refund_id),
           metadata = metadata || jsonb_build_object('stripe_refund_status', p_status)
     WHERE id = p_tx_id;
    RETURN 'failed';
  END IF;

  IF p_status IN ('succeeded', 'pending', 'requires_action') THEN
    IF v_row.status = 'failed' THEN
      -- Already put back: never take it twice.
      RETURN 'failed';
    END IF;
    UPDATE public.wallet_transactions
       SET status = 'completed',
           completed_at = COALESCE(completed_at, now()),
           stripe_refund_id = COALESCE(stripe_refund_id, p_stripe_refund_id),
           metadata = metadata || jsonb_build_object('stripe_refund_status', p_status)
     WHERE id = p_tx_id;
    RETURN 'completed';
  END IF;

  RAISE EXCEPTION 'complete_wallet_card_refund: unknown status %', p_status USING ERRCODE = '22023';
END;
$function$;

-- ─── 10. Admin: clear an earnings hold ─────────────────────────────────

CREATE OR REPLACE FUNCTION public.admin_clear_earnings_hold(p_review_id uuid, p_note text DEFAULT NULL)
RETURNS TABLE(moved numeric, new_withdrawable numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_q     public.trust_review_queue%rowtype;
  v_user  uuid;
  v_tx    uuid;
  v_held  numeric;
  v_b     numeric;
  v_w     numeric;
  v_move  numeric;
  v_admin uuid := auth.uid();
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO v_q FROM public.trust_review_queue
   WHERE id = p_review_id AND kind = 'wallet_earnings_hold' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'earnings hold % not found', p_review_id USING ERRCODE = 'P0002';
  END IF;

  v_user := v_q.hunter_id;
  v_tx   := NULLIF(v_q.facts ->> 'transaction_id', '')::uuid;
  v_held := COALESCE((v_q.facts ->> 'amount')::numeric, 0);

  SELECT balance, withdrawable_balance INTO v_b, v_w
    FROM public.profiles WHERE id = v_user FOR UPDATE;

  IF v_q.status = 'resolved' THEN
    RETURN QUERY SELECT 0::numeric, v_w;
    RETURN;
  END IF;

  -- Never more than the hunter still holds as spendable-only money.
  v_move := GREATEST(0, LEAST(v_held, v_b - v_w));

  IF v_move > 0 THEN
    SELECT m.new_withdrawable INTO v_w FROM public.wallet_move(v_user, 0, v_move) m;
    INSERT INTO public.wallet_transactions
      (user_id, bounty_id, type, amount, status, description, idempotency_key, withdrawable_delta, metadata)
    VALUES
      (v_user, v_q.bounty_id, 'admin_adjustment', 0, 'completed', 'Earnings hold cleared',
       'earnings_hold_cleared:' || p_review_id::text, v_move,
       jsonb_build_object('admin_user_id', v_admin, 'reason', 'earnings_hold_cleared',
                          'review_id', p_review_id, 'release_transaction_id', v_tx,
                          'withdrawable', true, 'note', p_note));
  END IF;

  -- The release row is what card refunds read: once cleared, these earnings
  -- are no longer held (wallet_uncleared_earnings_hold).
  IF v_tx IS NOT NULL THEN
    UPDATE public.wallet_transactions
       SET metadata = jsonb_set(metadata, '{earnings_hold,cleared_at}', to_jsonb(now()))
     WHERE id = v_tx AND user_id = v_user AND metadata ? 'earnings_hold';
  END IF;

  UPDATE public.trust_review_queue
     SET status = 'resolved', resolution = 'released_by_support', resolution_source = 'admin',
         resolved_at = now(), resolved_by = v_admin,
         notes = COALESCE(p_note, notes), updated_at = now()
   WHERE id = p_review_id;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_transaction_id, amount, reason, result, metadata)
  VALUES
    (v_admin, 'clear_earnings_hold', v_user, v_tx, v_move,
     COALESCE(NULLIF(btrim(p_note), ''), 'Earnings hold cleared'), 'success',
     jsonb_build_object('review_id', p_review_id, 'held_amount', v_held));

  RETURN QUERY SELECT v_move, v_w;
END;
$function$;

-- ─── 11. Grants ────────────────────────────────────────────────────────
-- Supabase grants EXECUTE on new public functions to anon directly, so
-- REVOKE FROM PUBLIC alone is not enough. Staging also had anon/authenticated
-- EXECUTE on apply_refund, apply_release_tx and withdraw_balance; this
-- converges both environments.

DO $grants$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.wallet_move(uuid, numeric, numeric)',
    'public.wallet_debit_spend(uuid, uuid, numeric)',
    'public.account_created_at(uuid)',
    'public.account_signup_ip(uuid)',
    'public.wallet_release_hold_reasons(uuid, uuid)',
    'public.wallet_credit_release(uuid, uuid, numeric)',
    'public.wallet_credit_escrow_refund(uuid, uuid, numeric)',
    'public.update_earned_balance(uuid, numeric, uuid)',
    'public.update_balance(uuid, numeric)',
    'public.withdraw_balance(uuid, numeric)',
    'public.apply_deposit(uuid, numeric, text, jsonb)',
    'public.apply_escrow(uuid, uuid, numeric, text, jsonb)',
    'public.fn_reserve_bounty_escrow()',
    'public.apply_release_tx(uuid, uuid, numeric)',
    'public.apply_refund_tx(uuid, uuid, numeric)',
    'public.apply_refund(uuid, numeric, text, text, text, jsonb)',
    'public.apply_dispute_loss_transaction(uuid, numeric, text, text, text)',
    'public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean)',
    'public.begin_legacy_withdrawal(uuid, numeric, text, text, text, text, numeric, jsonb)',
    'public.fail_legacy_withdrawal(uuid, uuid, text, text, jsonb)',
    'public.retry_failed_withdrawal(uuid, uuid, numeric)',
    'public.record_payment_failure(uuid, text, text, text, text, text, boolean)',
    'public.wallet_uncleared_earnings_hold(uuid)',
    'public.begin_wallet_card_refund(uuid, numeric, integer)',
    'public.complete_wallet_card_refund(uuid, text, text)',
    'public.prevent_client_writes_to_protected_profile_columns()',
    'public.fn_profiles_withdrawable_follow_balance()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;

  -- Called by signed-in admins; each checks the admin role itself.
  FOREACH f IN ARRAY ARRAY[
    'public.admin_clear_earnings_hold(uuid, text)',
    'public.admin_approve_bounty_cancellation(uuid, text)',
    'public.fn_release_wallet_escrow_for_dispute(integer)',
    'public.fn_refund_wallet_escrow_for_dispute(integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f);
  END LOOP;
END
$grants$;

COMMIT;
