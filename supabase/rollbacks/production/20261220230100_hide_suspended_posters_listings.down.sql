-- Rollback for 20261220230100_hide_suspended_posters_listings.sql: production's
-- fn_bounty_moderation_visible and public_bounties as of 2026-12-16.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_bounty_moderation_visible(p_bounty_id uuid, p_poster_id uuid, p_user_id uuid, p_accepted_by uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_state text;
  v_uid   uuid := auth.uid();
BEGIN
  SELECT state INTO v_state FROM public.bounty_moderation WHERE bounty_id = p_bounty_id;
  IF v_state IS NULL OR v_state NOT IN ('flagged', 'under_review', 'hidden', 'removed') THEN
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
  WHERE (b.status = ANY (ARRAY['open'::bounty_status_enum, 'completed'::bounty_status_enum])) AND COALESCE(b.amount, 0::numeric) >= 5::numeric AND COALESCE(b.is_stale, false) = false AND b.title !~~* '%@%'::text AND b.title !~~* '%http%'::text AND b.title !~~* '%www.%'::text AND length(TRIM(BOTH FROM b.title)) >= 4 AND b.title ~ '[A-Za-z]'::text AND (lower(TRIM(BOTH FROM b.title)) <> ALL (ARRAY['test it'::text, 'testing payout'::text, 'testing notifications'::text, 'testing notifications pt 2'::text, 'suggestions for the bounty app'::text, 'extent'::text, 'hunter view'::text])) AND lower(TRIM(BOTH FROM b.title)) !~~ 'test %'::text AND lower(TRIM(BOTH FROM b.title)) !~~ 'testing %'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%invite a skilled person%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%recruit a side hustler%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%find 10 organizations%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%bad life advice contest%'::text AND lower(TRIM(BOTH FROM b.title)) !~~ '%brand ambassadors%'::text;

COMMIT;
