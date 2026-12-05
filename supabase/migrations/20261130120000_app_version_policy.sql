-- Mandatory app-version enforcement: the remote policy the app reads at
-- startup and on resume (lib/app-version/policy-service.ts).
--
-- One row (id = 1). Clients (anon + authenticated) can only SELECT it; it is
-- changed by hand in the SQL editor or with the service role. Nothing in the
-- app writes it.
--
-- Raising the minimum (example: iOS must be 2.3.0+):
--   1. Ship 2.3.0 and wait until it is LIVE in the App Store (not just approved).
--   2. UPDATE public.app_version_policy
--        SET ios_latest_version = '2.3.0',
--            ios_minimum_version = '2.3.0',
--            force_update_enabled = true
--      WHERE id = 1;
-- Kill switch: UPDATE public.app_version_policy SET force_update_enabled = false WHERE id = 1;
--
-- The CHECKs below are the guard against a typo locking everyone out:
-- versions must be strict major.minor.patch, and a minimum can only be set
-- when that platform's latest version is set and is >= the minimum. The app
-- applies the same rules again and fails open on anything it can't read.

CREATE TABLE IF NOT EXISTS public.app_version_policy (
  id smallint PRIMARY KEY DEFAULT 1,
  ios_minimum_version text,
  ios_latest_version text,
  ios_minimum_build integer,
  android_minimum_version text,
  android_latest_version text,
  android_minimum_build integer,
  force_update_enabled boolean NOT NULL DEFAULT false,
  update_message text,
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT app_version_policy_singleton CHECK (id = 1),
  CONSTRAINT app_version_policy_version_format CHECK (
        (ios_minimum_version     IS NULL OR ios_minimum_version     ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$')
    AND (ios_latest_version      IS NULL OR ios_latest_version      ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$')
    AND (android_minimum_version IS NULL OR android_minimum_version ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$')
    AND (android_latest_version  IS NULL OR android_latest_version  ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$')
  ),
  CONSTRAINT app_version_policy_ios_min_le_latest CHECK (
    ios_minimum_version IS NULL OR (
      ios_latest_version IS NOT NULL
      AND string_to_array(ios_minimum_version, '.')::int[] <= string_to_array(ios_latest_version, '.')::int[]
    )
  ),
  CONSTRAINT app_version_policy_android_min_le_latest CHECK (
    android_minimum_version IS NULL OR (
      android_latest_version IS NOT NULL
      AND string_to_array(android_minimum_version, '.')::int[] <= string_to_array(android_latest_version, '.')::int[]
    )
  ),
  CONSTRAINT app_version_policy_build_positive CHECK (
        (ios_minimum_build     IS NULL OR ios_minimum_build     > 0)
    AND (android_minimum_build IS NULL OR android_minimum_build > 0)
  ),
  CONSTRAINT app_version_policy_message_length CHECK (
    update_message IS NULL OR char_length(update_message) <= 300
  )
);

COMMENT ON TABLE public.app_version_policy IS
  'Mandatory app update policy (single row, id = 1). Read by the app at startup/resume; edit by hand. See migration 20261130120000.';

-- Seed: current store version, nothing enforced.
INSERT INTO public.app_version_policy (id, ios_latest_version, android_latest_version, force_update_enabled)
VALUES (1, '2.2.4', '2.2.4', false)
ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS trg_app_version_policy_updated_at ON public.app_version_policy;
CREATE TRIGGER trg_app_version_policy_updated_at
  BEFORE UPDATE ON public.app_version_policy
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.app_version_policy ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_version_policy_read ON public.app_version_policy;
CREATE POLICY app_version_policy_read ON public.app_version_policy
  FOR SELECT TO anon, authenticated USING (true);

REVOKE ALL ON public.app_version_policy FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.app_version_policy TO anon, authenticated;
GRANT ALL ON public.app_version_policy TO service_role;
