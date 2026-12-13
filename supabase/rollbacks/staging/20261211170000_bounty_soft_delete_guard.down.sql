-- Rollback for 20261211170000_bounty_soft_delete_guard.sql
-- Roll back 20261211170100 first.
--
-- READ BEFORE RUNNING
--   * This removes the held-money guard. Without it, a poster can set a job
--     to 'deleted' while money is held on it: the old FK fallback and the
--     PR #1124 client both send UPDATE status = 'deleted'. If a #1124 build is
--     live, ship a fix before rolling back, or accept that risk.
--   * Clients can hard-DELETE bounty rows again (bounties_delete_owner plus
--     fn_bounties_guard_lifecycle, as before 2026-12-11).
--   * deleted_at is dropped, and with it the server's delete timestamps.
--     bounty_events still holds the history.
--   * The rejection_source CHECK cannot be restored while any row says
--     'poster_deleted'. Relabel those rows first (same meaning as before
--     this migration: the job went away under the offer):
--       UPDATE public.bounty_requests
--          SET rejection_source = 'system_bounty_closed'
--        WHERE rejection_source = 'poster_deleted';
--   * The restored CHECK keeps 'system_hunter_cancelled' (main's
--     20261210130000). Staging did not have that migration on 2026-12-13, so
--     on staging this is a harmless superset of the pre-migration list.

BEGIN;

DROP TRIGGER IF EXISTS trg_bounties_a_keep_row_on_delete ON public.bounties;
DROP TRIGGER IF EXISTS trg_bounties_soft_delete ON public.bounties;
DROP FUNCTION IF EXISTS public.fn_bounties_keep_row_on_delete();
DROP FUNCTION IF EXISTS public.fn_bounties_soft_delete();

ALTER TABLE public.bounty_requests DROP CONSTRAINT IF EXISTS bounty_requests_rejection_source_check;
ALTER TABLE public.bounty_requests ADD CONSTRAINT bounty_requests_rejection_source_check
  CHECK (rejection_source IS NULL OR rejection_source = ANY (ARRAY[
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent',
    'system_hunter_cancelled'
  ]));

ALTER TABLE public.bounties DROP COLUMN IF EXISTS deleted_at;

COMMIT;
