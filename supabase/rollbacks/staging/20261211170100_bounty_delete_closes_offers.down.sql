-- Rollback for 20261211170100_bounty_delete_closes_offers.sql
-- Roll this back BEFORE 20261211170000 (reverse order).
--
-- Drops the AFTER trigger that closes pending offers as 'poster_deleted' and
-- queues one "removed" notice per helper. Offers already closed stay closed,
-- and notices already queued are not recalled. After this, a poster's delete
-- leaves pending offers open again, until the existing close trigger
-- (fn_reject_pending_requests_on_bounty_close, which this migration never
-- redefined) handles them as before.

BEGIN;

DROP TRIGGER IF EXISTS trg_bounties_a_close_offers_on_poster_delete ON public.bounties;
DROP FUNCTION IF EXISTS public.fn_close_offers_on_poster_delete();

COMMIT;
