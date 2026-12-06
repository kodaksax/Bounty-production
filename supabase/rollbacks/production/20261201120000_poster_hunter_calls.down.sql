-- Rollback for 20261201120000_poster_hunter_calls.sql
--
-- Removes calling entirely: the functions and the two tables (everyone's
-- calls on/off choice and the log of who got whose number are DELETED).
-- Phone numbers live in auth.users and are not touched.
--
-- Turn the PostHog flag poster-hunter-calls off first, so the app stops
-- showing the Call button before the functions it calls disappear.

BEGIN;

DROP FUNCTION IF EXISTS public.rpc_set_calls_enabled(boolean);
DROP FUNCTION IF EXISTS public.rpc_my_call_number();
DROP FUNCTION IF EXISTS public.rpc_call_reveal_number(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.rpc_call_availability(uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_eligibility(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_in_quiet_hours(uuid);
DROP FUNCTION IF EXISTS public.fn_call_enabled(uuid);
DROP FUNCTION IF EXISTS public.fn_call_verified_phone(uuid);

DROP TABLE IF EXISTS public.call_number_reveals;
DROP TABLE IF EXISTS public.user_call_settings;

COMMIT;
