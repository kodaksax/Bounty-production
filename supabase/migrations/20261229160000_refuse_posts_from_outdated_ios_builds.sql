-- Refuse new posts from iOS app builds that are below a minimum build number.
--
-- Why: the update gate (migration 20261130120000, lib/app-version/) lives in
-- the app's JavaScript. iOS builds made before it (2.1.3 and older) get no
-- over-the-air update at all, and 2.1.4 (107) only runs the gate after it has
-- downloaded the Dec 2 update and been cold-started again. Until then those
-- phones open normally and can post. This is the server-side backstop for
-- new posts only: browsing, messages, offers and payouts are not touched.
--
-- How the server knows the build: iOS sends a User-Agent of the form
-- "<app name>/<build number> CFNetwork/<v> Darwin/<v>" on every PostgREST
-- request (e.g. "BOUNTY/107 CFNetwork/..."), and PostgREST exposes request
-- headers as the `request.headers` setting. No app change is needed, so it
-- also covers builds that will never get another update. Android sends
-- "okhttp/<v>" with no build, so Android is not covered here.
--
-- What changes:
--   - public.app_version_policy gains ios_post_minimum_build (NULL = off).
--   - BEFORE INSERT trigger a00_bounties_refuse_outdated_ios_client on
--     public.bounties raises check_violation, hint 'app_update_required',
--     when ALL of these hold:
--       * the caller's role is 'authenticated' (service_role, Edge Functions
--         and SQL-editor inserts are never affected);
--       * force_update_enabled is true and ios_post_minimum_build is set;
--       * the User-Agent is an iOS CFNetwork one with a readable build number
--         below ios_post_minimum_build.
--     Anything else is allowed (fails open), like the in-app gate: web,
--     Android, unknown or missing User-Agent, no policy row, bad JSON.
--
-- Turning it on (owner's go; build 118 = iOS 2.2.6, the current minimum):
--   UPDATE public.app_version_policy SET ios_post_minimum_build = 118 WHERE id = 1;
-- Turning it off:
--   UPDATE public.app_version_policy SET ios_post_minimum_build = NULL WHERE id = 1;
-- force_update_enabled = false also turns it off (same kill switch as the gate).
--
-- Apply order: no Edge Function or app change depends on this. Shipping the
-- migration changes nothing until ios_post_minimum_build is set.
-- Rollback: supabase/rollbacks/{production,staging}/20261229160000_refuse_posts_from_outdated_ios_builds.down.sql

ALTER TABLE public.app_version_policy
  ADD COLUMN IF NOT EXISTS ios_post_minimum_build integer;

ALTER TABLE public.app_version_policy
  DROP CONSTRAINT IF EXISTS app_version_policy_ios_post_minimum_build_positive;
ALTER TABLE public.app_version_policy
  ADD CONSTRAINT app_version_policy_ios_post_minimum_build_positive
  CHECK (ios_post_minimum_build IS NULL OR ios_post_minimum_build > 0);

COMMENT ON COLUMN public.app_version_policy.ios_post_minimum_build IS
  'Server-side: refuse new bounties from iOS builds (User-Agent build number) below this. NULL = off. Needs force_update_enabled. See migration 20261229160000.';

-- Build number from an iOS CFNetwork User-Agent, or NULL when it is not one.
CREATE OR REPLACE FUNCTION public.ios_build_from_user_agent(p_user_agent text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT (regexp_match(p_user_agent, '^[^/ ]{1,64}/([0-9]{1,9}) CFNetwork/'))[1]::integer
$$;

CREATE OR REPLACE FUNCTION public.refuse_bounty_from_outdated_ios_client()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_min_build integer;
  v_enabled boolean;
  v_user_agent text;
  v_build integer;
BEGIN
  IF COALESCE(auth.role(), '') <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  SELECT ios_post_minimum_build, force_update_enabled
    INTO v_min_build, v_enabled
    FROM public.app_version_policy
   WHERE id = 1;

  IF v_min_build IS NULL OR v_enabled IS NOT TRUE THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_user_agent := nullif(current_setting('request.headers', true), '')::json ->> 'user-agent';
  EXCEPTION WHEN OTHERS THEN
    RETURN NEW;  -- unreadable headers: fail open
  END;

  v_build := public.ios_build_from_user_agent(v_user_agent);

  IF v_build IS NOT NULL AND v_build < v_min_build THEN
    -- Worded without "permission" or "not authorized": the app falls back to
    -- a service-role relay on messages that look like an RLS refusal.
    RAISE EXCEPTION 'This version of Bounty is out of date. Update Bounty from the App Store to post.'
      USING ERRCODE = 'check_violation',
            HINT = 'app_update_required',
            DETAIL = format('ios_build=%s minimum=%s', v_build, v_min_build);
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_bounty_from_outdated_ios_client() FROM PUBLIC, anon, authenticated;

-- "a00_b..." sorts before the other BEFORE INSERT triggers, so a refused
-- post stops before any of them run.
DROP TRIGGER IF EXISTS a00_bounties_refuse_outdated_ios_client ON public.bounties;
CREATE TRIGGER a00_bounties_refuse_outdated_ios_client
  BEFORE INSERT ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.refuse_bounty_from_outdated_ios_client();
