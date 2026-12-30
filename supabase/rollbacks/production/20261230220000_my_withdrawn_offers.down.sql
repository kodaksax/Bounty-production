-- Rollback for 20261230220000_my_withdrawn_offers.sql
-- "Your offers" goes back to not listing withdrawn offers. The app copes.

BEGIN;

DROP FUNCTION IF EXISTS public.get_my_withdrawn_offers();

COMMIT;
