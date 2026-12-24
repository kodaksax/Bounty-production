-- Rollback for supabase/migrations/20261224120100_first_poster_recoveries.sql.
-- Drops the table, and with it who was contacted and when: export it first if
-- that is still needed.

BEGIN;

DROP TRIGGER IF EXISTS trg_bounties_zz_first_poster_recovery ON public.bounties;
DROP TRIGGER IF EXISTS trg_bounties_zz_first_poster_repost ON public.bounties;
DROP FUNCTION IF EXISTS public.fn_open_first_poster_recovery();
DROP FUNCTION IF EXISTS public.fn_note_first_poster_repost();
DROP FUNCTION IF EXISTS public.admin_first_poster_recoveries();
DROP FUNCTION IF EXISTS public.admin_update_first_poster_recovery(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.fn_first_poster_recovery_context(public.bounties);
DROP TABLE IF EXISTS public.first_poster_recoveries;

NOTIFY pgrst, 'reload schema';

COMMIT;
