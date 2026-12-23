-- Rollback for 20261223150000_bounty_visibility_broadcast.sql
-- Removes the two triggers and their functions. Open boards go back to
-- learning about holds on their next full load. App builds that listen on
-- `bounty-visibility` simply hear nothing.

BEGIN;

DROP TRIGGER IF EXISTS zz_bounty_moderation_broadcast_visibility ON public.bounty_moderation;
DROP TRIGGER IF EXISTS zz_profiles_broadcast_listing_visibility ON public.profiles;
DROP FUNCTION IF EXISTS public.trg_bounty_moderation_broadcast_visibility();
DROP FUNCTION IF EXISTS public.trg_profiles_broadcast_listing_visibility();
DROP FUNCTION IF EXISTS public.fn_broadcast_bounty_visibility(uuid[]);
DROP FUNCTION IF EXISTS public.fn_moderation_state_is_held(text);

COMMIT;
