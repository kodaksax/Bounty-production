-- Rollback for 20261226190000_application_withdrawn_event.sql
-- Stops recording withdrawals. Rows already written stay: the log is append-only.

BEGIN;

DROP TRIGGER IF EXISTS bounty_events_from_withdrawn_request ON public.bounty_requests;
DROP FUNCTION IF EXISTS public.trg_bounty_events_from_withdrawn_request();

COMMIT;
