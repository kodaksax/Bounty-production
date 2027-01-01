-- Migration: no phone numbers, email addresses or links in a profile bio
-- Date: 2027-01-01
-- Rollback: supabase/rollbacks/production/20270101120000_profile_bio_contact_info.down.sql
--
-- WHY
--   Chat and offer messages refuse contact details before a job's money is
--   held. A profile bio is public and should follow the same rule, so people
--   are not moved off Bounty, where escrow, disputes and refunds don't apply.
--
-- THE RULE
--   A new or changed profiles.about is refused when it carries a phone number,
--   email address or link, read by the chat detectors themselves
--   (fn_chat_contact_info_kinds, fn_chat_link_present). Bounty's own support
--   contact and sites are fine, as in chat. There is no money-held exception:
--   a bio is public.
--
--   Refusal: SQLSTATE 23514, message 'profile_bio_contact_info', DETAIL = the
--   kinds found ('phone,email,link').
--
--   Sign-up must never fail over a bio. When the write creates the profile, or
--   is the one that finishes onboarding (bio and onboarding_completed are saved
--   together, and older app builds don't check the bio), the bio is left out
--   and the rest is saved.
--
--   Existing bios are not touched. They are checked the next time they change,
--   and saving other fields next to an unchanged bio still works.
--
-- Maintenance escape (per transaction):
--   SET LOCAL bounty.allow_bio_contact = 'on';
--
-- APPLY ORDER
--   Needs 20261218130000 and 20261219120000. Independent of any function
--   deploy or app release: older apps show their generic "couldn't save".

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.fn_chat_contact_info_kinds(text)') IS NULL
     OR to_regprocedure('public.fn_chat_link_present(text)') IS NULL THEN
    RAISE EXCEPTION 'apply 20261218130000 and 20261219120000 first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_profiles_bio_contact_info()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_kinds text[];
BEGIN
  IF current_setting('bounty.allow_bio_contact', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.about IS NOT DISTINCT FROM OLD.about THEN
    RETURN NEW;
  END IF;

  v_kinds := public.fn_chat_contact_info_kinds(NEW.about);
  IF public.fn_chat_link_present(NEW.about) THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;
  IF cardinality(v_kinds) = 0 THEN
    RETURN NEW;
  END IF;

  -- Sign-up: save everything except the bio.
  IF TG_OP = 'INSERT' THEN
    NEW.about := '';
    RETURN NEW;
  END IF;
  IF NEW.onboarding_completed IS TRUE AND OLD.onboarding_completed IS NOT TRUE THEN
    NEW.about := OLD.about;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'profile_bio_contact_info'
    USING ERRCODE = 'check_violation',
          DETAIL  = array_to_string(v_kinds, ','),
          HINT    = 'Phone numbers, email addresses and links can''t be part of a bio.';
END;
$$;

COMMENT ON FUNCTION public.fn_profiles_bio_contact_info() IS
  'BEFORE INSERT/UPDATE OF about on profiles: refuses phone numbers, email addresses and links in a bio, with the chat detectors; leaves the bio out of a sign-up write instead of failing it. See 20270101120000. Mirrors lib/utils/bio-contact-rules.ts.';

REVOKE ALL ON FUNCTION public.fn_profiles_bio_contact_info() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a01_profiles_bio_contact_info ON public.profiles;
CREATE TRIGGER a01_profiles_bio_contact_info
  BEFORE INSERT OR UPDATE OF about ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.fn_profiles_bio_contact_info();

COMMIT;
