-- =====================================================================
-- A poster's "delete" keeps the bounty row (OPS-08, audit decision 9).
--
-- BEFORE (staging and prod, read 2026-12-11)
--   bountyService.delete() sent a hard DELETE. bounties_delete_owner let the
--   poster delete any row they posted, and fn_bounties_guard_lifecycle only
--   refused it once a helper was committed. bounty_requests CASCADEs, so
--   every offer went with it and no helper was told. The client only fell
--   back to status = 'deleted' when a payment row's FK refused the DELETE
--   (23503); that is why prod already has 46 'deleted' rows.
--
-- WHAT THIS DOES
--   1. bounties.deleted_at: set by the server when a row becomes 'deleted',
--      cleared if an admin restores it. Not writable by clients.
--   2. Deleting is refused while money is held on the job:
--      fn_bounty_unsettled_escrow_reason() is set (SQLSTATE 55000, the same
--      code admin_set_bounty_status uses). One exception: a Stripe refund
--      already accepted (refund_pending). Cancel and refund deletes right
--      after Stripe accepts the refund, and that money is already on its way
--      back. Nothing here refunds or moves money.
--   3. Once deleted, only an admin (or the server) can change the status.
--      Before this a poster could set 'deleted' -> 'open' and relist a job
--      whose offers had been closed.
--   4. A client DELETE on bounties is refused with SQLSTATE 23503, the code
--      every shipped build (since 2026-08-16) already answers by setting
--      status = 'deleted' instead. Old builds therefore soft-delete without
--      an update; new builds never send a DELETE. service_role and direct
--      postgres sessions can still delete.
--   5. bounty_requests.rejection_source accepts 'poster_deleted' (used by
--      20261211170100).
--
-- Not changed: RLS. bounties_select_authenticated still returns 'deleted'
-- rows; the app hides them (feed and search ask for 'open', management lists
-- drop 'deleted', bountyService.getById returns null for them). Hiding them
-- in RLS would break the client's own UPDATE ... RETURNING.
--
-- DOWN
--   DROP TRIGGER IF EXISTS trg_bounties_a_keep_row_on_delete ON public.bounties;
--   DROP TRIGGER IF EXISTS trg_bounties_soft_delete ON public.bounties;
--   DROP FUNCTION IF EXISTS public.fn_bounties_keep_row_on_delete();
--   DROP FUNCTION IF EXISTS public.fn_bounties_soft_delete();
--   ALTER TABLE public.bounty_requests DROP CONSTRAINT bounty_requests_rejection_source_check;
--   ALTER TABLE public.bounty_requests ADD CONSTRAINT bounty_requests_rejection_source_check
--     CHECK (rejection_source IS NULL OR rejection_source = ANY (ARRAY['poster','system_expiry',
--       'system_bounty_closed','system_poster_absent','system_hunter_cancelled']));
--     (fails while any row has 'poster_deleted': map those to 'system_bounty_closed' first)
--   ALTER TABLE public.bounties DROP COLUMN IF EXISTS deleted_at;
-- =====================================================================

ALTER TABLE public.bounties ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

COMMENT ON COLUMN public.bounties.deleted_at IS
  'When the bounty became status=deleted (server time). NULL for rows deleted before 2026-12-11: their time is in bounty_events.';

ALTER TABLE public.bounty_requests DROP CONSTRAINT IF EXISTS bounty_requests_rejection_source_check;
ALTER TABLE public.bounty_requests ADD CONSTRAINT bounty_requests_rejection_source_check
  CHECK (rejection_source IS NULL OR rejection_source = ANY (ARRAY[
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent',
    'system_hunter_cancelled', 'poster_deleted'
  ]));

-- SECURITY DEFINER because fn_bounty_unsettled_escrow_reason is not granted to
-- authenticated. Inside a definer function current_user is the owner, so a
-- client is recognised by the session's role setting, which PostgREST sets
-- and a definer call does not change (checked on staging 2026-12-11). This is
-- stricter than fn_bounties_guard_lifecycle: a SECURITY DEFINER RPC that a
-- user calls also counts as the client here.
CREATE OR REPLACE FUNCTION public.fn_bounties_soft_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_client boolean;
  v_held   text;
BEGIN
  v_client := COALESCE(current_setting('role', true), '') IN ('authenticated', 'anon');

  IF NEW.status::text = 'deleted' AND OLD.status::text IS DISTINCT FROM 'deleted' THEN
    v_held := public.fn_bounty_unsettled_escrow_reason(OLD.id);
    IF v_held IS NOT NULL AND v_held <> 'stripe_payment_refund_pending' THEN
      RAISE EXCEPTION 'bounty_delete_blocked_money_held: %', v_held
        USING ERRCODE = '55000',
              HINT = 'Money is held on this job. Cancel it instead: cancelling returns the money. Deleting never refunds.';
    END IF;
    NEW.deleted_at := now();
    RETURN NEW;
  END IF;

  IF OLD.status::text = 'deleted' AND NEW.status::text IS DISTINCT FROM 'deleted' THEN
    IF v_client AND NOT public.is_admin() THEN
      RAISE EXCEPTION 'bounty_deleted_is_final'
        USING ERRCODE = '42501',
              HINT = 'A deleted bounty cannot be reopened. Post it again instead.';
    END IF;
    NEW.deleted_at := NULL;
    RETURN NEW;
  END IF;

  -- Any other update: deleted_at stays as the server set it.
  IF v_client AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    NEW.deleted_at := OLD.deleted_at;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fn_bounties_soft_delete() IS
  'BEFORE UPDATE on bounties: stamps deleted_at, refuses delete while money is held (55000), keeps deleted final for non-admins.';

DROP TRIGGER IF EXISTS trg_bounties_soft_delete ON public.bounties;
CREATE TRIGGER trg_bounties_soft_delete
  BEFORE UPDATE ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_bounties_soft_delete();

-- A row INSERTed as 'deleted' is not a path any client has (the insert policy
-- requires 'open'), so INSERT is not covered.

CREATE OR REPLACE FUNCTION public.fn_bounties_keep_row_on_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- The session role, not current_user, so a SECURITY DEFINER function a user
  -- calls (e.g. handle_user_deletion_cleanup_hard, which anon can EXECUTE)
  -- cannot erase rows either. service_role and direct postgres sessions can.
  IF COALESCE(current_setting('role', true), '') IN ('authenticated', 'anon') THEN
    -- 23503 on purpose: every shipped build answers it by setting
    -- status = 'deleted' (bountyService.delete's FK fallback).
    RAISE EXCEPTION 'bounty_rows_are_kept: set status to deleted instead'
      USING ERRCODE = '23503',
            HINT = 'Bounties are soft-deleted. Update status to ''deleted''.';
  END IF;
  RETURN OLD;
END;
$$;

COMMENT ON FUNCTION public.fn_bounties_keep_row_on_delete() IS
  'BEFORE DELETE on bounties: clients cannot erase a bounty row; 23503 steers shipped builds to status=deleted.';

-- Named to sort before trg_bounties_guard_lifecycle, so a client always gets
-- 23503 first; its fallback UPDATE then meets the lifecycle guard as usual.
DROP TRIGGER IF EXISTS trg_bounties_a_keep_row_on_delete ON public.bounties;
CREATE TRIGGER trg_bounties_a_keep_row_on_delete
  BEFORE DELETE ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_bounties_keep_row_on_delete();

REVOKE ALL ON FUNCTION public.fn_bounties_soft_delete() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_bounties_keep_row_on_delete() FROM PUBLIC, anon, authenticated;
