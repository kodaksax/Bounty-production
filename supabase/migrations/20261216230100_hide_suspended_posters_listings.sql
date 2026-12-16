-- Hold the listings of suspended and banned posters (2026-12-16).
--
-- Why: suspending an account stopped its sign-in and money-in, but its open
-- listings stayed in the feed. donald7765 (one of the "7765" accounts behind
-- 19 fraud-declined top-ups) was suspended on 2026-12-11, and its Atlanta
-- babysitting job was still open and visible to every hunter on 2026-12-16.
-- Separately, the anon-readable view public_bounties runs as its owner, so it
-- ignored the moderation hold entirely: flagged and removed listings, and
-- suspended posters' listings, were still listed there (2 open rows today).
--
-- Change:
--   1. fn_bounty_moderation_visible (the RESTRICTIVE SELECT policy on
--      bounties) treats a listing whose poster is suspended or banned like a
--      flagged one: only the poster, the hired helper, existing applicants
--      and admins still see it. Nothing is deleted or closed, and lifting the
--      suspension shows the listing again.
--   2. public_bounties keeps its columns and filters and also leaves out
--      listings in a held moderation state or by a suspended or banned poster.
--      These checks don't depend on who is asking, because the view is public.
--
-- No data changes. Rollback:
-- supabase/rollbacks/production/20261216230100_hide_suspended_posters_listings.down.sql
-- restores both definitions exactly as production had them on 2026-12-16.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_bounty_moderation_visible(p_bounty_id uuid, p_poster_id uuid, p_user_id uuid, p_accepted_by uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_state   text;
  v_blocked boolean;
  v_uid     uuid := auth.uid();
BEGIN
  SELECT state INTO v_state FROM public.bounty_moderation WHERE bounty_id = p_bounty_id;
  -- 2026-12-16: a suspended or banned poster's listings are held like a
  -- flagged listing. Before this, donald7765's babysitting job stayed open
  -- and visible to every hunter for six days after the account was suspended.
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = COALESCE(p_poster_id, p_user_id)
      AND p.account_status IN ('suspended', 'banned')) INTO v_blocked;
  IF NOT v_blocked AND (v_state IS NULL OR v_state NOT IN ('flagged', 'under_review', 'hidden', 'removed')) THEN
    RETURN true;
  END IF;
  IF v_uid IS NOT NULL AND (v_uid = p_poster_id OR v_uid = p_user_id OR v_uid = p_accepted_by) THEN
    RETURN true;
  END IF;
  IF public.is_admin() THEN
    RETURN true;
  END IF;
  -- Existing applicants keep access so their application history still resolves.
  IF v_uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.bounty_requests br
    WHERE br.bounty_id = p_bounty_id AND br.hunter_id = v_uid) THEN
    RETURN true;
  END IF;
  RETURN false;
END;
$function$;

CREATE OR REPLACE VIEW public.public_bounties AS
 SELECT b.id,
    b.title,
    b.description,
    b.amount,
    b.category,
    b.work_type,
        CASE
            WHEN b.work_type = 'online'::work_type_enum THEN 'Remote'::text
            WHEN COALESCE(NULLIF(TRIM(BOTH FROM b.neighborhood), ''::text), NULLIF(TRIM(BOTH FROM b.zip_code), ''::text)) IS NOT NULL THEN COALESCE(NULLIF(TRIM(BOTH FROM b.neighborhood), ''::text), NULLIF(TRIM(BOTH FROM b.zip_code), ''::text))
            ELSE NULL::text
        END AS generalized_location,
    b.created_at,
    b.status,
    b.completed_at
   FROM bounties b
  WHERE (b.status = ANY (ARRAY['open'::bounty_status_enum, 'completed'::bounty_status_enum])) AND COALESCE(b.amount, 0::numeric) >= 5::numeric AND COALESCE(b.is_stale, false) = false AND b.title !~~* '%@%'::text AND b.title !~~* '%http%'::text AND b.title !~~* '%www.%'::text AND length(TRIM(BOTH FROM b.title)) >= 4 AND b.title ~ '[A-Za-z]'::text AND (lower(TRIM(BOTH FROM b.title)) <> ALL (ARRAY['test it'::text, 'testing payout'::text, 'testing notifications'::text, 'testing notifications pt 2'::text, 'suggestions for the bounty app'::text, 'extent'::text, 'hunter view'::text])) AND lower(TRIM(BOTH FROM b.title)) !~~ 'test %'::text AND lower(TRIM(BOTH FROM b.title)) !~~ 'testing %'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%invite a skilled person%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%recruit a side hustler%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%find 10 organizations%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%bad life advice contest%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%brand ambassadors%'::text
    AND NOT EXISTS (
      SELECT 1 FROM public.bounty_moderation m
      WHERE m.bounty_id = b.id AND m.state IN ('flagged', 'under_review', 'hidden', 'removed'))
    AND NOT EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = COALESCE(b.poster_id, b.user_id) AND p.account_status IN ('suspended', 'banned'));

COMMIT;
