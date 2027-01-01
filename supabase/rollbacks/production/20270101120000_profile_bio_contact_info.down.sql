-- Rollback for 20270101120000_profile_bio_contact_info.sql
-- Bios are no longer checked by the server. No data changes.

BEGIN;

DROP TRIGGER IF EXISTS a01_profiles_bio_contact_info ON public.profiles;
DROP FUNCTION IF EXISTS public.fn_profiles_bio_contact_info();

COMMIT;
