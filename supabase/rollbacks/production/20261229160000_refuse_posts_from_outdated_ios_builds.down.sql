-- Rollback for 20261229160000_refuse_posts_from_outdated_ios_builds.sql
-- Removes the server-side block on posts from old iOS builds. The in-app
-- update gate is unaffected.
DROP TRIGGER IF EXISTS a00_bounties_refuse_outdated_ios_client ON public.bounties;
DROP FUNCTION IF EXISTS public.refuse_bounty_from_outdated_ios_client();
DROP FUNCTION IF EXISTS public.ios_build_from_user_agent(text);
ALTER TABLE public.app_version_policy
  DROP CONSTRAINT IF EXISTS app_version_policy_ios_post_minimum_build_positive;
ALTER TABLE public.app_version_policy
  DROP COLUMN IF EXISTS ios_post_minimum_build;
