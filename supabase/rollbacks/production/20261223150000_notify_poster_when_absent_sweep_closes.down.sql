-- Rollback for 20261223150000_notify_poster_when_absent_sweep_closes.sql
-- Removes the poster notice. Notices already queued are left as they are.

BEGIN;

DROP TRIGGER IF EXISTS trg_bounties_notify_poster_on_absent_close ON public.bounties;
DROP FUNCTION IF EXISTS public.fn_notify_poster_on_absent_close();

COMMIT;
