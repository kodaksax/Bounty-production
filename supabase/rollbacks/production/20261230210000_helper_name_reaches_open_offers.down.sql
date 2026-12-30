-- Rollback for 20261230210000_helper_name_reaches_open_offers.sql
-- Posters go back to seeing a helper's new name on their next load.

BEGIN;

DROP TRIGGER IF EXISTS zz_profiles_touch_open_offers ON public.profiles;
DROP FUNCTION IF EXISTS public.trg_profiles_touch_open_offers();

DROP TRIGGER IF EXISTS trg_bounty_requests_updated_at ON public.bounty_requests;
CREATE TRIGGER trg_bounty_requests_updated_at
  BEFORE UPDATE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.bounty_requests DROP COLUMN IF EXISTS hunter_profile_version;

COMMIT;
