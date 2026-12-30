-- Migration: a helper's new name or photo reaches the poster's open offers (#1152)
-- Date: 2026-12-30
-- Rollback: supabase/rollbacks/production/20261230210000_helper_name_reaches_open_offers.down.sql
-- Checked by scripts/verify-helper-name-open-offers-pglite.mjs
--
-- WHY
--   `profiles` can only be read by its owner, so a poster looking at offers
--   gets no live event when a helper changes their name or photo. Posters'
--   names do travel: triggers copy them onto that poster's bounties. Nothing
--   did the same for helpers.
--
-- WHAT
--   bounty_requests.hunter_profile_version (new, nullable). When a helper's
--   username, display_name or avatar changes, it goes up by one on their
--   pending offers for jobs that are still open. The offers lists already
--   listen to bounty_requests and re-read the helper's public profile on any
--   change, so app builds already installed pick this up. No name or photo
--   is copied; the event only says "look again", and RLS on bounty_requests
--   decides who hears it.
--
--   updated_at is left alone on these writes: the app shows it as when an
--   offer last moved, and a rename is not that. trg_bounty_requests_updated_at
--   gets a WHEN condition for it; every other update behaves as before.
--
--   A rename never fails because of this: each offer is written on its own,
--   and one that can't be is logged as a WARNING and skipped.
--
-- ORDER
--   Stands alone. No function or app release depends on it.
--
-- No existing rows change.

BEGIN;

ALTER TABLE public.bounty_requests
  ADD COLUMN IF NOT EXISTS hunter_profile_version integer;

COMMENT ON COLUMN public.bounty_requests.hunter_profile_version IS
  'Goes up each time the helper changes their name or photo while this offer is pending. Written only to send the poster''s open offers list a change event (#1152).';

DROP TRIGGER IF EXISTS trg_bounty_requests_updated_at ON public.bounty_requests;
CREATE TRIGGER trg_bounty_requests_updated_at
  BEFORE UPDATE ON public.bounty_requests
  FOR EACH ROW
  WHEN (NEW.hunter_profile_version IS NOT DISTINCT FROM OLD.hunter_profile_version)
  EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.trg_profiles_touch_open_offers()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_id uuid;
BEGIN
  FOR v_id IN
    SELECT r.id
      FROM public.bounty_requests r
      JOIN public.bounties b ON b.id = r.bounty_id
     WHERE r.hunter_id = NEW.id
       AND r.status::text = 'pending'
       AND b.status::text = 'open'
  LOOP
    BEGIN
      UPDATE public.bounty_requests
         SET hunter_profile_version = COALESCE(hunter_profile_version, 0) + 1
       WHERE id = v_id;
    EXCEPTION WHEN OTHERS THEN
      -- The poster then sees the new name on their next load, as before.
      RAISE WARNING 'trg_profiles_touch_open_offers: offer % (%): %', v_id, SQLSTATE, SQLERRM;
    END;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.trg_profiles_touch_open_offers() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_profiles_touch_open_offers() FROM anon, authenticated;

DROP TRIGGER IF EXISTS zz_profiles_touch_open_offers ON public.profiles;
CREATE TRIGGER zz_profiles_touch_open_offers
  AFTER UPDATE OF username, display_name, avatar ON public.profiles
  FOR EACH ROW
  WHEN (OLD.username IS DISTINCT FROM NEW.username
     OR OLD.display_name IS DISTINCT FROM NEW.display_name
     OR OLD.avatar IS DISTINCT FROM NEW.avatar)
  EXECUTE FUNCTION public.trg_profiles_touch_open_offers();

COMMIT;
