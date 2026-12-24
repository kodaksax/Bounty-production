-- Rollback for supabase/migrations/20261224120000_my_bounty_hunters_notified.sql.
-- The app falls back to "Hunters can apply now" without it.

BEGIN;

DROP FUNCTION IF EXISTS public.get_my_bounty_hunters_notified(uuid);

NOTIFY pgrst, 'reload schema';

COMMIT;
