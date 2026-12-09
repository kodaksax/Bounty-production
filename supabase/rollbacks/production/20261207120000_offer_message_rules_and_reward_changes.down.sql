-- Rollback for 20261207120000_offer_message_rules_and_reward_changes.sql
--
-- Removes the offer-message rules (1,000-character CHECK, contact-details
-- trigger) and the reward-change guard and RPCs, and restores the funding
-- guard's freeze on amount once anyone has offered. No rows are changed.
-- Ship an app build without the "Change reward" control first, or it will
-- show "Couldn't load" once rpc_bounty_reward_status is gone.

BEGIN;

-- Restore the funding guard's offer freeze exactly as 20260915061000 left it.
CREATE OR REPLACE FUNCTION public.fn_bounties_enforce_funding_before_work()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_funding  boolean;
  v_has_requests boolean;
BEGIN
  -- funding_mode is immutable. Otherwise the guard below could be sidestepped
  -- by first flipping the row back to 'at_post'.
  IF NEW.funding_mode IS DISTINCT FROM OLD.funding_mode THEN
    RAISE EXCEPTION 'bounty_funding_mode_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.payment_architecture_version IS DISTINCT FROM OLD.payment_architecture_version THEN
    RAISE EXCEPTION 'bounty_payment_architecture_version_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    WHERE (
      COALESCE(NEW.payment_architecture_version, 1) = 1
      AND EXISTS (
        SELECT 1 FROM public.wallet_transactions wt
        WHERE wt.bounty_id = NEW.id
          AND wt.type      = 'escrow'
          AND wt.status    = 'completed'
      )
    ) OR (
      COALESCE(NEW.payment_architecture_version, 1) = 2
      AND EXISTS (
        SELECT 1 FROM public.bounty_payments bp
        WHERE bp.bounty_id = NEW.id
          AND bp.status IN ('authorized', 'captured', 'release_pending', 'refund_pending', 'released', 'refunded', 'canceled')
      )
    ) OR (
      COALESCE(NEW.payment_architecture_version, 1) = 3
      AND EXISTS (
        SELECT 1 FROM public.bounty_v3_funding bf
        WHERE bf.bounty_id = NEW.id
          AND bf.state IN ('authorized', 'awaiting_hunter_onboarding', 'capturing', 'released', 'expired', 'canceled')
      )
    )
  ) INTO v_has_funding;

  -- Price/terms freeze. Once escrow exists, release/refund settle against
  -- whatever was actually escrowed — true for a legacy at_post bounty exactly
  -- as much as a deferred at_accept one. Checked unconditionally, before the
  -- at_accept-only logic below, so it can never be skipped by funding_mode.
  IF v_has_funding THEN
    IF NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'bounty_amount_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.is_for_honor IS DISTINCT FROM OLD.is_for_honor THEN
      RAISE EXCEPTION 'bounty_honor_flag_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    -- Trust-tier / ID-verification requirement freeze. A hunter applied or
    -- was accepted on the strength of this promise; it cannot be quietly
    -- withdrawn once money is on the line.
    IF NEW.requires_id_verified IS DISTINCT FROM OLD.requires_id_verified THEN
      RAISE EXCEPTION 'bounty_id_requirement_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.trust_tier IS DISTINCT FROM OLD.trust_tier THEN
      RAISE EXCEPTION 'bounty_trust_tier_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.funding_mode <> 'at_accept' THEN
    RETURN NEW;
  END IF;

  -- Pre-escrow, at_accept only: editing stays open while nobody has applied
  -- yet, which is what a poster fixing a typo actually needs. Once
  -- applications exist, the amount hunters evaluated must be the amount that
  -- gets escrowed.
  IF NOT v_has_funding THEN
    SELECT EXISTS (
      SELECT 1 FROM public.bounty_requests br WHERE br.bounty_id = NEW.id
    ) INTO v_has_requests;

    IF v_has_requests THEN
      IF NEW.amount IS DISTINCT FROM OLD.amount THEN
        RAISE EXCEPTION 'bounty_amount_locked_by_applications'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.is_for_honor IS DISTINCT FROM OLD.is_for_honor THEN
        RAISE EXCEPTION 'bounty_honor_flag_locked_by_applications'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- THE invariant: no work state without funding. Unchanged, at_accept only.
  IF NEW.status::text IN ('in_progress', 'completed', 'cancellation_requested')
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE  = '23514',
            HINT     = 'Escrow must be reserved before this bounty can enter work. '
                       'Accept the hunter via fn_accept_bounty_request, which reserves '
                       'escrow in the same transaction.';
  END IF;

  IF NEW.accepted_by IS NOT NULL
     AND NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE = '23514',
            HINT    = 'A hunter cannot be assigned to an unfunded bounty.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a01_bounties_guard_reward_change ON public.bounties;
DROP FUNCTION IF EXISTS public.rpc_set_bounty_reward(uuid, numeric, numeric);
DROP FUNCTION IF EXISTS public.rpc_bounty_reward_status(uuid);
DROP FUNCTION IF EXISTS public.fn_bounties_guard_reward_change();
DROP FUNCTION IF EXISTS public.fn_bounty_reward_block_reason(uuid, numeric, boolean);

DROP TRIGGER IF EXISTS a01_bounty_requests_message_rules ON public.bounty_requests;
DROP FUNCTION IF EXISTS public.fn_bounty_requests_message_rules();
DROP FUNCTION IF EXISTS public.fn_application_contact_info_kinds(text);
ALTER TABLE public.bounty_requests DROP CONSTRAINT IF EXISTS bounty_requests_message_length;

COMMENT ON COLUMN public.bounty_requests.message IS
  'Optional application message or pitch from the hunter when applying for a bounty';

COMMIT;
