-- Hold the listings of suspended and banned posters (2026-12-16).
--
-- Why: suspending an account stopped its sign-in and money-in, but its open
-- listings stayed in the feed, visible to every hunter.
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
--   3. search_bounties_nearby (the feed for anyone with a saved location) runs
--      as its owner and skipped the hold too, signed in or out. It now applies
--      fn_bounty_moderation_visible to each row. Everything else in it is as in
--      20261019210000.
--
-- No data changes. Rollback:
-- supabase/rollbacks/production/20261220230100_hide_suspended_posters_listings.down.sql
-- restores all three definitions exactly as production had them on 2026-12-20.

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
  -- A suspended or banned poster's listings are held like a flagged listing.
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

-- As on production. The view runs as its owner and Postgres lets a simple view
-- be written through, so an environment that gets it new must not fall back to
-- the default grants.
REVOKE ALL ON public.public_bounties FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.public_bounties TO anon;

CREATE OR REPLACE FUNCTION public.search_bounties_nearby(
  p_lat double precision DEFAULT NULL,
  p_lng double precision DEFAULT NULL,
  p_radius_miles double precision DEFAULT NULL,
  p_category text DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_include_test boolean DEFAULT false,
  p_include_online boolean DEFAULT false
)
RETURNS TABLE(
  id uuid,
  title text,
  description text,
  amount numeric,
  is_for_honor boolean,
  category text,
  status bounty_status_enum,
  neighborhood text,
  approx_latitude double precision,
  approx_longitude double precision,
  poster_id uuid,
  username text,
  avatar text,
  created_at timestamp with time zone,
  deadline timestamp with time zone,
  distance_miles double precision,
  work_type text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
  SELECT
    b.id, b.title, b.description, b.amount, b.is_for_honor, b.category, b.status,
    b.neighborhood, b.approx_latitude, b.approx_longitude, b.poster_id, b.username, b.avatar,
    b.created_at, b.deadline,
    CASE
      WHEN b.geom IS NOT NULL AND p_lat IS NOT NULL AND p_lng IS NOT NULL
      THEN ST_Distance(b.geom, ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography) / 1609.344
      ELSE NULL
    END AS distance_miles,
    b.work_type::text
  FROM public.bounties b
  WHERE b.status = 'open'
    AND (p_category IS NULL OR b.category = p_category)
    AND (
      b.is_test = false
      OR (
        p_include_test
        AND EXISTS (SELECT 1 FROM public.profiles ip WHERE ip.id = auth.uid() AND ip.is_internal)
      )
    )
    AND (
      p_radius_miles IS NULL
      OR (
        b.geom IS NOT NULL AND p_lat IS NOT NULL AND p_lng IS NOT NULL
        AND ST_DWithin(
          b.geom,
          ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
          p_radius_miles * 1609.344
        )
      )
      -- SBA-02: a radius limits in-person work only.
      OR (p_include_online AND b.work_type = 'online')
    )
    -- This function skips row security, so it applies the same rule itself.
    AND public.fn_bounty_moderation_visible(b.id, b.poster_id, b.user_id, b.accepted_by)
  ORDER BY
    (CASE
      WHEN p_lat IS NOT NULL AND p_lng IS NOT NULL AND b.geom IS NOT NULL
      THEN ST_Distance(b.geom, ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography)
    END) ASC NULLS LAST,
    b.created_at DESC
  LIMIT LEAST(GREATEST(p_limit, 1), 100)
  OFFSET GREATEST(p_offset, 0);
$function$;

COMMIT;
