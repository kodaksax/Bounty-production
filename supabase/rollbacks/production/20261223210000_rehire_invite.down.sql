-- Rollback for supabase/migrations/20261223210000_rehire_invite.sql (#1317).
-- Drops the RPC. The 'rehire_invite' value stays in notifications_type_check:
-- removing it would fail if any bell row of that type exists, and an unused
-- allowed value is harmless (the same choice earlier type migrations made).

BEGIN;

DROP FUNCTION IF EXISTS public.invite_past_helper(uuid, uuid);

NOTIFY pgrst, 'reload schema';

COMMIT;
